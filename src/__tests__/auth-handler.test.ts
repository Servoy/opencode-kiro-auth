import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Capture logger calls so the lock-held test can assert no warning was logged.
const warnings: string[] = []
mock.module('../plugin/sync/kiro-cli.js', () => ({
  syncFromKiroCli: () => Promise.resolve(),
  writeToKiroCli: () => Promise.resolve()
}))
mock.module('../plugin/logger.js', () => ({
  debug: () => {},
  error: () => {},
  log: () => {},
  warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
  setDebugEnabled: () => {},
  getTimestamp: () => '2026-09-24T00:00:00.000Z',
  logApiError: () => {},
  logApiRequest: () => {},
  logApiResponse: () => {}
}))
mock.module('../kiro/auth.js', () => ({
  decodeRefreshToken: (t: string) => ({ refreshToken: t }),
  encodeRefreshToken: (p: any) => p.refreshToken,
  accessTokenExpired: () => false
}))

import { AuthHandler } from '../core/auth/auth-handler.js'
import type { KiroAuthDetails, ManagedAccount } from '../plugin/types.js'
import { hostAuthDir } from './helpers/cleanup.js'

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

function makeAuth(): KiroAuthDetails {
  return {
    refresh: 'refresh-token',
    access: 'access-token',
    expires: Date.now() + 3600000, // not expired -> no refresh attempted
    authMethod: 'idc',
    region: 'eu-central-1',
    profileArn: 'arn:aws:codewhisperer:eu-central-1:000000:profile/ABC'
  }
}

function makeManager(acc: ManagedAccount) {
  return {
    getAccounts: () => [acc],
    toAuthDetails: () => makeAuth(),
    updateUsage: () => {}
  }
}

const fakeRepo: any = {
  batchSave: async () => {},
  invalidateCache: () => {},
  findAll: async () => []
}

const CREDIT_RESPONSE = JSON.stringify({
  usageBreakdownList: [
    {
      freeTrialInfo: null,
      currentUsage: 70,
      currentUsageWithPrecision: 70.45,
      usageLimit: 10000,
      usageLimitWithPrecision: 10000,
      displayNamePlural: 'Credits',
      resourceType: 'CREDIT'
    }
  ],
  userInfo: { email: 'test@example.com' }
})

