import { KIRO_CONSTANTS, MODEL_MAPPING, resolveAccountRegion, SUPPORTED_MODELS } from '../constants'
import { describeError } from './describe-error.js'
import { kiroHeaders } from './http-headers.js'
import * as logger from './logger'
import { kiroDb } from './storage/sqlite'
import type { KiroAuthDetails } from './types'

export function resolveKiroModel(model: string): string {
  const resolved = MODEL_MAPPING[model]
  if (!resolved) {
    throw new Error(`Unsupported model: ${model}. Supported models: ${SUPPORTED_MODELS.join(', ')}`)
  }
  return resolved
}

/**
 * Shape of the stored catalog. Bump it whenever ModelCapabilities gains a
 * field: a row written before that field existed reads it back as undefined,
 * which is not the same as the service having said no — and a plugin that
 * cannot tell those apart acts on an answer nobody gave.
 */
const CATALOG_VERSION = 5
const VERSION_KEY = '__catalogVersion'

const CATALOG_TTL_MS = 30 * 60 * 1000
/** A failed lookup is retried sooner than a good one is refreshed, but not on
 *  every request: an unreachable catalog must not become a request per call. */
const CATALOG_RETRY_MS = 5 * 60 * 1000
/** Long enough that no session outlives it; see isPermanentCatalogError. */
const CATALOG_UNRECOVERABLE_MS = 24 * 60 * 60 * 1000

/**
 * What the service says about prompt caching for one model.
 *
 * Read and reported, never acted on. Kiro has answered every request this
 * plugin sends with zero cached tokens — 18,079 responses, 4.5 billion input
 * tokens, not one cache read — so the only open question is whether the
 * service offers caching to this account at all. That question is the
 * service's to answer, and this is where it says so.
 *
 * The block is read from `promptCaching` on the model entry, the shape the
 * recorded catalog fixture carries. A service that moved or renamed it would
 * leave {@link supported} false for every model rather than guessing.
 */
export interface PromptCachingSupport {
  /** Whether the service says this model can cache a prompt prefix. */
  supported: boolean
  /** Smallest prefix, in tokens, a checkpoint may cover. */
  minimumTokensPerCheckpoint?: number
  /** How many checkpoints one request may carry. */
  maximumCheckpointsPerRequest?: number
}

/**
 * What the service says a model can do, as ListAvailableModels reports it.
 *
 * Every field is optional: the catalog omits what does not apply, and a model
 * absent from it keeps whatever the built-in table says.
 */
export interface ModelCapabilities {
  maxInputTokens?: number
  maxOutputTokens?: number
  rateMultiplier?: number
  /** Lowercased input modalities, e.g. ['text', 'image']. */
  inputTypes?: string[]
  /** Effort levels the model accepts, in the order the service lists them. */
  efforts?: string[]
  /** Where the schema takes effort: Claude's output_config or the reasoning block. */
  effortChannel?: 'output_config' | 'reasoning'
  /** Wire value that turns thinking off, or undefined if the model has none. */
  thinkingOffChannel?: 'disabled' | 'none'
  /** Whether the model accepts an additionalModelRequestFields block at all. */
  supportsRequestFields?: boolean
  /** Whether the schema lists max_tokens; with additionalProperties false, an unlisted key is a 400. */
  acceptsMaxTokens?: boolean
  /** The schema's max_tokens maximum, when it states one. */
  maxTokensCeiling?: number
  /** What the service says about prompt caching; absent when it says nothing. */
  promptCaching?: PromptCachingSupport
}

let catalogByKiroModel: Map<string, ModelCapabilities> | null = null
let catalogAttemptedAt = 0
let catalogTtl = CATALOG_TTL_MS
let catalogKey = ''
let catalogInFlight: Promise<void> | null = null

/**
 * Listeners notified whenever the in-memory catalog becomes populated (live
 * fetch or stored restore) so a host-bound adapter can re-render advertised
 * model windows. See `subscribeCatalogUpdated`.
 */
