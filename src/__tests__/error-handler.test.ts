import { describe, expect, mock, test } from 'bun:test'
import { ErrorHandler } from '../core/request/error-handler.js'
import { AccountManager } from '../plugin/accounts.js'
import type { ManagedAccount } from '../plugin/types.js'
import { makeKiroDbStub } from './helpers/kiro-db-stub.js'

const sessionStore = new Map<string, string>()

mock.module('../plugin/storage/sqlite.js', () => ({
  kiroDb: makeKiroDbStub({
    getAccounts: () => [],
    upsertAccount: () => Promise.resolve(),
    updateAccountTokens: () => Promise.resolve(),
    deleteAccount: () => Promise.resolve(),
    batchUpsertAccounts: () => Promise.resolve(),
    getConversationId: () => undefined,
    setConversationId: () => {},
    deleteConversationId: () => {},
    getSessionAccount: (sessionId: string) => sessionStore.get(sessionId),
    setSessionAccount: (sessionId: string, accountId: string) => {
      sessionStore.set(sessionId, accountId)
    }
  })
}))
mock.module('../plugin/sync/kiro-cli.js', () => ({
  syncFromKiroCli: () => Promise.resolve(),
  writeToKiroCli: () => Promise.resolve()
}))
mock.module('../kiro/auth.js', () => ({
  decodeRefreshToken: (t: string) => ({ refreshToken: t }),
  encodeRefreshToken: (p: any) => p.refreshToken,
  accessTokenExpired: () => false
}))

const defaultConfig = { rate_limit_max_retries: 3, rate_limit_retry_delay_ms: 100 }
const noToast = () => {}

function makeAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-1',
    email: 'test@example.com',
    authMethod: 'idc',
    region: 'eu-central-1',
    refreshToken: 'r',
    accessToken: 'a',
    expiresAt: Date.now() + 3600000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    lastUsed: 0,
    usedCount: 0,
    limitCount: 0,
    ...overrides
  }
}

function makeResponse(status: number, body: any, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  })
}

// ── 400 ───────────────────────────────────────────────────────────────────────

