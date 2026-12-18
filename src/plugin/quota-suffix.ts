import type { AccountManager } from './accounts.js'
import { summarizeUsage } from './usage.js'

/**
 * The `· NN%` usage suffix appended to model names, or '' when no account has
 * a known limit yet. When the account's overage rate is known the spent
 * credits are also priced, Kiro's documented overage price per credit
 * (e.g. `· 13% · $5.20`). Kept here (not inline in the v1 hook) so the v2
 * provider transform can reuse the exact same derivation instead of a
 * divergent copy.
 */
export function usageSuffix(accountManager: AccountManager): string {
  const account = accountManager.getAccounts().find((a) => (a.limitCount ?? 0) > 0)
  if (!account) return ''
  const { pct } = summarizeUsage(account.usedCount ?? 0, account.limitCount ?? 0)
  const usd = usedUsd(account)
  return usd === '' ? `· ${pct}%` : `· ${pct}% · ${usd}`
}

/**
 * Dollar value of the credits spent, at the account's overage rate (what the
 * same credits would cost bought as overage/add-on credits). '' when no rate
 * has been read or it cannot price anything.
 */
function usedUsd(account: { usedCount?: number; overageRate?: number }): string {
  const rate = account.overageRate
  if (typeof rate !== 'number' || rate <= 0) return ''
  return `$${((account.usedCount ?? 0) * rate).toFixed(2)}`
}

/**
 * Rewrite the live usage suffix into the registered model names in place.
 *
 * Returns the suffix now in effect so the caller can track it across calls and
 * skip a no-op host reload. `models` is the host's registered model map, keyed
 * however the host keys it; only entries with a string `name` are touched.
 * `previousSuffix` is what was last written, so the swap replaces it rather
 * than stacking a second suffix on the name.
 */
export function applyQuotaSuffix(
  models: Record<string, unknown> | null,
  accountManager: AccountManager,
  previousSuffix: string
): { changed: boolean; suffix: string } {
  if (!models) return { changed: false, suffix: previousSuffix }
  const suffix = usageSuffix(accountManager)
  if (!suffix || suffix === previousSuffix) return { changed: false, suffix: previousSuffix }

  for (const model of Object.values(models)) {
    const entry = model as { name?: string }
    if (typeof entry.name !== 'string') continue
    entry.name = previousSuffix
      ? entry.name.replace(previousSuffix, suffix)
      : `${entry.name} ${suffix}`
  }
  return { changed: true, suffix }
}