type CatalogListener = (entries: ReadonlyMap<string, ModelCapabilities>) => void
const catalogListeners: CatalogListener[] = []

/**
 * Subscribe to "catalog populated" events. The listener fires with the new
 * entries when {@link refreshModelCatalog} swaps the in-memory map (live
 * discovery, stored restore, or `resetMemoryOnly`/`resetModelCatalog`).
 * Returns an unsubscribe function for cleanup.
 */
export function subscribeCatalogUpdated(listener: CatalogListener): () => void {
  catalogListeners.push(listener)
  return () => {
    const i = catalogListeners.indexOf(listener)
    if (i >= 0) catalogListeners.splice(i, 1)
  }
}

/** Test-only: how many catalog-updated listeners are currently registered. */
export function catalogListenerCount(): number {
  return catalogListeners.length
}

function notifyCatalogUpdated(entries: ReadonlyMap<string, ModelCapabilities>): void {
  for (const listener of catalogListeners) {
    try {
      listener(entries)
    } catch {
      // A misbehaving listener must not break the catalog pipeline.
    }
  }
}

/**
 * Limits are per account and per region, so a catalog belongs to one of each.
 * Exported so a test standing in for a sibling project writes the shared row
 * under the key the code actually reads.
 */
export function accountKey(auth: KiroAuthDetails): string {
  return `${auth.region}:${auth.profileArn ?? ''}`
}

/**
 * Context window the service reports for a model, if it has been discovered.
 *
 * Returns undefined until {@link refreshModelCatalog} has succeeded, so callers
 * keep their own default rather than guessing at a limit.
 */
export function getCatalogContextLimit(model: string): number | undefined {
  return capabilitiesFor(model)?.maxInputTokens
}

/**
 * Everything the catalog knows about a model, or undefined before it is read.
 *
 * Callers keep their built-in answer when this returns nothing, so a cold or
 * unreachable catalog never removes a model's capabilities — it only corrects
 * them once the service has been asked.
 */
export function getCatalogCapabilities(model: string): ModelCapabilities | undefined {
  return capabilitiesFor(model)
}

/**
 * Whether a catalog has been read at all.
 *
 * {@link getCatalogCapabilities} answers undefined both for a model the
 * account is not served and for every model before the catalog arrives. A
 * caller that must tell "no" from "not asked yet" — such as deciding whether a
 * fallback model exists — needs this to read the silence correctly.
 */
export function isCatalogLoaded(): boolean {
  return catalogByKiroModel !== null
}

/**
 * Whether the model picker may be narrowed to what the account is served, and
 * make the answer as good as it can be without the network.
 *
 * Narrowing is only sound when one catalog speaks for every account: accounts in
 * different regions or profiles are served different models, so with a mix the
 * plugin cannot tell which list applies. When no catalog is in memory yet, the
 * one stored in the shared kiro.db is adopted, even a stale one, because what an
 * account is served changes over days while a request-time refresh still runs
 * for the limits. That is one local read, not a request, so many projects
 * starting together cost the control plane nothing extra.
 *
 * @param auths the auth details of every known account
 * @returns true only when a catalog for exactly this account set is in memory
 */
export function primeCatalogForListing(auths: readonly KiroAuthDetails[]): boolean {
  if (auths.length === 0 || new Set(auths.map(accountKey)).size !== 1) return false
  const key = accountKey(auths[0]!)
  if (!catalogByKiroModel) readStoredCatalog(key, true)
  return catalogByKiroModel !== null && catalogKey === key
}

function capabilitiesFor(model: string): ModelCapabilities | undefined {
  if (!catalogByKiroModel) return undefined
  const alias = model.endsWith('-thinking') ? model.slice(0, -'-thinking'.length) : model
  const kiroModel = MODEL_MAPPING[alias] ?? alias
  return catalogByKiroModel.get(kiroModel)
}