describe('AuthHandler.refreshUsageFromApi', () => {
  // A held lock leaks into the next test in the shared Bun process; start clean.
  beforeEach(async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    kiroDb.releaseUsageSyncLock()
  })

  test('fetches live usage and updates the account with dashboard credits', async () => {
    const acc = makeAccount({ usedCount: 4292, limitCount: 10000 }) // stale prior-period value
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    const original = globalThis.fetch
    globalThis.fetch = mock(async () => new Response(CREDIT_RESPONSE, { status: 200 })) as any
    try {
      await handler.refreshUsageFromApi()
      expect(acc.usedCount).toBe(70.45)
      expect(acc.limitCount).toBe(10000)
    } finally {
      globalThis.fetch = original
    }
  })

  test('keeps stored value when the live fetch fails', async () => {
    const acc = makeAccount({ usedCount: 70.45, limitCount: 10000 })
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    const original = globalThis.fetch
    globalThis.fetch = mock(async () => new Response('boom', { status: 500 })) as any
    try {
      await handler.refreshUsageFromApi()
      expect(acc.usedCount).toBe(70.45) // unchanged
    } finally {
      globalThis.fetch = original
    }
  })

  test('is a one-time guard (skips the second call)', async () => {
    const acc = makeAccount()
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = mock(async () => {
      calls++
      return new Response(CREDIT_RESPONSE, { status: 200 })
    }) as any
    try {
      await handler.refreshUsageFromApi()
      await handler.refreshUsageFromApi()
      expect(calls).toBe(1)
    } finally {
      globalThis.fetch = original
    }
  })

  test('does not release the usage-sync lock after fetching (holds it for the TTL)', async () => {
    // Must stay held so siblings within the TTL skip; releasing it 429s in turn.
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    const acc = makeAccount({ usedCount: 70.45, limitCount: 10000 })
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    const original = globalThis.fetch
    globalThis.fetch = mock(async () => new Response(CREDIT_RESPONSE, { status: 200 })) as any
    try {
      await handler.refreshUsageFromApi()
      // Lock still held: a sibling instance would find it locked and skip.
      expect(kiroDb.isUsageSyncLockHeld()).toBe(true)
    } finally {
      globalThis.fetch = original
      kiroDb.releaseUsageSyncLock()
    }
  })

  test('re-syncs a quota-exhausted account whose recovery window has passed', async () => {
    // The real regression: an account marked unhealthy on "You have reached the
    // limit." with a recoveryTime now in the past. It must be re-fetched so its
    // reset quota and overage status are read, instead of staying frozen.
    const acc = makeAccount({
      profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/A',
      usedCount: 9999.68,
      limitCount: 10000,
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'You have reached the limit.',
      recoveryTime: Date.now() - 60_000
    })
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = mock(async () => {
      calls++
      return new Response(CREDIT_RESPONSE, { status: 200 })
    }) as any
    try {
      await handler.refreshUsageFromApi()
      expect(calls).toBe(1)
      expect(acc.usedCount).toBe(70.45) // fresh (reset) quota read
    } finally {
      globalThis.fetch = original
      const { kiroDb } = await import('../plugin/storage/sqlite.js')
      kiroDb.releaseUsageSyncLock()
    }
  })

  test('does not re-sync an account still inside its recovery window', async () => {
    const acc = makeAccount({
      profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/A',
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'You have reached the limit.',
      recoveryTime: Date.now() + 3_600_000
    })
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = mock(async () => {
      calls++
      return new Response(CREDIT_RESPONSE, { status: 200 })
    }) as any
    try {
      await handler.refreshUsageFromApi()
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = original
      const { kiroDb } = await import('../plugin/storage/sqlite.js')
      kiroDb.releaseUsageSyncLock()
    }
  })

  test('does not re-sync a permanently-unusable account', async () => {
    const acc = makeAccount({
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'ExpiredTokenException'
    })
    const handler = new AuthHandler(
      { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
      fakeRepo
    )
    handler.setAccountManager(makeManager(acc))

    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = mock(async () => {
      calls++
      return new Response(CREDIT_RESPONSE, { status: 200 })
    }) as any
    try {
      await handler.refreshUsageFromApi()
      expect(calls).toBe(0)
    } finally {
      globalThis.fetch = original
      const { kiroDb } = await import('../plugin/storage/sqlite.js')
      kiroDb.releaseUsageSyncLock()
    }
  })

  test('skips fetch silently when another instance holds the usage-sync lock', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    expect(kiroDb.acquireUsageSyncLock()).toBe(true)
    try {
      const acc = makeAccount({ usedCount: 70.45, limitCount: 10000 })
      const handler = new AuthHandler(
        { usage_tracking_enabled: true, token_expiry_buffer_ms: 300000, auto_sync_kiro_cli: false },
        fakeRepo
      )
      handler.setAccountManager(makeManager(acc))

      let calls = 0
      const original = globalThis.fetch
      globalThis.fetch = mock(async () => {
        calls++
        return new Response(CREDIT_RESPONSE, { status: 200 })
      }) as any
      warnings.length = 0
      try {
        await handler.refreshUsageFromApi()
        expect(calls).toBe(0)
        // A skipped sync is expected, not a failure worth warning about.
        expect(warnings.some((w) => w.includes('Startup usage fetch failed'))).toBe(false)
      } finally {
        globalThis.fetch = original
        kiroDb.releaseUsageSyncLock()
      }
    } finally {
      // Defensive: even if a test fails before releasing, clear the lock so
      // sibling tests start with a clean slate.
      kiroDb.releaseUsageSyncLock()
    }
  })
})

