import { z } from 'zod'
import { DEFAULT_MODEL_FALLBACKS } from '../model-fallback.js'

export const AccountSelectionStrategySchema = z.enum(['sticky', 'round-robin', 'lowest-usage'])
export type AccountSelectionStrategy = z.infer<typeof AccountSelectionStrategySchema>

/**
 * Kiro effort levels control thinking/reasoning depth.
 * - low: minimal reasoning
 * - medium: balanced (default when thinking enabled)
 * - high: deeper reasoning
 * - xhigh: extended reasoning (xhigh-capable models only, see effort.ts)
 * - max: maximum reasoning depth (up to 128k thinking tokens on opus-4.8/opus-5)
 */
export const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
export type Effort = z.infer<typeof EffortSchema>

export const RegionSchema = z.enum([
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'af-south-1',
  'ap-east-1',
  'ap-south-2',
  'ap-southeast-3',
  'ap-southeast-5',
  'ap-southeast-4',
  'ap-south-1',
  'ap-southeast-6',
  'ap-northeast-3',
  'ap-northeast-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-east-2',
  'ap-southeast-7',
  'ap-northeast-1',
  'ca-central-1',
  'ca-west-1',
  'eu-central-1',
  'eu-west-1',
  'eu-west-2',
  'eu-south-1',
  'eu-west-3',
  'eu-south-2',
  'eu-north-1',
  'eu-central-2',
  'il-central-1',
  'mx-central-1',
  'me-south-1',
  'me-central-1',
  'sa-east-1'
])
export type Region = z.infer<typeof RegionSchema>

/**
 * The regions that actually host Kiro, as opposed to the AWS regions above.
 *
 * Only these two answer in the commercial partition: `management`, `runtime`
 * and `q` have no DNS record anywhere else, so a config naming another region
 * failed with a name-resolution error that said nothing about the real cause.
 * Identity Center is a different service and runs where the organisation put
 * it, which is why `idc_region` keeps the full list.
 */
export const ServiceRegionSchema = z.enum(['us-east-1', 'eu-central-1'])
export type ServiceRegion = z.infer<typeof ServiceRegionSchema>