/**
 * Recover from a stale access token during discovery.
 *
 * The catalog runs alongside a request the caller is already making, so the
 * caller owns the refresh path. When discovery hits a 403 or `Invalid token`,
 * this asks for a new token and returns the auth to retry with — or undefined
 * when a refresh is neither available nor useful.
 */
export type CatalogAuthRecovery = () => Promise<KiroAuthDetails | undefined>

/**
 * A stale bearer token, and nothing else. The control plane words this three
 * ways — a 403, and a 400 carrying `Invalid token` or `Token expired` — and all
 * three are recoverable with a fresh token.
 */
function isCatalogAuthError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  if (!msg.includes('ListAvailableModels failed:')) return false
  if (msg.includes('ListAvailableModels failed: 403')) return true
  if (!msg.includes('ListAvailableModels failed: 400')) return false
  return msg.includes('Invalid token') || msg.includes('Token expired')
}

/**
 * A rejection that will read the same however often it is asked — a malformed
 * request, such as an account with no usable profile ARN. Retrying one on the
 * ordinary failure clock turns an account that cannot discover a catalog into
 * permanent traffic at the control plane.
 */
function isPermanentCatalogError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return (
    msg.includes('ListAvailableModels failed: 400') &&
    !msg.includes('Invalid token') &&
    !msg.includes('Token expired')
  )
}