describe('what the sign-in form offers', () => {
  function promptsFor(config: Record<string, unknown>) {
    const handler = new AuthHandler(config as any, {} as any)
    handler.setAccountManager({} as any)
    return handler.getMethods().flatMap((m: any) => m.prompts ?? [])
  }

  test('shows the configured values, since OpenCode cannot prefill a field', () => {
    // A text prompt takes message, placeholder, validate and when — there is
    // no default. The placeholder is the only place a known value can show.
    const prompts = promptsFor({
      idc_start_url: 'https://d-996749b310.awsapps.com/start',
      idc_region: 'eu-central-1',
      idc_profile_arn: 'arn:aws:codewhisperer:eu-central-1:1:profile/AAA'
    })

    const placeholders = prompts.map((p: any) => p.placeholder)
    expect(placeholders).toContain('https://d-996749b310.awsapps.com/start')
    expect(placeholders).toContain('eu-central-1')
    expect(placeholders).toContain('arn:aws:codewhisperer:eu-central-1:1:profile/AAA')
  })

  test('falls back to an example when nothing is configured', () => {
    const prompts = promptsFor({})
    const startUrl = prompts.find((p: any) => p.key === 'start_url')
    expect(startUrl.placeholder).toBe('https://your-company.awsapps.com/start')
  })

  test('leaving a field blank is allowed when a value is already stored', () => {
    const prompts = promptsFor({
      idc_profile_arn: 'arn:aws:codewhisperer:eu-central-1:1:profile/AAA'
    })
    const arn = prompts.find((p: any) => p.key === 'profile_arn')
    expect(arn.validate('')).toBeUndefined()
  })
})