export const KiroConfigSchema = z.object({
  $schema: z.string().optional(),

  idc_start_url: z.string().url().optional(),
  idc_region: RegionSchema.optional(),
  idc_profile_arn: z.string().optional(),

  // A long-lived Kiro API key (ksk_…); KIRO_API_KEY overrides it. Region comes
  // from the key's profile ARN, not from here.
  api_key: z.string().optional(),

  account_selection_strategy: AccountSelectionStrategySchema.default('lowest-usage'),

  // `.catch` rather than a plain reject: a validation failure discards the
  // whole file, so rejecting one stale region would silently reset every other
  // setting in it. The loader reports the substitution instead.
  default_region: ServiceRegionSchema.catch('us-east-1').default('us-east-1'),

  rate_limit_retry_delay_ms: z.number().min(1000).max(60000).default(5000),

  rate_limit_max_wait_ms: z.number().int().min(0).max(600000).default(60000),

  rate_limit_max_retries: z.number().min(0).max(10).default(3),

  max_request_iterations: z.number().min(5).max(1000).default(20),

  request_timeout_ms: z.number().min(30000).max(600000).default(300000),

  // How long Kiro may stay silent between two events of a response stream that
  // is already open. The SDK's request timeout only covers the wait for the
  // headers and is cleared once they arrive, so nothing bounded the gaps after
  // that: a stream that stopped mid-answer hung until the socket died. A stall
  // before the first chunk is replayed; after it the stream ends with an error.
  // 0 disables the watchdog.
  stream_idle_timeout_ms: z.number().min(0).max(600000).default(120000),

  // Where a turn goes when Kiro reports it cannot serve the model asked for.
  // Each key is a model id and each value the models to try after it, in
  // order; the move is announced and the answer is labelled with the model
  // that actually served it. Throttling and plain server errors are not
  // covered — those are not the model's fault. `{}` turns this off.
  model_fallbacks: z.record(z.string(), z.array(z.string())).default(DEFAULT_MODEL_FALLBACKS),

  token_expiry_buffer_ms: z.number().min(30000).max(300000).default(300000),

  usage_sync_max_retries: z.number().min(0).max(5).default(3),

  usage_tracking_enabled: z.boolean().default(true),
  auto_sync_kiro_cli: z.boolean().default(true),
  enable_log_api_request: z.boolean().default(false),

  // Expose Kiro's server-side web search as a `kiro_web_search` tool. Kiro runs
  // the search on its own infrastructure (billed as Kiro credits) and returns
  // structured results. Requires a Pro account (profileArn); on free Builder ID
  // accounts the tool is not registered. Disable to avoid overlap with other
  // search tools/MCP servers.
  web_search_enabled: z.boolean().default(true),

  // OpenCode strips image parts from conversation state across agentic turns.
  // When true, the plugin caches converted images per conversation and re-attaches
  // them to currentMessage on later turns so the model keeps "seeing" them.
  // Kiro bills per session (request), not per token, so re-sending the same
  // images each turn has no billing impact. Only disable if you hit the
  // per-request 3.75MB image-payload cap on conversations with many heavy images.
  image_carry_forward: z.boolean().default(true),

  // Maximum conversation-state payload size (bytes) before the plugin trims the
  // oldest history entries. Kiro's runtime endpoint rejects oversized payloads
  // with CONTENT_LENGTH_EXCEEDS_THRESHOLD. The hard limit is structure-dependent
  // (verified against the live API): a single message is accepted up to ~7.6MB,
  // but conversations with many history entries are rejected as low as ~5.9MB.
  // The 5MB default stays below the lowest observed failure while allowing far
  // more context than a conservative cap; the 5.5MB ceiling keeps a configured
  // value under the same bound. Raising it risks 400s on long many-turn
  // sessions; lowering it trims context sooner.
  max_payload_bytes: z.number().min(100_000).max(5_500_000).default(5_000_000),

  /** Write the debug-level diagnostics ([REQ], [TRIM], [IMG]) to kiro-plugin.log. */
  trace: z.boolean().default(false),

  /** Append the account's quota percentage to each model name in the picker. */
  show_usage_in_model_name: z.boolean().default(true),

  /** Opt in to the spent-credit overage price estimate (not the actual bill). */
  show_overage_estimate_in_model_name: z.boolean().default(false),

  /**
   * Hide the models Kiro releases per account or region (Fable, Kimi K3, Sonnet 5.6, and on an
   * EU profile Ergo, Grok 4.7 and GPT 6) while the account's catalog does not list them.
   * Never applied before a catalog has been read, and never to models served to everyone.
   */
  hide_unavailable_models: z.boolean().default(true)
})

export type KiroConfig = z.infer<typeof KiroConfigSchema>

/**
 * Settings this plugin used to have.
 *
 * They are removed from a user's file rather than left behind pretending to
 * do something. Only names we retired ourselves: a key we simply do not
 * recognise is reported, never deleted, because it may be a typo worth seeing
 * or a setting from a version newer than this one.
 */
export const RETIRED_SETTINGS = [
  'auth_server_port_start',
  'auth_server_port_range',
  'auto_effort_mapping',
  'effort',
  'prompt_caching'
] as const

export const DEFAULT_CONFIG: KiroConfig = {
  account_selection_strategy: 'lowest-usage',
  default_region: 'us-east-1',
  rate_limit_retry_delay_ms: 5000,
  rate_limit_max_retries: 3,
  rate_limit_max_wait_ms: 60000,
  max_request_iterations: 20,
  request_timeout_ms: 300000,
  stream_idle_timeout_ms: 120000,
  model_fallbacks: DEFAULT_MODEL_FALLBACKS,
  token_expiry_buffer_ms: 300000,
  usage_sync_max_retries: 3,
  usage_tracking_enabled: true,
  auto_sync_kiro_cli: true,
  enable_log_api_request: false,
  web_search_enabled: true,
  image_carry_forward: true,
  max_payload_bytes: 5_000_000,
  trace: false,
  show_usage_in_model_name: true,
  show_overage_estimate_in_model_name: false,
  hide_unavailable_models: true
}
