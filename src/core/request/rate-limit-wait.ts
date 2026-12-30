export const DEFAULT_RATE_LIMIT_MAX_WAIT_MS = 60_000

/** One plugin-level 429 wait shared by every attempt/account in a request. */
export class RateLimitWaitBudget {
  waitedMs = 0
  private spent = false

  constructor(readonly maxMs = DEFAULT_RATE_LIMIT_MAX_WAIT_MS) {}

  reserve(ms: number): boolean {
    if (this.spent || this.maxMs <= 0 || ms < 0 || !Number.isFinite(ms) || ms > this.maxMs)
      return false
    this.spent = true
    this.waitedMs = ms
    return true
  }

  error(ms: number): string {
    return (
      `Rate limited: the server asked for ${Math.ceil(ms / 1000)}s; ` +
      `request wait budget is ${Math.ceil(this.maxMs / 1000)}s (one wait). ` +
      'Add a second Kiro account or retry shortly.'
    )
  }
}

export class RateLimitWaitError extends Error {}

/** Retry-After is either delay-seconds or a valid HTTP date. Missing/invalid values use 60s. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (value === null) return 60_000
  const text = value.trim()
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000
    return Number.isFinite(ms) ? ms : 60_000
  }
  if (/^[A-Za-z]{3},/.test(text)) {
    const timestamp = Date.parse(text)
    if (Number.isFinite(timestamp)) return Math.max(0, timestamp - now)
  }
  return 60_000
}
