import z from 'zod'
import { EffortSchema, RegionSchema } from './config/schema'
import type { AdditionalModelRequestFields } from './model-request-fields.js'

export type KiroAuthMethod = 'idc' | 'desktop' | 'apikey'
export type KiroRegion = z.infer<typeof RegionSchema>
export type Effort = z.infer<typeof EffortSchema>

export interface KiroAuthDetails {
  refresh: string
  access: string
  expires: number
  authMethod: KiroAuthMethod
  region: KiroRegion
  oidcRegion?: KiroRegion
  clientId?: string
  clientSecret?: string
  email?: string
  profileArn?: string
}

export interface RefreshParts {
  refreshToken: string
  clientId?: string
  clientSecret?: string
  profileArn?: string
  authMethod?: KiroAuthMethod
}

export interface ManagedAccount {
  id: string
  email: string
  authMethod: KiroAuthMethod
  region: KiroRegion
  oidcRegion?: KiroRegion
  clientId?: string
  clientSecret?: string
  profileArn?: string
  startUrl?: string
  refreshToken: string
  accessToken: string
  expiresAt: number
  rateLimitResetTime: number
  isHealthy: boolean
  unhealthyReason?: string
  recoveryTime?: number
  failCount: number
  usedCount?: number
  limitCount?: number
  lastSync?: number
  /**
   * Whether this account bills overage (paid usage past the included quota),
   * read from getUsageLimits' overageStatus. An overage account never 429s on a
   * full quota — it keeps serving and charges — so selection keeps it last: the
   * pool drains every free account's included quota before spending money here.
   * Undefined until a usage sync has read the account's overage configuration.
   */
  overageEnabled?: boolean
  /**
   * Overage price per credit (e.g. 0.04, dollars per credit) from the latest
   * getUsageLimits read, kept so the usage suffix can price spent credits in
   * dollars. Undefined until a usage sync has returned it (or, on a fresh
   * start, until hydrated from account_quota_info).
   */
  overageRate?: number
  /** Credit counter from the most recent stored or live usage reading, not the local request counter. */
  overageEstimateCredits?: number
  /** When usage was last read from the service. In-memory only. */
  usageUpdatedAt?: number
  lastUsed?: number
}

export interface CodeWhispererMessage {
  userInputMessage?: {
    content: string
    modelId: string
    origin: string
    images?: Array<{ format: string; source: { bytes: Uint8Array } }>
    documents?: Array<{ name: string; format: string; source: { bytes: Uint8Array } }>
    userInputMessageContext?: {
      toolResults?: Array<{
        toolUseId: string
        content: Array<{ text?: string }>
        status?: string
      }>
      tools?: Array<{
        toolSpecification: {
          name: string
          description: string
          inputSchema: { json: Record<string, unknown> }
        }
      }>
    }
  }
  assistantResponseMessage?: {
    content: string
    toolUses?: Array<{
      input: any
      name: string
      toolUseId: string
    }>
  }
}

export interface CodeWhispererRequest {
  conversationState: {
    agentContinuationId?: string
    agentTaskType?: string
    chatTriggerType: string
    conversationId: string
    history?: CodeWhispererMessage[]
    currentMessage: CodeWhispererMessage
  }
  profileArn?: string
}

export interface ToolCall {
  toolUseId: string
  name: string
  input: string | Record<string, unknown>
}

export interface ParsedResponse {
  content: string
  toolCalls: ToolCall[]
  stopReason?: string
  inputTokens?: number
  outputTokens?: number
}

export type ToolNameMap = Readonly<Record<string, string>>

export interface PreparedRequest {
  url: string
  init: RequestInit
  streaming: boolean
  effectiveModel: string
  conversationId: string
  toolNameMap?: ToolNameMap
}

export interface SdkPreparedRequest {
  conversationState: CodeWhispererRequest['conversationState']
  profileArn?: string
  streaming: boolean
  effectiveModel: string
  conversationId: string
  conversationKey: { workspace: string; fingerprint: string }
  region: string
  toolNameMap?: ToolNameMap
  /** Resolved effort level for thinking models */
  effort?: Effort
  /** The additionalModelRequestFields block this request carries, if any. */
  modelRequestFields?: AdditionalModelRequestFields
  /**
   * Set when the request is over Kiro's size limit and the host should compact
   * rather than have the plugin cut the history: the estimated wire size in
   * bytes and the cap it exceeds.
   */
  overflow?: { bytes: number; cap: number }
  // Resolved endpoint base URL (q.amazonaws.com or runtime.kiro.dev).
  // Set by transformToSdkRequest so callers and logs can show the real target.
  endpoint: string
}

export type AccountSelectionStrategy = 'sticky' | 'round-robin' | 'lowest-usage'
