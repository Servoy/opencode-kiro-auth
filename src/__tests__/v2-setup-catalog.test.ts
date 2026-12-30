import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KiroAuthDetails, ManagedAccount } from '../plugin/types.js'
import type { V2ProviderEditor } from '../v2/types.js'

// Never use the caller's credential files or rely on another test file's DB.
const fixtureDir = mkdtempSync(join(tmpdir(), 'kiro-v2-startup-'))
const savedEnv = Object.fromEntries(
  [
    'KIRO_CONFIG_DIR',
    'KIRO_CACHE_DIR',
    'XDG_DATA_HOME',
    'LOCALAPPDATA',
    'KIRO_API_KEY',
    'KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME'
  ].map((key) => [key, process.env[key]])
)
process.env.KIRO_CONFIG_DIR = join(fixtureDir, 'config')
process.env.KIRO_CACHE_DIR = join(fixtureDir, 'cache')
process.env.XDG_DATA_HOME = join(fixtureDir, 'data')
process.env.LOCALAPPDATA = join(fixtureDir, 'data')
delete process.env.KIRO_API_KEY
delete process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME
mkdirSync(process.env.KIRO_CONFIG_DIR, { recursive: true })
writeFileSync(
  join(process.env.KIRO_CONFIG_DIR, 'kiro.json'),
  JSON.stringify({ auto_sync_kiro_cli: false, usage_tracking_enabled: false })
)
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  // The process-shared SQLite connection stays open under WAL; the fixture is
  // in the OS temp directory rather than the developer's credential store.
})

// The catalog must be able to recover from a stale token at startup, where it is
// most likely to meet one: a cold start reads the token straight off disk and
// it may have lapsed since. Without a recovery the first lookup of every session
// logs a failure and falls back to the built-in windows.
let capturedRecovery: (() => Promise<unknown>) | undefined
let discoveryCalls = 0
const discovered: KiroAuthDetails[] = []
/** Every status the plugin reported to the host, so a silent dead end is visible. */
const reportedStatus: unknown[] = []

// Import the real module before mocking it — the mock factory must not import
// the module it replaces, and mock.module is process-global so every other
// export has to survive. See AGENTS.md testing standard.
const realModels = await import('../plugin/models.js')
mock.module('../plugin/models.js', () => ({
  ...realModels,
  refreshModelCatalog: async (auth: KiroAuthDetails, recover?: () => Promise<unknown>) => {
    discoveryCalls++
    discovered.push(auth)
    capturedRecovery = recover
  }
}))

const { createV2Setup } = await import('../v2/setup.js')
const { kiroDb } = await import('../plugin/storage/sqlite.js')
const { apiKeyFingerprint } = await import('../core/auth/api-key-method.js')
const { getLogPath } = await import('../plugin/logger.js')
const KEY = 'ksk_STARTUP_FIXTURE000000000000000000'
const account: ManagedAccount = {
  id: 'startup-api-key',
  email: 'startup@fixture.invalid',
  authMethod: 'apikey',
  profileArn: 'arn:aws:codewhisperer:eu-central-1:123:profile/STARTUP',
  region: 'eu-central-1',
  refreshToken: apiKeyFingerprint(KEY),
  accessToken: KEY,
  expiresAt: Date.now() + 3_600_000,
  rateLimitResetTime: 0,
  isHealthy: true,
  failCount: 0,
  lastUsed: 0,
  usedCount: 25,
  limitCount: 100
}

/** Whether the host already holds a Kiro credential; false is the dead end. */
let hostHasConnection = true
let hostLookupFails = false

function fakeCtx() {
  const reg = { dispose: async () => {} }
  let reloaded = false
  const modelNames: string[] = []
  const hookCalls: Array<{ name: string; options: unknown }> = []
  const ctx: unknown = {
    location: { directory: fixtureDir, project: { id: 'test' } },
    options: {},
    provider: {
      transform: async (cb: (e: V2ProviderEditor) => void) => {
        cb({ add: ({ models }) => modelNames.push(...models.map((m) => m.name)), update: () => {} })
        return reg
      },
      reload: async () => {}
    },
    model: { transform: async () => reg, reload: async () => {} },
    tool: { transform: async () => reg },
    websearch: {
      transform: async (cb: (e: unknown) => void) => {
        cb({ add: () => {}, update: () => {} })
        return reg
      }
    },
    integration: {
      transform: async (cb: (e: unknown) => void) => {
        cb({ update: () => {}, method: { update: () => {} } })
        return reg
      },
      reload: async () => {
        reloaded = true
      },
      connection: {
        active: async () => {
          expect(reloaded).toBe(true)
          if (hostLookupFails) throw new Error('fixture lookup failed')
          return hostHasConnection
            ? { type: 'credential', id: 'ci', label: 'Kiro', method: 'oauth' }
            : undefined
        },
        resolve: async () => undefined,
        status: async (input: { status: unknown }) => {
          reportedStatus.push(input.status)
        }
      }
    },
    session: {
      hook: async (name: string, _cb: unknown, options?: unknown) => {
        hookCalls.push({ name, options })
        return reg
      }
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          /* no events */
        }
      })
    }
  }
  return { ctx, hookCalls, modelNames }
}