describe('the API key sign-in method', () => {
  // A configured key flips the prompt to its "leave blank to reuse" shape. These
  // tests assert the no-key shape, so clear a developer's exported KIRO_API_KEY.
  const savedEnvKey = process.env.KIRO_API_KEY
  beforeEach(() => {
    delete process.env.KIRO_API_KEY
  })
  afterEach(() => {
    if (savedEnvKey === undefined) delete process.env.KIRO_API_KEY
    else process.env.KIRO_API_KEY = savedEnvKey
  })

  function methods(config: Record<string, unknown> = {}) {
    const handler = new AuthHandler(config as any, {} as any)
    handler.setAccountManager({} as any)
    return handler.getMethods() as any[]
  }

  const KEY = 'ksk_TESTKEY000000000000000000000000'

  test('is offered third, as type api with a single api_key prompt', () => {
    const all = methods()
    expect(all).toHaveLength(3)
    expect(all.map((m) => m.type)).toEqual(['oauth', 'oauth', 'api'])
    expect(all[2].label).toBe('Kiro API key')
    expect(all[2].prompts).toHaveLength(1)
    expect(all[2].prompts[0].key).toBe('api_key')
    expect(all[2].prompts[0].type).toBe('text')
  })

  test('the two Identity Center methods are unchanged', () => {
    const [builder, profile] = methods()
    expect(builder.label).toBe('AWS Builder ID / IAM Identity Center')
    expect(profile.label).toBe('IAM Identity Center with Profile ARN')
    expect(builder.prompts.map((p: any) => p.key)).toEqual(['start_url', 'idc_region'])
  })

  test('the prompt accepts a ksk_ key, with or without stray whitespace', () => {
    const { validate } = methods()[2].prompts[0]
    expect(validate(KEY)).toBeUndefined()
    expect(validate(`  ${KEY}\n`)).toBeUndefined()
  })

  test('the prompt rejects anything else without echoing it', () => {
    const { validate } = methods()[2].prompts[0]
    expect(validate('')).toBe('Enter a Kiro API key starting with ksk_')
    for (const bad of ['ksk_short', 'sk-ant-api03-0000000000000000000', `${KEY} extra`]) {
      const message = validate(bad)
      expect(typeof message).toBe('string')
      expect(message).not.toContain(bad)
    }
  })

  test('authorize signs in through ApiKeyAuthMethod and hands the host only the placeholder', async () => {
    const original = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      seen.push(url)
      if (url.includes('management.')) {
        return new Response(
          JSON.stringify({ profile: { arn: 'arn:aws:codewhisperer:us-east-1:1:profile/AAA' } }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ userInfo: { email: 'k@example.com' } }), { status: 200 })
    }) as unknown as typeof fetch

    const saved: any[] = []
    const handler = new AuthHandler(
      { default_region: 'us-east-1' } as any,
      {
        save: async (acc: any) => {
          saved.push(acc)
        }
      } as any
    )
    handler.setAccountManager({ addAccount: async () => {} } as any)

    try {
      const result = await (handler.getMethods() as any[])[2].authorize({ api_key: KEY })
      expect(result).toEqual({ type: 'success', key: 'kiro-managed' })
      expect(saved).toHaveLength(1)
      expect(saved[0].accessToken).toBe(KEY)
      expect(seen.some((u) => u.includes('management.us-east-1.kiro.dev'))).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('AuthHandler.initialize auto-registers a configured API key', () => {
  const savedEnvKey = process.env.KIRO_API_KEY
  const KEY = 'ksk_AUTOREGISTER0000000000000000000'
  beforeEach(() => {
    delete process.env.KIRO_API_KEY
  })
  afterEach(() => {
    if (savedEnvKey === undefined) delete process.env.KIRO_API_KEY
    else process.env.KIRO_API_KEY = savedEnvKey
  })

  // A repo whose findAll returns the given accounts, recording saves. Real
  // AuthHandler, real ApiKeyAuthMethod — only the DB boundary and network are
  // stubbed, so initialize's skip-if-exists guard runs for real.
  function setup(existing: ManagedAccount[]) {
    const saved: ManagedAccount[] = []
    const repo: any = {
      findAll: async () => existing,
      save: async (a: ManagedAccount) => void saved.push(a),
      invalidateCache: () => {}
    }
    const handler = new AuthHandler(
      { default_region: 'eu-central-1', auto_sync_kiro_cli: false },
      repo
    )
    handler.setAccountManager({ getAccounts: () => existing, addAccount: async () => {} } as any)
    return { handler, saved }
  }

  const original = globalThis.fetch
  function stubKiro() {
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('management.')) {
        return new Response(
          JSON.stringify({ profile: { arn: 'arn:aws:codewhisperer:eu-central-1:1:profile/A' } }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ userInfo: { email: 'k@example.com' } }), { status: 200 })
    }) as unknown as typeof fetch
  }

  test('registers the key when no apikey account exists yet', async () => {
    process.env.KIRO_API_KEY = KEY
    const { handler, saved } = setup([])
    stubKiro()
    try {
      await handler.initialize()
    } finally {
      globalThis.fetch = original
    }
    expect(saved).toHaveLength(1)
    expect(saved[0]!.authMethod).toBe('apikey')
    expect(saved[0]!.accessToken).toBe(KEY)
  })

  test('skips when an apikey account already exists — no second GetProfile', async () => {
    process.env.KIRO_API_KEY = KEY
    const existing: ManagedAccount = {
      id: 'existing',
      email: 'k@example.com',
      authMethod: 'apikey',
      region: 'eu-central-1',
      refreshToken: 'apikey:ffff',
      accessToken: KEY,
      expiresAt: 0,
      rateLimitResetTime: 0,
      isHealthy: true,
      failCount: 0
    }
    const { handler, saved } = setup([existing])
    let fetched = false
    globalThis.fetch = (async () => {
      fetched = true
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    try {
      await handler.initialize()
    } finally {
      globalThis.fetch = original
    }
    expect(saved).toHaveLength(0)
    expect(fetched).toBe(false)
  })

  test('does nothing when no key is configured', async () => {
    const { handler, saved } = setup([])
    let fetched = false
    globalThis.fetch = (async () => {
      fetched = true
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    try {
      await handler.initialize()
    } finally {
      globalThis.fetch = original
    }
    expect(saved).toHaveLength(0)
    expect(fetched).toBe(false)
  })
})

describe('AuthHandler.initialize reconciles a withdrawn API key', () => {
  const savedEnvKey = process.env.KIRO_API_KEY
  const savedHome = process.env.HOME
  const savedXdg = process.env.XDG_DATA_HOME
  const savedLocalAppData = process.env.LOCALAPPDATA
  let home: string

  beforeEach(() => {
    delete process.env.KIRO_API_KEY
    home = mkdtempSync(join(tmpdir(), 'kiro-reconcile-'))
    process.env.HOME = home
    process.env.XDG_DATA_HOME = join(home, '.local', 'share')
    // getOpenCodeAuthPath reads LOCALAPPDATA on Windows — without this the
    // default credential probe reads the developer's real auth.json instead of
    // the fixture's, and "host still holds the credential" answers from the
    // wrong file.
    if (process.platform === 'win32') process.env.LOCALAPPDATA = join(home, 'AppData', 'Local')
  })
  afterEach(() => {
    if (savedEnvKey === undefined) delete process.env.KIRO_API_KEY
    else process.env.KIRO_API_KEY = savedEnvKey
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = savedXdg
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = savedLocalAppData
    rmSync(home, { recursive: true, force: true })
  })

  function writeHostAuth(entry: unknown): void {
    const dir = hostAuthDir(home)
    mkdirSync(dir, { recursive: true })
    const auth = entry === undefined ? {} : { kiro: entry }
    writeFileSync(join(dir, 'auth.json'), JSON.stringify(auth))
  }

  // A real kiroDb seeded with an apikey account; the reconcile deletes from it.
  async function seedApiKeyAccount(): Promise<{ id: string }> {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    for (const row of kiroDb.getAccounts()) await kiroDb.deleteAccount(row.id)
    const acc = makeAccount({
      id: 'withdrawn-key',
      email: 'pipeline@x',
      authMethod: 'apikey',
      profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/P',
      accessToken: 'ksk_WITHDRAWN00000000000000000000000'
    })
    await kiroDb.upsertAccount(acc)
    return { id: acc.id }
  }

  function handlerOver(
    accountManager: any,
    hostCredentialProbe?: () => boolean | Promise<boolean>
  ): AuthHandler {
    const repo =
      new (require('../infrastructure/database/account-repository.js').AccountRepository)(
        new (require('../infrastructure/database/account-cache.js').AccountCache)(0)
      )
    const h = new AuthHandler({ auto_sync_kiro_cli: false }, repo, 'kiro', hostCredentialProbe)
    h.setAccountManager(accountManager)
    return h
  }

  test('deletes the stored apikey account when the host no longer holds a key', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth(undefined) // OpenCode logout: no kiro entry

    const pool = [makeAccount({ id: 'withdrawn-key', authMethod: 'apikey' })]
    const removed: string[] = []
    const am = {
      getAccounts: () => pool,
      removeAccount: (a: ManagedAccount) => removed.push(a.id),
      toAuthDetails: () => makeAuth()
    }
    await handlerOver(am).initialize()

    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(false)
    expect(removed).toContain('withdrawn-key')
  })

  test('keeps the account when the host still holds the credential', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth({ type: 'api', key: 'kiro-managed' })

    await handlerOver({ getAccounts: () => [], toAuthDetails: () => makeAuth() }).initialize()

    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(true)
  })

  test('keeps the account when a key is still configured, even with no host entry', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth(undefined)
    process.env.KIRO_API_KEY = 'ksk_STILLCONFIGURED0000000000000000'

    await handlerOver({ getAccounts: () => [], toAuthDetails: () => makeAuth() }).initialize()

    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(true)
  })

  test('keeps the account when a v2 host probe reports an active connection', async () => {
    // OpenCode v2 stores the Kiro connection in its own store, not auth.json.
    // The probe must keep a signed-in API-key account from being deleted.
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth(undefined)
    let probed = 0

    await handlerOver({ getAccounts: () => [], toAuthDetails: () => makeAuth() }, () => {
      probed++
      return true
    }).initialize()

    expect(probed).toBe(1)
    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(true)
  })

  test('deletes the account when a v2 host probe reports no active connection', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth(undefined)
    const pool = [makeAccount({ id: 'withdrawn-key', authMethod: 'apikey' })]
    const removed: string[] = []

    await handlerOver(
      {
        getAccounts: () => pool,
        removeAccount: (a: ManagedAccount) => removed.push(a.id),
        toAuthDetails: () => makeAuth()
      },
      () => false
    ).initialize()

    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(false)
    expect(removed).toContain('withdrawn-key')
  })

  test('keeps the account when the v2 host probe throws', async () => {
    const { kiroDb } = await import('../plugin/storage/sqlite.js')
    await seedApiKeyAccount()
    writeHostAuth(undefined)

    await handlerOver({ getAccounts: () => [], toAuthDetails: () => makeAuth() }, () => {
      throw new Error('host unavailable')
    }).initialize()

    expect(kiroDb.getAccounts().some((r) => r.auth_method === 'apikey')).toBe(true)
  })
})