describe('ErrorHandler: 400', () => {
  test('returns shouldRetry=false', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(400, { message: 'Bad Request' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(false)
  })
})

// ── terminal reason (host-visible, since the toast does not reach the user) ───

describe('ErrorHandler: terminal reason for the caller to surface', () => {
  test('402 quota carries the reason, not just a toast', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(402, { message: 'You have reached the limit.' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(false)
    expect(result.terminalReason).toContain('reached the limit')
  })

  test('429 exhausted carries a reason mentioning adding an account', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(429, { message: 'Too many' }, { 'retry-after': '30' })
    const result = await handler.handle(null, res, acc, { retry: 3 }, noToast)
    expect(result.shouldRetry).toBe(false)
    expect(result.terminalReason).toMatch(/account/i)
  })
})

// ── 401 ───────────────────────────────────────────────────────────────────────

describe('ErrorHandler: 401', () => {
  test('retries when under max retries', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(401, { message: 'Unauthorized' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(result.newContext?.retry).toBe(1)
  })

  test('stops retrying at max retries', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(401, { message: 'Unauthorized' })
    const result = await handler.handle(null, res, acc, { retry: 3 }, noToast)
    expect(result.shouldRetry).toBe(false)
  })
})

// ── 403 single account ────────────────────────────────────────────────────────

describe('ErrorHandler: 403 single account', () => {
  test('bearer token invalid 403 forces token refresh and retries', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(403, {
      message: 'The bearer token included in the request is invalid'
    })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    // Should retry so the token refresher can get a fresh token
    expect(result.shouldRetry).toBe(true)
    // Signals the caller (RequestHandler) to force a token refresh
    expect(result.forceRefresh).toBe(true)
    // Account stays healthy — refresh will handle it
    expect(acc.isHealthy).toBe(true)
    // Only one retry allowed for the bearer-invalid path before permanent failure
    expect(result.newContext?.bearerRetried).toBe(true)
  })

  test('TEMPORARILY_SUSPENDED marks account unhealthy', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(403, { reason: 'TEMPORARILY_SUSPENDED', message: 'Suspended' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(false)
    expect(acc.isHealthy).toBe(false)
  })

  test('non-permanent 403 retries with backoff', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(403, { message: 'Forbidden' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(result.newContext?.retry).toBe(1)
  })

  test('INVALID_MODEL_ID throws immediately', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(403, { reason: 'INVALID_MODEL_ID', message: 'bad model' })
    await expect(handler.handle(null, res, acc, { retry: 0 }, noToast)).rejects.toThrow(
      'Invalid model: bad model'
    )
  })
})

// ── 403 multi account ─────────────────────────────────────────────────────────

describe('ErrorHandler: 403 multi account', () => {
  test('switches account on any 403, increments failCount', async () => {
    const a = makeAccount({ id: 'a' })
    const b = makeAccount({ id: 'b', email: 'b@example.com' })
    const mgr = new AccountManager([a, b])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(403, { message: 'Forbidden' })
    const result = await handler.handle(null, res, a, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(result.switchAccount).toBe(true)
    // non-permanent 403: failCount incremented but account still available
    expect(a.failCount).toBe(1)
    expect(a.isHealthy).toBe(true)
  })
})

// ── 429 ───────────────────────────────────────────────────────────────────────

describe('ErrorHandler: 429', () => {
  function makeSleepSpy() {
    const waits: number[] = []
    return {
      waits,
      fn: async (ms: number) => {
        waits.push(ms)
      }
    }
  }

  test('single account waits out the retry-after window, then retries', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const res = new Response('', { status: 429, headers: { 'retry-after': '60' } })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(result.newContext?.retry).toBe(1)
    // The wait is handed back so the retry strategy does not count it against
    // the request timeout budget — sitting out the window must not shorten it.
    expect(result.newContext?.excludedMs).toBe(60_000)
    expect(spy.waits).toEqual([60_000])
  })

  test('single account is NOT marked rate-limited — nothing to switch to, and marking it made the selector sleep', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const res = new Response('', { status: 429, headers: { 'retry-after': '60' } })
    const before = acc.rateLimitResetTime
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(acc.rateLimitResetTime).toBe(before)
  })

  test('missing or malformed retry-after falls back to 60s, not NaN', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const missing = await handler.handle(
      null,
      new Response('', { status: 429 }),
      acc,
      { retry: 0 },
      noToast
    )
    expect(missing.newContext?.excludedMs).toBe(60_000)
    const malformed = await handler.handle(
      null,
      new Response('', { status: 429, headers: { 'retry-after': 'soon' } }),
      acc,
      { retry: 0 },
      noToast
    )
    expect(malformed.newContext?.excludedMs).toBe(60_000)
  })

  test('single account fails at once when the requested wait exceeds the cap', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const res = new Response('', { status: 429, headers: { 'retry-after': '3600' } })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(false)
    expect(result.terminalReason).toMatch(/3600s wait/)
    expect(spy.waits).toEqual([]) // never park the session for an hour
  })

  test('single account fails loudly once the retry budget is exhausted, without more waiting', async () => {
    const acc = makeAccount()
    const mgr = new AccountManager([acc])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const res = new Response('', { status: 429, headers: { 'retry-after': '60' } })
    const result = await handler.handle(
      null,
      res,
      acc,
      { retry: defaultConfig.rate_limit_max_retries },
      noToast
    )
    expect(result.shouldRetry).toBe(false)
    expect(result.terminalReason).toMatch(/account/i)
    expect(spy.waits).toEqual([])
  })

  test('with multiple accounts, switches without sleeping', async () => {
    const acc1 = makeAccount({ id: 'a' })
    const acc2 = makeAccount({ id: 'b' })
    const mgr = new AccountManager([acc1, acc2])
    const spy = makeSleepSpy()
    const handler = new ErrorHandler(defaultConfig, mgr, spy.fn)
    const res = new Response('', { status: 429, headers: { 'retry-after': '60' } })
    const start = Date.now()
    const result = await handler.handle(null, res, acc1, { retry: 0 }, noToast)
    const elapsed = Date.now() - start
    expect(result.switchAccount).toBe(true)
    expect(elapsed).toBeLessThan(500) // didn't sleep
    expect(spy.waits).toEqual([])
  })
})

// ── 500 ───────────────────────────────────────────────────────────────────────