describe('v2 startup with stored API-key account', () => {
  beforeAll(async () => {
    await kiroDb.upsertAccount(account)
    kiroDb.saveQuotaInfo(account.id, { overageRate: 0.04 })
    expect(kiroDb.getAccounts().map((row) => row.id)).toEqual([account.id])
  })

  async function boot() {
    discoveryCalls = 0
    discovered.length = 0
    reportedStatus.length = 0
    const { ctx, hookCalls, modelNames } = fakeCtx()
    const cleanup = await createV2Setup('kiro')(ctx as never)
    try {
      expect(kiroDb.getAccounts().map((row) => row.id)).toEqual([account.id])
      expect(kiroDb.getAccounts()[0].access_token).toBe(KEY)
      return {
        hookCalls,
        modelNames,
        discoveryCalls,
        capturedAuth: discovered[0],
        reportedStatus: [...reportedStatus]
      }
    } finally {
      await cleanup()
    }
  }

  test('active v2 connection keeps the stored API key without legacy auth.json', async () => {
    const result = await boot()
    expect(result.discoveryCalls).toBe(1)
    expect(result.capturedAuth?.access).toBe(KEY)
    expect(typeof capturedRecovery).toBe('function')
    expect(result.reportedStatus).toEqual([])
    expect(result.hookCalls).toEqual([
      { name: 'http.request', options: { providerID: 'kiro' } },
      { name: 'http.response', options: { providerID: 'kiro' } }
    ])
  })

  test('absent connection parks the key and a later connected startup recovers it', async () => {
    hostHasConnection = false
    try {
      expect((await boot()).discoveryCalls).toBe(0)
      // A new manager must load the exact same persisted key at next startup.
      hostHasConnection = true
      expect((await boot()).capturedAuth?.access).toBe(KEY)
    } finally {
      hostHasConnection = true
    }
  })

  test('a stale legacy credential does not override confirmed v2 absence', async () => {
    const dir = join(fixtureDir, 'data', 'opencode')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'auth.json'),
      JSON.stringify({ kiro: { type: 'api', key: 'kiro-managed' } })
    )
    hostHasConnection = false
    try {
      expect((await boot()).discoveryCalls).toBe(0)
    } finally {
      hostHasConnection = true
      writeFileSync(join(dir, 'auth.json'), '{}')
    }
  })

  test('rejecting host lookup parks the key without treating failure as absence', async () => {
    hostLookupFails = true
    try {
      const before = readFileSync(getLogPath(), 'utf8').length
      const result = await boot()
      expect(result.discoveryCalls).toBe(0)
      expect(result.reportedStatus).toEqual([])
      const log = readFileSync(getLogPath(), 'utf8').slice(before)
      expect(log).toContain('v2 host credential lookup failed; stored API-key accounts parked')
      expect(log).not.toContain('API key not visible to this process')
    } finally {
      hostLookupFails = false
    }
    expect((await boot()).capturedAuth?.access).toBe(KEY)
  })

  test('an explicitly configured matching API key takes precedence over lookup failure', async () => {
    process.env.KIRO_API_KEY = KEY
    hostHasConnection = false
    try {
      expect((await boot()).capturedAuth?.access).toBe(KEY)
      hostLookupFails = true
      expect((await boot()).capturedAuth?.access).toBe(KEY)
    } finally {
      delete process.env.KIRO_API_KEY
      hostHasConnection = true
      hostLookupFails = false
    }
  })

  test('v2 model names show estimated spent-credit price only when opted in', async () => {
    const enabled = process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME
    async function names() {
      const { ctx, modelNames } = fakeCtx()
      const cleanup = await createV2Setup('kiro')(ctx as never)
      try {
        expect(modelNames.length).toBeGreaterThan(0)
        return modelNames
      } finally {
        await cleanup()
      }
    }
    try {
      delete process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME
      expect((await names()).every((name) => !name.includes('overage est.'))).toBe(true)
      process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME = 'true'
      expect((await names()).every((name) => name.includes('overage est. $1.00'))).toBe(true)
    } finally {
      if (enabled === undefined) delete process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME
      else process.env.KIRO_SHOW_OVERAGE_ESTIMATE_IN_MODEL_NAME = enabled
    }
  })
})