async function fetchCatalog(auth: KiroAuthDetails): Promise<Map<string, ModelCapabilities>> {
  const region = resolveAccountRegion(auth, (why) => logger.warn(`Model catalog: ${why}`))
  const url = new URL(`https://management.${region}.kiro.dev/`)
  url.searchParams.set('origin', KIRO_CONSTANTS.ORIGIN_AI_EDITOR)
  if (auth.profileArn) url.searchParams.set('profileArn', auth.profileArn)

  const payload: Record<string, string> = { origin: KIRO_CONSTANTS.ORIGIN_AI_EDITOR }
  if (auth.profileArn) payload.profileArn = auth.profileArn

  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.access}`,
      'Content-Type': 'application/x-amz-json-1.0',
      'X-Amz-Target': 'AmazonCodeWhispererService.ListAvailableModels',
      ...kiroHeaders(auth.profileArn, auth.authMethod)
    },
    body: JSON.stringify(payload)
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`ListAvailableModels failed: ${res.status} ${detail.slice(0, 300)}`)
  }

  const data: any = await res.json()
  const models = Array.isArray(data?.models) ? data.models : []
  const discovered = new Map<string, ModelCapabilities>()

  for (const entry of models) {
    const id = entry?.modelId || entry?.modelName || entry?.id
    if (typeof id !== 'string') continue
    discovered.set(id, readCapabilities(entry))
  }

  if (discovered.size === 0) throw new Error('ListAvailableModels returned no models')
  return discovered
}

/**
 * Fetch each model's real context window from the account's own catalog.
 *
 * The catalog lives on the control plane (management.<region>.kiro.dev), not
 * the inference endpoint, and is an awsJson1_0 RPC rather than a REST call —
 * verified against what the Kiro CLI itself sends. Context windows
 * change a few times a year, so the answer is held for half an hour — but a
 * different account or region refetches immediately, since those limits are
 * theirs and not the previous account's. Failures leave the previous answer in
 * place.
 *
 * A discovery fired on a token that expired between account selection and this
 * call answers 403 (or a 400 `Invalid token`). The inference request that runs
 * beside it already recovers by forcing a refresh; {@link recoverAuth} lets the
 * catalog do the same once rather than log a failure the request never saw.
 */
export async function refreshModelCatalog(
  auth: KiroAuthDetails,
  recoverAuth?: CatalogAuthRecovery
): Promise<void> {
  const key = accountKey(auth)
  if (Date.now() - catalogAttemptedAt < catalogTtl && key === catalogKey) return
  if (catalogInFlight) return catalogInFlight

  const stored = readStoredCatalog(key)
  if (stored) return

  // The in-memory guards cannot see a sibling project; only the shared store can.
  // A lookup that found nothing still leaves a record, so projects starting cold
  // do not all fetch in the same second.
  if (attemptedRecentlyFor(key)) return

  // Claim the attempt before making it, so a sibling starting microseconds later
  // sees the claim rather than racing it. A project that dies mid-lookup costs
  // the backoff window, not a stampede.
  recordAttempt(key)

  catalogInFlight = (async () => {
    try {
      let discovered: Map<string, ModelCapabilities>
      try {
        discovered = await fetchCatalog(auth)
      } catch (e) {
        // Retry once on a stale-token error, but only if the caller can hand
        // back a fresher token — a second attempt with the same one repeats
        // the 403 and doubles the noise it was meant to remove.
        if (!recoverAuth || !isCatalogAuthError(e)) throw e
        const refreshed = await recoverAuth()
        if (!refreshed) throw e
        discovered = await fetchCatalog(refreshed)
        auth = refreshed
      }

      const changes = describeChanges(discovered)
      catalogByKiroModel = discovered
      catalogAttemptedAt = Date.now()
      catalogTtl = CATALOG_TTL_MS
      catalogKey = key
      notifyCatalogUpdated(catalogByKiroModel)
      persist(key, discovered, catalogAttemptedAt, CATALOG_TTL_MS)
      if (changes.length > 0) {
        logger.log('Model catalog: context windows discovered', { changes })
      }
      const caching = describePromptCaching(discovered)
      logger.log('Model catalog: prompt caching', {
        models: discovered.size,
        advertised: caching.length,
        caching
      })
    } catch (e) {
      catalogAttemptedAt = Date.now()
      catalogTtl = isPermanentCatalogError(e) ? CATALOG_UNRECOVERABLE_MS : CATALOG_RETRY_MS
      catalogKey = key
      // A refusal that cannot change on a retry is not repeated on the ordinary
      // failure clock, however long that clock is.
      recordAttempt(key, catalogTtl)
      // Only back off in the shared store if there is something to back off
      // with. kiro.db is shared by every project on the machine, so writing an
      // empty map over a good row — which is what a cold start whose first
      // fetch fails used to do — left all of them with no catalog for five
      // minutes. With no catalog, a model that rejects additionalModel-
      // RequestFields is sent it again and answers 400.
      if (catalogByKiroModel && catalogByKiroModel.size > 0) {
        persist(key, catalogByKiroModel, catalogAttemptedAt, CATALOG_RETRY_MS)
      }
      // The key decides whether a project finds what another already fetched,
      // so a failure has to say which key it was asking under: a 403 from an
      // account whose profileArn is not yet known looks identical otherwise.
      logger.warn('Model catalog: discovery failed, keeping the built-in limits', {
        error: describeError(e),
        key,
        region: auth.region,
        hasProfileArn: !!auth.profileArn,
        stored: (() => {
          try {
            const row = kiroDb.getModelCatalog(key)
            if (!row) return 'none'
            const age = Math.round((Date.now() - row.attemptedAt) / 1000)
            return `${Object.keys(row.models).length - 1} models, ${age}s old, ttl ${Math.round(row.ttlMs / 1000)}s`
          } catch {
            return 'unreadable'
          }
        })()
      })
    } finally {
      catalogInFlight = null
    }
  })()

  return catalogInFlight
}

/**
 * Adopt a catalog another project already fetched, when it is still fresh.
 *
 * With `allowStale` a lapsed catalog is adopted too. It is already past its TTL,
 * so the next refresh still goes to the service; it only answers the questions
 * that change slowly, and announces nothing to the listeners.
 *
 * Returns true when the caller can skip the network entirely.
 */
function readStoredCatalog(key: string, allowStale = false): boolean {
  let row
  try {
    row = kiroDb.getModelCatalog(key)
  } catch {
    return false
  }
  if (!row) return false
  const fresh = Date.now() - row.attemptedAt < row.ttlMs
  if (!fresh && !allowStale) return false

  // Rows written before the catalog held more than a context window stored a
  // bare number; read them as the one field they carried.
  if (row.models[VERSION_KEY] !== CATALOG_VERSION) return false

  const entries: Array<[string, ModelCapabilities]> = Object.entries(row.models)
    .filter(([model]) => model !== VERSION_KEY)
    .map(([model, value]) => [model, (value ?? {}) as ModelCapabilities])

  // A row carrying no models answers nothing, so it must not count as an
  // answer: saying otherwise short-circuits the fetch that would have got one.
  if (entries.length === 0) return false

  catalogByKiroModel = new Map(entries)
  catalogAttemptedAt = row.attemptedAt
  catalogTtl = row.ttlMs
  catalogKey = key
  if (!fresh) return false
  notifyCatalogUpdated(catalogByKiroModel)
  return true
}

/**
 * Has anyone looked this key up recently and come away with nothing?
 *
 * Only a bare attempt marker counts. A row carrying models — even ones this
 * version cannot read, such as a catalog written before a field existed — is a
 * row that needs fetching, and letting its timestamp stand in for an answer
 * would leave an account on the built-in limits for the whole TTL.
 */
function attemptedRecentlyFor(key: string): boolean {
  try {
    const row = kiroDb.getModelCatalog(key)
    if (!row) return false
    if (Date.now() - row.attemptedAt >= row.ttlMs) return false
    return !row.models[VERSION_KEY] && Object.keys(row.models).length === 0
  } catch {
    return false
  }
}

/**
 * Put this project's attempt on the shared record without disturbing any
 * catalog another project already stored.
 */
function recordAttempt(key: string, ttlMs = CATALOG_RETRY_MS): void {
  try {
    kiroDb.recordCatalogAttempt(key, Date.now(), ttlMs)
  } catch (e) {
    logger.debug(`Model catalog: could not record attempt (${e instanceof Error ? e.message : e})`)
  }
}

function persist(
  key: string,
  models: Map<string, ModelCapabilities>,
  attemptedAt: number,
  ttlMs: number
): void {
  try {
    const stored: Record<string, unknown> = Object.fromEntries(models)
    stored[VERSION_KEY] = CATALOG_VERSION
    kiroDb.setModelCatalog(key, stored, attemptedAt, ttlMs)
  } catch (e) {
    logger.debug(`Model catalog: could not persist (${e instanceof Error ? e.message : e})`)
  }
}

/**
 * Read one catalog entry.
 *
 * The effort levels live in the JSON Schema the service advertises for
 * additionalModelRequestFields, which is also where it says whether a model
 * takes a thinking block at all — a model without that schema has no dial,
 * whatever a built-in list claims.
 */
function readCapabilities(entry: any): ModelCapabilities {
  const caps: ModelCapabilities = {}

  const maxIn = entry?.tokenLimits?.maxInputTokens
  const maxOut = entry?.tokenLimits?.maxOutputTokens
  if (typeof maxIn === 'number' && maxIn > 0) caps.maxInputTokens = maxIn
  if (typeof maxOut === 'number' && maxOut > 0) caps.maxOutputTokens = maxOut
  if (typeof entry?.rateMultiplier === 'number') caps.rateMultiplier = entry.rateMultiplier

  if (Array.isArray(entry?.supportedInputTypes)) {
    caps.inputTypes = entry.supportedInputTypes
      .filter((t: unknown) => typeof t === 'string')
      .map((t: string) => t.toLowerCase())
  }

  // Set either way, never left undefined: a model that advertises no schema
  // rejects the whole block, and a model missing from the catalog has to keep
  // receiving one, so the two cases must be distinguishable.
  caps.supportsRequestFields = !!entry?.additionalModelRequestFieldsSchema

  const schema = entry?.additionalModelRequestFieldsSchema?.properties
  const outputConfigEfforts = schema?.output_config?.properties?.effort?.enum
  const reasoningEfforts = schema?.reasoning?.properties?.effort?.enum
  const efforts = outputConfigEfforts ?? reasoningEfforts
  if (Array.isArray(efforts)) {
    caps.efforts = efforts.filter((e: unknown) => typeof e === 'string')
    caps.effortChannel = outputConfigEfforts ? 'output_config' : 'reasoning'
  }

  caps.acceptsMaxTokens = !!schema?.max_tokens
  const maxTokens = schema?.max_tokens?.maximum
  if (typeof maxTokens === 'number' && maxTokens > 0) caps.maxTokensCeiling = maxTokens

  const caching = readPromptCaching(entry?.promptCaching)
  if (caching) caps.promptCaching = caching

  // 'between_tools' is in the enum for sonnet-5.5, but the live endpoint
  // 400s on it regardless — only 'disabled' is confirmed to work.
  const thinkingTypes: unknown = schema?.thinking?.properties?.type?.enum
  if (Array.isArray(thinkingTypes) && thinkingTypes.includes('disabled')) {
    caps.thinkingOffChannel = 'disabled'
  } else if (Array.isArray(reasoningEfforts) && reasoningEfforts.includes('none')) {
    caps.thinkingOffChannel = 'none'
  }

  return caps
}

/**
 * Read the service's prompt-caching block, or nothing when it sent none.
 *
 * A block that arrives without the flag still counts as an answer: the
 * budgets are only ever sent for a model that can cache, so their presence
 * is the service saying yes.
 */
function readPromptCaching(block: any): PromptCachingSupport | undefined {
  if (!block || typeof block !== 'object') return undefined

  const minimum = block.minimumTokensPerCacheCheckpoint
  const maximum = block.maximumCacheCheckpointsPerRequest
  const hasBudget = typeof minimum === 'number' || typeof maximum === 'number'
  if (typeof block.supportsPromptCaching !== 'boolean' && !hasBudget) return undefined

  const caching: PromptCachingSupport = {
    supported:
      block.supportsPromptCaching === true || (hasBudget && block.supportsPromptCaching !== false)
  }
  if (typeof minimum === 'number' && minimum > 0) caching.minimumTokensPerCheckpoint = minimum
  if (typeof maximum === 'number' && maximum > 0) caching.maximumCheckpointsPerRequest = maximum
  return caching
}

/**
 * One line per model that says anything about prompt caching.
 *
 * Logged on every network refresh rather than only on a change, because the
 * question it answers — does this account get caching at all — is asked once
 * and read out of the log afterwards.
 */
export function describePromptCaching(discovered: Map<string, ModelCapabilities>): string[] {
  const lines: string[] = []
  for (const [model, caps] of discovered) {
    const caching = caps.promptCaching
    if (!caching) continue
    lines.push(
      `${model}=${caching.supported ? 'yes' : 'no'}` +
        `/${caching.minimumTokensPerCheckpoint ?? '?'}min` +
        `/${caching.maximumCheckpointsPerRequest ?? '?'}max`
    )
  }
  return lines
}

function describeChanges(discovered: Map<string, ModelCapabilities>): string[] {
  const previous = catalogByKiroModel
  const changes: string[] = []
  for (const [model, caps] of discovered) {
    const before = previous?.get(model)
    if (JSON.stringify(before) !== JSON.stringify(caps)) {
      changes.push(`${model}=${caps.maxInputTokens ?? '?'}/${(caps.efforts ?? []).length}eff`)
    }
  }
  return changes
}

/** Test-only: drop only the in-process copy, as a fresh project would see it. */
export function resetMemoryOnly(): void {
  catalogByKiroModel = null
  catalogAttemptedAt = 0
  catalogTtl = CATALOG_TTL_MS
  catalogKey = ''
  catalogInFlight = null
}

/** Test-only: drop the cached catalog so the next refresh refetches. */
export function resetModelCatalog(): void {
  try {
    kiroDb.deleteModelCatalog()
  } catch {
    // The store is optional; an unavailable database just means no sharing.
  }
  catalogByKiroModel = null
  catalogAttemptedAt = 0
  catalogTtl = CATALOG_TTL_MS
  catalogKey = ''
  catalogInFlight = null
}
