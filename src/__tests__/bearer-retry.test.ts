import { CodeWhispererStreamingClient } from '@aws/codewhisperer-streaming-client'
import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { clearSdkClientCache } from '../plugin/sdk-client.js'

let sendCalls = 0
let apiResponseLogCalls = 0
let sdkErrorMessage = 'The bearer token included in the request is invalid'
let sdkErrorName = 'ForbiddenException'
let sdkHttpStatus = 403
let sdkErrorReason: string | undefined
let sdkRetryAfter: string | undefined

mock.module('../plugin/logger.js', () => ({
  debug: () => {},
  error: () => {},
  setDebugEnabled: () => {},
  getTimestamp: () => '2026-07-22T00:00:00.000Z',
  log: () => {},
  logApiError: () => {},
  logApiRequest: () => {},
  logApiResponse: () => {
    apiResponseLogCalls++
  },
  warn: () => {}
}))

let catalogRecover: (() => Promise<any>) | undefined
let catalogCalls = 0
const realModels = await import('../plugin/models.js')
mock.module('../plugin/models.js', () => ({
  ...realModels,
  refreshModelCatalog: async (_auth: any, recover?: () => Promise<any>) => {
    catalogCalls++
    catalogRecover = recover
  }
}))

const sendSpy = spyOn(CodeWhispererStreamingClient.prototype, 'send').mockImplementation(
  async () => {
    sendCalls++
    const error: any = new Error(sdkErrorMessage)
    error.name = sdkErrorName
    error.$metadata = { httpStatusCode: sdkHttpStatus }
    if (sdkErrorReason) error.reason = sdkErrorReason
    if (sdkRetryAfter) error.$response = { headers: { 'retry-after': sdkRetryAfter } }
    throw error
  }
)

const { RequestHandler } = await import('../core/request/request-handler.js')

afterAll(() => {
  clearSdkClientCache()
  sendSpy.mockRestore()
})

const originalFetch = globalThis.fetch
globalThis.fetch = (async () => {
  throw new Error('no network in tests')
}) as unknown as typeof fetch

afterAll(() => {
  globalThis.fetch = originalFetch
})

function createHarness() {
  clearSdkClientCache()
  sendCalls = 0
  apiResponseLogCalls = 0
  sdkErrorReason = undefined
  catalogRecover = undefined
  catalogCalls = 0

  const account: any = {
    id: 'account-1',
    email: 'user@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    profileArn: 'arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC',
    refreshToken: 'refresh-token',
    accessToken: 'stale-access-token',
    expiresAt: Date.now() + 60_000,
    isHealthy: true,
    failCount: 0,
    usedCount: 0,
    limitCount: 0
  }

  const accountManager: any = {
    getAccounts: () => [account],
    getAccountCount: () => 1,
    markUnhealthy: (acc: any, reason: string) => {
      acc.isHealthy = false
      acc.unhealthyReason = reason
    },
    toAuthDetails: (selected: any) => ({
      access: selected.accessToken,
      refresh: selected.refreshToken,
      expires: selected.expiresAt,
      authMethod: selected.authMethod,
      region: selected.region,
      email: selected.email
    })
  }

  const repository: any = {
    batchSave: async () => {},
    save: async () => {},
    invalidateCache: () => {},
    findAll: async () => [account]
  }

  const config: any = {
    max_request_iterations: 5,
    request_timeout_ms: 5_000,
    rate_limit_max_retries: 2,
    rate_limit_retry_delay_ms: 1,
    token_expiry_buffer_ms: 0,
    auto_sync_kiro_cli: false,
    account_selection_strategy: 'sticky',
    enable_log_api_request: true
  }

  const handler: any = new RequestHandler(accountManager, config, repository)
  let forceRefreshCalls = 0
  let healthPreservingCalls = 0

  handler.accountSelector = {
    selectHealthyAccount: async () => account
  }
  handler.tokenRefresher = {
    refreshIfNeeded: async (selected: any) => ({ account: selected, shouldContinue: false }),
    forceRefresh: async () => {
      forceRefreshCalls++
      account.accessToken = `fresh-access-token-${forceRefreshCalls}`
      return true
    },
    refreshPreservingAccountHealth: async () => {
      healthPreservingCalls++
      account.accessToken = `fresh-access-token-${healthPreservingCalls}`
      return true
    }
  }
  handler.triggerReauth = async () => false
  handler.prepareSdkRequest = () => ({
    region: 'us-east-1',
    effort: undefined,
    conversationState: {},
    profileArn: undefined,
    conversationId: 'conversation-1',
    conversationKey: { workspace: 'test-workspace', fingerprint: 'test-fingerprint' },
    streaming: false,
    effectiveModel: 'claude-sonnet-4-5'
  })

  return {
    handler,
    account,
    getForceRefreshCalls: () => forceRefreshCalls,
    getHealthPreservingCalls: () => healthPreservingCalls
  }
}

