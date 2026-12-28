import { RegionSchema, ServiceRegionSchema } from './plugin/config/schema'
import type { KiroAuthDetails, KiroRegion } from './plugin/types'

const VALID_REGIONS: readonly KiroRegion[] = RegionSchema.options

export function isValidRegion(region: string): region is KiroRegion {
  return VALID_REGIONS.includes(region as KiroRegion)
}

export function normalizeRegion(region: string | undefined): KiroRegion {
  if (!region || !isValidRegion(region)) {
    return 'us-east-1'
  }
  return region
}

/**
 * The one region every call for an account must be sent to.
 *
 * The profile ARN wins, because that is where the account's data actually
 * lives; `region` is only what the sign-in happened to record. Four call sites
 * used to decide this for themselves — inference and signing read the ARN,
 * while the model catalog and the usage lookup read `region` — so an account
 * whose two disagreed had its traffic split across regions with nothing
 * reporting it. That matters beyond tidiness: these are different
 * jurisdictions, and an EU account quietly asking a US host is not a detail.
 *
 * The last resort stays `us-east-1` so a free Builder ID account with neither
 * an ARN nor a usable region still works, but it is reported — silence is what
 * made the split invisible in the first place.
 */
export function resolveAccountRegion(
  auth: Pick<KiroAuthDetails, 'region' | 'profileArn'>,
  onFallback?: (reason: string) => void
): KiroRegion {
  const fromArn = extractRegionFromArn(auth.profileArn)
  if (fromArn) return fromArn
  if (auth.region && isValidRegion(auth.region)) return auth.region
  onFallback?.(
    `no region from profileArn (${auth.profileArn ?? 'none'}) or region (${auth.region ?? 'none'}); using ${KIRO_CONSTANTS.DEFAULT_REGION}`
  )
  return KIRO_CONSTANTS.DEFAULT_REGION
}

export function buildUrl(template: string, region: KiroRegion): string {
  const url = template.replace('{{region}}', region)

  try {
    new URL(url)
    return url
  } catch {
    throw new Error(`Invalid URL generated: ${url}`)
  }
}

export function extractRegionFromArn(arn: string | undefined): KiroRegion | undefined {
  if (!arn) return undefined
  const parts = arn.split(':')
  if (parts.length < 6) return undefined
  if (parts[0] !== 'arn') return undefined
  const region = parts[3]
  if (typeof region !== 'string' || !region) return undefined
  return isValidRegion(region) ? (region as KiroRegion) : undefined
}

export const KIRO_CONSTANTS = {
  // Not regionalised: only prod.us-east-1 exists, which is why the Kiro CLI
  // hardcodes it. Templating the account's region here pointed every desktop
  // account outside us-east-1 at a host with no DNS record at all, so its
  // token could never be refreshed.
  REFRESH_URL: 'https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken',
  REFRESH_IDC_URL: 'https://oidc.{{region}}.amazonaws.com/token',
  // Standard endpoint — works for all accounts (Builder ID + Pro)
  BASE_URL: 'https://q.{{region}}.amazonaws.com/generateAssistantResponse',
  // Pro/runtime endpoint — Pro accounts with a profileArn use this; it serves
  // additional models (glm-5, minimax, etc.) not available on the standard endpoint.
  // Free Builder ID accounts (no profileArn) must NOT use this — it returns 400.
  RUNTIME_URL: 'https://runtime.{{region}}.kiro.dev/generateAssistantResponse',
  USAGE_LIMITS_URL: 'https://q.{{region}}.amazonaws.com/getUsageLimits',
  DEFAULT_REGION: 'us-east-1' as KiroRegion,
  AXIOS_TIMEOUT: 120000,
  USER_AGENT: 'KiroIDE',
  SDK_VERSION: '3.738.0',
  SDK_VERSION_USAGE: '3.0.0',
  CHAT_TRIGGER_TYPE_MANUAL: 'MANUAL',
  ORIGIN_AI_EDITOR: 'AI_EDITOR'
}

