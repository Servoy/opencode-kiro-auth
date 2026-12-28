import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  MODEL_SPECS,
  buildModelRegistry,
  isGatedModel,
  shouldHideUnserved
} from '../plugin/model-registry.js'
import {
  accountKey,
  refreshModelCatalog,
  resetMemoryOnly,
  resetModelCatalog,
  subscribeCatalogUpdated
} from '../plugin/models.js'
import { kiroDb } from '../plugin/storage/sqlite.js'

const originalFetch = globalThis.fetch
const EU = { region: 'eu-central-1', profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/A' }
const US = { region: 'us-east-1', profileArn: 'arn:aws:codewhisperer:us-east-1:1:profile/B' }

/** What an EU Enterprise profile is served: no Fable, Kimi or Sonnet 5.6, but Astra and Grok. */
const EU_CATALOG = [
  'auto',
  'claude-sonnet-5.5',
  'claude-opus-5.5',
  'gpt-6.2-astra',
  'grok-4.7'
].map((modelId) => ({ modelId, tokenLimits: { maxInputTokens: 1000000 } }))

/** An account manager stand-in: the two methods shouldHideUnserved reads. */
function accountsIn(...regions: Array<typeof EU>) {
  const list = regions.map((r, i) => ({ id: `a${i}`, ...r }))
  return {
    getAccounts: () => list as never[],
    toAuthDetails: (a: never) => ({ ...(a as object), access: 'token' }) as never
  }
}

function stubCatalog(models: unknown[]): { calls: number } {
  const state = { calls: 0 }
  globalThis.fetch = (async () => {
    state.calls++
    return new Response(JSON.stringify({ models }), { status: 200 })
  }) as unknown as typeof fetch
  return state
}

const authOf = (r: typeof EU) => ({ ...r, access: 'token' }) as never

beforeEach(() => resetModelCatalog())
afterEach(() => {
  globalThis.fetch = originalFetch
  resetModelCatalog()
})

describe('hiding the models an account is not served', () => {
  test('lists everything while no catalog is known, as before', () => {
    expect(shouldHideUnserved({}, accountsIn(EU))).toBe(false)
    const ids = Object.keys(buildModelRegistry('', { hideUnserved: false }))
    expect(ids.sort()).toEqual(Object.keys(MODEL_SPECS).sort())
  })

  test('drops gated models the catalog lacks and keeps the ones it lists', async () => {
    stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))

    expect(shouldHideUnserved({}, accountsIn(EU))).toBe(true)
    const ids = Object.keys(buildModelRegistry('', { hideUnserved: true }))

    for (const hidden of ['claude-fable-5-1', 'claude-fable-5-2', 'claude-sonnet-5-6', 'kimi-k3']) {
      expect(ids).not.toContain(hidden)
    }
    for (const kept of ['gpt-6.2-astra', 'grok-4.7']) expect(ids).toContain(kept)
  })

  test('never hides a model everybody has, whatever the catalog says', async () => {
    // DeepSeek and GLM are documented for everyone but absent from some catalogs.
    stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))

    const ids = Object.keys(buildModelRegistry('', { hideUnserved: true }))
    const everyone = Object.keys(MODEL_SPECS).filter((id) => !isGatedModel(id))
    expect(everyone.length).toBeGreaterThan(10)
    for (const id of everyone) expect(ids).toContain(id)
  })

  test('an almost empty catalog still leaves the ungated list', async () => {
    stubCatalog([{ modelId: 'auto', tokenLimits: { maxInputTokens: 1000000 } }])
    await refreshModelCatalog(authOf(EU))

    const ids = Object.keys(buildModelRegistry('', { hideUnserved: true }))
    expect(ids.length).toBe(Object.keys(MODEL_SPECS).filter((id) => !isGatedModel(id)).length)
  })

  test('does nothing with accounts in more than one region', async () => {
    stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))

    expect(shouldHideUnserved({}, accountsIn(EU, US))).toBe(false)
  })

  test('does nothing when the setting is off', async () => {
    stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))

    expect(shouldHideUnserved({ hide_unavailable_models: false }, accountsIn(EU))).toBe(false)
  })

  test('does nothing for the catalog of a different account', async () => {
    stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(US))

    expect(shouldHideUnserved({}, accountsIn(EU))).toBe(false)
  })

  test('never throws: a broken account list shows everything', () => {
    const broken = {
      getAccounts: () => {
        throw new Error('db gone')
      },
      toAuthDetails: () => ({}) as never
    }
    expect(shouldHideUnserved({}, broken as never)).toBe(false)
  })
})

describe('many projects starting at once', () => {
  test('a second project adopts the stored catalog without a request', async () => {
    const state = stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))
    expect(state.calls).toBe(1)

    resetMemoryOnly() // a new project: empty memory, same kiro.db
    expect(shouldHideUnserved({}, accountsIn(EU))).toBe(true)
    expect(state.calls).toBe(1)
  })

  test('a stale stored catalog narrows the list but is still refreshed afterwards', async () => {
    const state = stubCatalog(EU_CATALOG)
    await refreshModelCatalog(authOf(EU))

    const key = accountKey(authOf(EU))
    const row = kiroDb.getModelCatalog(key)!
    kiroDb.setModelCatalog(key, row.models, 0, row.ttlMs) // lapsed long ago
    resetMemoryOnly()

    let announced = 0
    const unsubscribe = subscribeCatalogUpdated(() => announced++)
    try {
      expect(shouldHideUnserved({}, accountsIn(EU))).toBe(true)
      expect(announced).toBe(0) // a lapsed catalog must not trigger host reloads
    } finally {
      unsubscribe()
    }
    expect(state.calls).toBe(1)

    await refreshModelCatalog(authOf(EU))
    expect(state.calls).toBe(2)
  })
})

describe('Grok 4.7', () => {
  test('is advertised with the 500K window kiro.dev documents', () => {
    const grok = (buildModelRegistry() as Record<string, any>)['grok-4.7']
    expect(grok.name).toBe('Grok 4.7 (2.7x)')
    expect(grok.limit.context).toBe(500000)
  })

  test('takes the effort dial and window from the account catalog', async () => {
    stubCatalog([
      {
        modelId: 'grok-4.7',
        tokenLimits: { maxInputTokens: 500000, maxOutputTokens: 64000 },
        supportedInputTypes: ['TEXT', 'IMAGE'],
        additionalModelRequestFieldsSchema: {
          properties: {
            reasoning: { properties: { effort: { enum: ['low', 'medium', 'high', 'xhigh'] } } }
          }
        }
      }
    ])
    await refreshModelCatalog(authOf(EU))

    const grok = (buildModelRegistry() as Record<string, any>)['grok-4.7']
    expect(Object.keys(grok.variants)).toEqual(['low', 'medium', 'high', 'xhigh'])
  })
})