function request(handler: any) {
  return handler.handle(
    'https://q.us-east-1.amazonaws.com/models/claude-sonnet-4-5',
    { body: '{}' },
    () => {}
  )
}

describe('RequestHandler SDK error recovery', () => {
  test('forces one refresh, retries once, then applies permanent bearer failure handling', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, getForceRefreshCalls } = createHarness()

    // Terminal failures now return a host-visible error Response, not a throw,
    // so the reason reaches the user where the toast cannot.
    const response = await request(handler)
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toContain('Kiro:')

    expect(sendCalls).toBe(2)
    expect(getForceRefreshCalls()).toBe(1)
    expect(apiResponseLogCalls).toBe(2)
  })

  test('a refresh that cannot produce a token does not re-post the payload until the budget runs out', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler } = createHarness()

    // Fails without condemning the account, so the loop keeps choosing it. Each
    // pass re-arms the one-shot guard and uploads the whole conversation again —
    // up to max_request_iterations of it — for a token already known dead.
    handler.tokenRefresher.forceRefresh = async () => false
    handler.triggerReauth = async () => false

    await request(handler)

    // One forced refresh, one retry, then the reason reaches the user.
    expect(sendCalls).toBe(2)
  })

  test('does not retry with the same token when refresh cannot produce a new one', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, account } = createHarness()

    handler.tokenRefresher.forceRefresh = async () => {
      account.isHealthy = false
      account.unhealthyReason = 'invalid_grant'
      return false
    }
    handler.triggerReauth = async () => false

    // The account is marked unhealthy, so the next loop iteration escalates to
    // the all-accounts-unhealthy reauth path. With reauth exhausted it returns a
    // host-visible 401 telling the user to sign in again, not an opaque throw.
    const response = await request(handler)
    expect(response.status).toBe(401)
    const body = (await response.json()) as { error: { message: string } }
    expect(body.error.message).toMatch(/sign in again/i)

    // SDK called only once: no retry with the dead token, so no lock-up.
    expect(sendCalls).toBe(1)
  })

  test('returns a context-length response for SDK input overflow', async () => {
    sdkErrorMessage = 'Input is too long for this model'
    sdkErrorName = 'ValidationException'
    sdkHttpStatus = 400
    const { handler, getForceRefreshCalls } = createHarness()

    const response = await request(handler)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        message: 'Input is too long for this model',
        type: 'invalid_request_error',
        code: 'context_length_exceeded'
      }
    })
    expect(sendCalls).toBe(1)
    expect(getForceRefreshCalls()).toBe(0)
  })

  test('maps CONTENT_LENGTH_EXCEEDS_THRESHOLD to context_length_exceeded', async () => {
    sdkErrorMessage = 'Input content length exceeds threshold.'
    sdkErrorName = 'ValidationException'
    sdkErrorReason = 'CONTENT_LENGTH_EXCEEDS_THRESHOLD'
    sdkHttpStatus = 400
    const { handler } = createHarness()

    const response = await request(handler)

    expect(response.status).toBe(400)
    expect((await response.json()).error.code).toBe('context_length_exceeded')
    expect(sendCalls).toBe(1)
  })

  test('does not reset the conversation for a non-conversation ValidationException', async () => {
    sdkErrorMessage = 'Tool schema is invalid'
    sdkErrorName = 'ValidationException'
    sdkErrorReason = 'TOOL_SCHEMA_INVALID'
    sdkHttpStatus = 400
    const { handler } = createHarness()

    expect((await request(handler)).status).toBe(400)

    expect(sendCalls).toBe(1)
  })

  test('resets the conversation once when the service reports a stale id', async () => {
    sdkErrorMessage = 'Invalid conversation id'
    sdkErrorName = 'ValidationException'
    sdkErrorReason = 'INVALID_CONVERSATION_ID'
    sdkHttpStatus = 400
    const { handler } = createHarness()

    expect((await request(handler)).status).toBe(400)

    expect(sendCalls).toBe(2)
  })

  test('IDC account without profileArn never hits the SDK and escalates to reauth', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, account } = createHarness()
    account.profileArn = undefined

    let reauthCalls = 0
    handler.triggerReauth = async () => {
      reauthCalls++
      return false
    }

    const response = await request(handler)
    expect(response.status).toBe(401)
    expect((await response.json()).error.message).toMatch(/sign in again/i)

    expect(sendCalls).toBe(0)
    expect(reauthCalls).toBe(1)
  })
})