export const MODEL_MAPPING: Record<string, string> = {
  // Claude Haiku
  'claude-haiku-4-5': 'claude-haiku-4.5',
  'claude-haiku-4-5-thinking': 'claude-haiku-4.5',
  'claude-haiku-5-5': 'claude-haiku-5.5',
  'claude-haiku-5-5-thinking': 'claude-haiku-5.5',
  // Claude Sonnet
  'claude-sonnet-4': 'claude-sonnet-4',
  'claude-sonnet-4-5': 'claude-sonnet-4.5',
  'claude-sonnet-4-5-thinking': 'claude-sonnet-4.5',
  'claude-sonnet-4-6': 'claude-sonnet-4.6',
  'claude-sonnet-4-6-thinking': 'claude-sonnet-4.6',
  'claude-sonnet-5': 'claude-sonnet-5',
  'claude-sonnet-5-thinking': 'claude-sonnet-5',
  'claude-sonnet-5-5': 'claude-sonnet-5.5',
  'claude-sonnet-5-5-thinking': 'claude-sonnet-5.5',
  'claude-sonnet-5-6': 'claude-sonnet-5.6',
  // Claude Opus
  'claude-opus-4-5': 'claude-opus-4.5',
  'claude-opus-4-5-thinking': 'claude-opus-4.5',
  'claude-opus-4-6': 'claude-opus-4.6',
  'claude-opus-4-6-thinking': 'claude-opus-4.6',
  'claude-opus-4-7': 'claude-opus-4.7',
  'claude-opus-4-7-thinking': 'claude-opus-4.7',
  'claude-opus-4-8': 'claude-opus-4.8',
  'claude-opus-4-8-thinking': 'claude-opus-4.8',
  'claude-opus-5': 'claude-opus-5',
  'claude-opus-5-thinking': 'claude-opus-5',
  'claude-opus-5-5': 'claude-opus-5.5',
  'claude-opus-5-5-thinking': 'claude-opus-5.5',
  'claude-fable-5-1': 'claude-fable-5.1',
  'claude-fable-5-2': 'claude-fable-5.2',

  // Retired `-1m` slugs, kept resolvable for saved configs. Kiro serves one model
  // per family; the 1M window belongs to the base model. Sonnet 4.5 never gained
  // one, so its two resolve to a 200K model.
  'claude-sonnet-4-5-1m': 'claude-sonnet-4.5',
  'claude-sonnet-4-5-1m-thinking': 'claude-sonnet-4.5',
  'claude-sonnet-4-6-1m': 'claude-sonnet-4.6',
  'claude-sonnet-4-6-1m-thinking': 'claude-sonnet-4.6',
  'claude-sonnet-5-1m': 'claude-sonnet-5',
  'claude-sonnet-5-1m-thinking': 'claude-sonnet-5',
  'claude-sonnet-5-5-1m': 'claude-sonnet-5.5',
  'claude-sonnet-5-5-1m-thinking': 'claude-sonnet-5.5',
  'claude-opus-4-6-1m': 'claude-opus-4.6',
  'claude-opus-4-6-1m-thinking': 'claude-opus-4.6',
  // OpenAI GPT (effort under reasoning.effort, no -thinking twin)
  'gpt-5.6-sol': 'gpt-5.6-sol',
  'gpt-5.6-terra': 'gpt-5.6-terra',
  'gpt-5.6-luna': 'gpt-5.6-luna',
  'gpt-6-luna': 'gpt-6-luna',
  'gpt-6.2-astra': 'gpt-6.2-astra',
  // Auto
  auto: 'auto',
  // Open weight models
  'deepseek-3.2': 'deepseek-3.2',
  'glm-5': 'glm-5',
  'minimax-m2.5': 'minimax-m2.5',
  'minimax-m2.1': 'minimax-m2.1',
  'qwen3-coder-next': 'qwen3-coder-next',
  'kimi-k3': 'kimi-k3',
  'amazon-ergo': 'amazon-ergo',
  'grok-4.7': 'grok-4.7',
  // Ids Kiro has since renamed away. Kept resolvable so an old saved config
  // fails with a clear reason rather than "Unsupported model"; never advertised,
  // because the inference endpoint answers every one of them with "Invalid model
  // ID". DeepSeek 3.2 and GLM-5 are documented on kiro.dev but absent from the
  // catalog this account is served, and answering "Invalid model ID" to a user
  // who picked a listed model is worse than not offering it.
  'claude-3-7-sonnet': 'CLAUDE_3_7_SONNET_20250219_V1_0',
  'nova-swe': 'AGI_NOVA_SWE_V1_5',
  'gpt-oss-120b': 'OPENAI_GPT_OSS_120B_1_0',
  'minimax-m2': 'MINIMAX_MINIMAX_M2',
  'kimi-k2-thinking': 'MOONSHOT_KIMI_K2_THINKING'
}

export const SUPPORTED_MODELS = Object.keys(MODEL_MAPPING)

export const KIRO_AUTH_SERVICE = {
  SSO_OIDC_ENDPOINT: 'https://oidc.{{region}}.amazonaws.com',
  BUILDER_ID_START_URL: 'https://view.awsapps.com/start',
  USER_INFO_URL: 'https://view.awsapps.com/api/user/info',
  // Narrowing these to the three the official Q CLI uses was tried and
  // reverted: a "bearer token invalid" 403 is a missing Q Developer profile
  // assignment, not a scope problem.
  SCOPES: [
    'codewhisperer:completions',
    'codewhisperer:analysis',
    'codewhisperer:conversations',
    'codewhisperer:transformations',
    'codewhisperer:taskassist'
  ]
}

/**
 * Regions that host the Kiro/Q endpoints.
 *
 * Derived from the schema so the list a user is allowed to configure and the
 * list sign-in probes can never drift apart.
 */
export const KIRO_SERVICE_REGIONS: readonly KiroRegion[] = ServiceRegionSchema.options