describe('ErrorHandler: 500', () => {
  test('retries with backoff without marking account unhealthy', async () => {
    const acc = makeAccount({ failCount: 0 })
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(500, { message: 'Internal Server Error' })
    const result = await handler.handle(null, res, acc, { retry: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    // 500 is server-side: must NOT damage account state
    expect(acc.failCount).toBe(0)
    expect(acc.isHealthy).toBe(true)
  })

  test('multi-account: NEVER switches on 500 — a switch abandons the warm prompt cache', async () => {
    // A second account standing by is no reason to switch: the server is
    // briefly busy, not this account. Switching would drop the conversationId
    // and re-bill the whole session at full input rate, so it fails terminally
    // on the same account instead and leaves both healthy.
    const acc1 = makeAccount({ id: 'a', failCount: 0 })
    const acc2 = makeAccount({ id: 'b', failCount: 0 })
    const mgr = new AccountManager([acc1, acc2])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(500, { message: 'Internal Server Error' })
    const result = await handler.handle(
      null,
      res,
      acc1,
      { retry: defaultConfig.rate_limit_max_retries },
      noToast
    )
    expect(result.shouldRetry).toBe(false)
    expect(result.switchAccount).toBeUndefined()
    expect(acc1.isHealthy).toBe(true)
    expect(acc2.isHealthy).toBe(true)
  })

  test('single-account: fails request without marking unhealthy after retry budget exhausted', async () => {
    const acc = makeAccount({ id: 'only', failCount: 0 })
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(500, { message: 'Internal Server Error' })
    const result = await handler.handle(
      null,
      res,
      acc,
      { retry: defaultConfig.rate_limit_max_retries },
      noToast
    )
    expect(result.shouldRetry).toBe(false)
    expect(acc.isHealthy).toBe(true)
    expect(acc.unhealthyReason).toBeUndefined()
  })
})

// ── 503 (shares 500's handling: backoff on the same account, never switch) ────

describe('ErrorHandler: 503', () => {
  test('retries with backoff and excludes the sleep from the timeout budget', async () => {
    const acc = makeAccount({ failCount: 0 })
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(503, { message: 'MODEL_TEMPORARILY_UNAVAILABLE' })
    const result = await handler.handle(null, res, acc, { retry: 0, excludedMs: 0 }, noToast)
    expect(result.shouldRetry).toBe(true)
    expect(result.newContext?.retry).toBe(1)
    // The backoff sleep is handed back so the retry strategy does not count it
    // against the request timeout — a 503 blip must not shorten the budget.
    expect(result.newContext?.excludedMs).toBe(1000)
    // Server-side: account state untouched.
    expect(acc.failCount).toBe(0)
    expect(acc.isHealthy).toBe(true)
  })

  test('multi-account: NEVER switches on 503 — the warm cache stays on this account', async () => {
    // Same rule as 500: a waiting second account is no reason to abandon the
    // conversationId and re-bill the session. It fails terminally here, both
    // accounts untouched.
    const acc1 = makeAccount({ id: 'a', failCount: 0 })
    const acc2 = makeAccount({ id: 'b', failCount: 0 })
    const mgr = new AccountManager([acc1, acc2])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(503, { message: 'Service Unavailable' })
    const result = await handler.handle(
      null,
      res,
      acc1,
      { retry: defaultConfig.rate_limit_max_retries },
      noToast
    )
    expect(result.shouldRetry).toBe(false)
    expect(result.switchAccount).toBeUndefined()
    expect(acc1.isHealthy).toBe(true)
    expect(acc2.isHealthy).toBe(true)
  })

  test('single-account: fails terminally after the retry budget without marking unhealthy', async () => {
    const acc = makeAccount({ id: 'only', failCount: 0 })
    const mgr = new AccountManager([acc])
    const handler = new ErrorHandler(defaultConfig, mgr)
    const res = makeResponse(503, { message: 'MODEL_TEMPORARILY_UNAVAILABLE' })
    const result = await handler.handle(
      null,
      res,
      acc,
      { retry: defaultConfig.rate_limit_max_retries },
      noToast
    )
    expect(result.shouldRetry).toBe(false)
    expect(result.terminalReason).toContain('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(acc.isHealthy).toBe(true)
    expect(acc.unhealthyReason).toBeUndefined()
  })
})
