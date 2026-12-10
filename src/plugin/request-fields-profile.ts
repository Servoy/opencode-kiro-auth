import type { Effort } from './config/schema.js'
import { EFFORT_LEVELS, supportsEffort, supportsXHighEffort } from './effort.js'
import { getCatalogCapabilities, type ModelCapabilities } from './models.js'

export type EffortChannel = 'output_config' | 'reasoning'
export type OffChannel = 'disabled' | 'none'

/** Effort a thinking request falls back to when it names none. */
const DEFAULT_THINKING_EFFORT: Effort = 'medium'

/**
 * GPT models whose catalog effort enum has no `none`, so the built-in profile has no
 * confirmed way to switch their reasoning off. Sending `none` anyway would be a 400.
 */
const GPT_WITHOUT_OFF_CHANNEL = new Set(['gpt-6.2-astra'])

/** What a model's request fields accept, from its catalog schema or the built-in lists. */
export class RequestFieldsProfile {
  private constructor(
    readonly channel: EffortChannel,
    readonly efforts: readonly Effort[],
    readonly offChannel: OffChannel | undefined,
    readonly acceptsBlock: boolean,
    /** Infinity means the model takes max_tokens with no ceiling of its own. */
    readonly maxTokensCeiling: number | undefined,
    private readonly clampXHighUp: boolean
  ) {}

  static forModel(kiroModel: string): RequestFieldsProfile {
    const caps = getCatalogCapabilities(kiroModel)
    return caps
      ? RequestFieldsProfile.fromCatalog(caps)
      : RequestFieldsProfile.fromBuiltIn(kiroModel)
  }

  static fromCatalog(caps: ModelCapabilities): RequestFieldsProfile {
    const advertised = caps.efforts ?? []
    const efforts = EFFORT_LEVELS.filter((level) => advertised.includes(level))
    const ceiling = caps.acceptsMaxTokens
      ? Math.min(
          caps.maxTokensCeiling ?? Number.POSITIVE_INFINITY,
          caps.maxOutputTokens ?? Number.POSITIVE_INFINITY
        )
      : undefined
    return new RequestFieldsProfile(
      caps.effortChannel ?? 'output_config',
      efforts,
      caps.thinkingOffChannel,
      caps.supportsRequestFields !== false,
      ceiling,
      false
    )
  }

  static fromBuiltIn(kiroModel: string): RequestFieldsProfile {
    const gpt = /^(gpt|openai)/i.test(kiroModel)
    const efforts = supportsEffort(kiroModel)
      ? EFFORT_LEVELS.filter((level) => level !== 'xhigh' || supportsXHighEffort(kiroModel))
      : []
    return new RequestFieldsProfile(
      gpt ? 'reasoning' : 'output_config',
      efforts,
      gpt && !GPT_WITHOUT_OFF_CHANNEL.has(kiroModel) ? 'none' : undefined,
      true,
      Number.POSITIVE_INFINITY,
      true
    )
  }

  hasDial(): boolean {
    return this.efforts.length > 0
  }

  /** The nearest level the model accepts, or undefined when it has no dial. */
  resolveEffort(requested: Effort): Effort | undefined {
    if (this.efforts.length === 0) return undefined
    if (this.efforts.includes(requested)) return requested
    // The built-in lists keep today's xhigh-to-max rule; the catalog fits downward.
    if (this.clampXHighUp && requested === 'xhigh' && this.efforts.includes('max')) return 'max'
    const wanted = EFFORT_LEVELS.indexOf(requested)
    const below = this.efforts.filter((level) => EFFORT_LEVELS.indexOf(level) < wanted)
    return below.length > 0 ? below[below.length - 1]! : this.efforts[0]!
  }
}

/** The effort a request should carry; undefined lets Kiro apply its own default. */
export function getEffectiveEffort(
  kiroModel: string,
  thinking: boolean,
  requested?: Effort
): Effort | undefined {
  const profile = RequestFieldsProfile.forModel(kiroModel)
  if (!profile.hasDial()) return undefined
  if (requested) return profile.resolveEffort(requested)
  return thinking ? profile.resolveEffort(DEFAULT_THINKING_EFFORT) : undefined
}