describe('RequestHandler catalog recovery wiring', () => {
  test('hands the catalog a recovery that forces a refresh and returns new auth', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, account, getHealthPreservingCalls } = createHarness()

    await request(handler)

    // The handler kicks off discovery on each attempt and gives it a recovery
    // callback (the bearer-403 retry means the loop runs more than once).
    expect(catalogCalls).toBeGreaterThanOrEqual(1)
    expect(typeof catalogRecover).toBe('function')

    // A stale-token discovery calls it: it refreshes and hands back the account's
    // fresh auth so the catalog can retry.
    const refreshesBefore = getHealthPreservingCalls()
    const recovered = await catalogRecover!()
    expect(getHealthPreservingCalls()).toBe(refreshesBefore + 1)
    expect(recovered?.access).toBe(account.accessToken)
    expect(recovered?.access).toContain('fresh-access-token')
  })

  test('recovery never reaches for the refresh that can disable the account', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, getForceRefreshCalls, getHealthPreservingCalls } = createHarness()

    await request(handler)
    await catalogRecover!()

    // Discovery has no authority over whether the key can still chat. Only the
    // request path may condemn an account, so the two counters must not move
    // together — a recovery routed through forceRefresh would take the account
    // down on a failure that says nothing about its access.
    expect(getForceRefreshCalls()).toBe(1)
    expect(getHealthPreservingCalls()).toBe(1)
  })

  test('recovery returns undefined when the refresh yields no new token', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler } = createHarness()
    handler.tokenRefresher.forceRefresh = async () => false
    handler.tokenRefresher.refreshPreservingAccountHealth = async () => false

    await request(handler)

    // The request terminates rather than looping, which is covered above; what
    // matters here is that a recovery with nothing to give reports nothing, so
    // the catalog stops instead of repeating a call it knows is refused.
    expect(typeof catalogRecover).toBe('function')
    expect(await catalogRecover!()).toBeUndefined()
  })
})

test('429 SDK header survives the bridge and the plugin waits at most once per request', async () => {
  sdkErrorMessage = 'Too many requests'
  sdkErrorName = 'ThrottlingException'
  sdkHttpStatus = 429
  sdkRetryAfter = '7'
  const { handler } = createHarness()
  const sleep = mock(async (_ms: number) => {})
  handler.errorHandler.sleepFn = sleep
  try {
    const response = await request(handler)
    expect(response.status).toBe(429)
    expect((await response.json()).error.message).toContain('7s')
    expect(sleep.mock.calls).toEqual([[7000]])
    expect(sendCalls).toBe(2)
  } finally {
    sdkRetryAfter = undefined
  }
})
