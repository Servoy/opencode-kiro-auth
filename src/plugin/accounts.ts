import { createHash } from 'node:crypto'
import { decodeRefreshToken, encodeRefreshToken } from '../kiro/auth'
import { evaluateAccount, isPermanentlyUnusable } from './account-usability'
import { isPermanentError } from './health'
import * as logger from './logger'
import { kiroDb } from './storage/sqlite'
import { writeToKiroCli } from './sync/kiro-cli'
import type {
  AccountSelectionStrategy,
  KiroAuthDetails,
  ManagedAccount,
  RefreshParts
} from './types'

export function createDeterministicAccountId(
  email: string,
  method: string,
  clientId?: string,
  profileArn?: string
): string {
  // IDC clientId rotates on re-auth; profileArn + email is the stable identity.
  const key =
    method === 'idc'
      ? `${email}:${method}:${profileArn || ''}`
      : `${email}:${method}:${clientId || ''}:${profileArn || ''}`
  return createHash('sha256').update(key).digest('hex')
}

/**
 * Orders accounts for the `lowest-usage` strategy: the smallest share of its own
 * quota spent (`usedCount / limitCount`) first, so accounts of different sizes
 * drain evenly. An account without a known limit has no share; it sorts after
 * every account that has one, and among themselves by raw `usedCount`. Ties fall
 * back to `lastUsed`, least recently used first.
 *
 * @param a first account
 * @param b second account
 * @returns negative when `a` should be tried before `b`
 */
export function compareByUsageShare(a: ManagedAccount, b: ManagedAccount): number {
  const share = (x: ManagedAccount): number | undefined =>
    (x.limitCount ?? 0) > 0 ? (x.usedCount || 0) / (x.limitCount as number) : undefined
  const sa = share(a)
  const sb = share(b)
  if (sa !== undefined && sb === undefined) return -1
  if (sa === undefined && sb !== undefined) return 1
  const byUsage = sa !== undefined && sb !== undefined ? sa - sb : 0
  return byUsage || (a.usedCount || 0) - (b.usedCount || 0) || (a.lastUsed || 0) - (b.lastUsed || 0)
}

export class AccountManager {
  private accounts: ManagedAccount[]
  private cursor: number
  private strategy: AccountSelectionStrategy
  private lastToastTime = 0
  private lastUsageToastTime = 0
  constructor(accounts: ManagedAccount[], strategy: AccountSelectionStrategy = 'sticky') {
    this.accounts = accounts
    this.cursor = 0
    this.strategy = strategy
  }
  static async loadFromDisk(strategy?: AccountSelectionStrategy): Promise<AccountManager> {
    // Sweep stale rows (test placeholders, never-upgraded placeholders,
    // long-expired permanently-unhealthy accounts) before loading so the
    // account pool reflects only real, usable credentials.
    try {
      const removed = await kiroDb.cleanupTestAndStaleAccounts()
      if (removed > 0) {
        logger.log(`Accounts: swept ${removed} stale row(s) from DB`)
      }
    } catch (e) {
      logger.debug(
        `Accounts: cleanup sweep failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`
      )
    }
    const rows = kiroDb.getAccounts()
    // The overage rate is stored per account in account_quota_info, not in the
    // account row; read it once so a fresh process can price its usage suffix
    // before the first sync has run.
    // Quota metadata is optional; do not fail account loading if it is unavailable.
    let quotaInfo: ReturnType<typeof kiroDb.getQuotaInfo> = new Map()
    try {
      quotaInfo = kiroDb.getQuotaInfo()
    } catch {
      // A later usage sync can refill the estimate.
    }
    const accounts: ManagedAccount[] = rows.map((r: any) => ({
      id: r.id,
      email: r.email,
      authMethod: r.auth_method as any,
      region: r.region as any,
      oidcRegion: r.oidc_region || undefined,
      clientId: r.client_id,
      clientSecret: r.client_secret,
      profileArn: r.profile_arn,
      startUrl: r.start_url || undefined,
      refreshToken: r.refresh_token,
      accessToken: r.access_token,
      expiresAt: r.expires_at,
      rateLimitResetTime: r.rate_limit_reset,
      isHealthy: r.is_healthy === 1,
      unhealthyReason: r.unhealthy_reason,
      recoveryTime: r.recovery_time,
      failCount: r.fail_count || 0,
      lastUsed: r.last_used,
      usedCount: r.used_count,
      limitCount: r.limit_count,
      // Tri-state: NULL/undefined means no usage sync has read overage yet.
      overageEnabled: r.overage_enabled == null ? undefined : r.overage_enabled === 1,
      overageRate: quotaInfo.get(r.id)?.overageRate,
      overageEstimateCredits: r.used_count
    }))
    return new AccountManager(accounts, strategy || 'sticky')
  }
  getAccountCount(): number {
    return this.accounts.length
  }
  getAccounts(): ManagedAccount[] {
    return [...this.accounts]
  }
  shouldShowToast(debounce = 10000): boolean {
    if (Date.now() - this.lastToastTime < debounce) return false
    this.lastToastTime = Date.now()
    return true
  }
  shouldShowUsageToast(debounce = 10000): boolean {
    if (Date.now() - this.lastUsageToastTime < debounce) return false
    this.lastUsageToastTime = Date.now()
    return true
  }
  getMinWaitTime(): number {
    const now = Date.now()
    const waits = this.accounts.map((a) => (a.rateLimitResetTime || 0) - now).filter((t) => t > 0)
    return waits.length > 0 ? Math.min(...waits) : 0
  }
  /**
   * The account with this id, but only while it is usable.
   *
   * Session affinity asks for a specific account; an unhealthy or rate-limited
   * one must still fall through to normal selection rather than stall the
   * session on a dead account.
   */
  getUsableById(id: string): ManagedAccount | null {
    const acc = this.accounts.find((a) => a.id === id)
    if (!acc || !evaluateAccount(acc, Date.now()).usable) return null
    if (!acc.isHealthy) {
      acc.isHealthy = true
      delete acc.unhealthyReason
      delete acc.recoveryTime
    }
    return acc
  }

  /**
   * Whether serving a request on this account would incur paid overage now:
   * overage billing on AND the included quota already spent. An overage account
   * with credits left still serves for free and is not billing yet.
   *
   * Gated on a usage sync (`usageUpdatedAt`): before one, `usedCount` is the
   * per-process request counter {@link getCurrentOrNext} increments, not the
   * credit figure, so the quota comparison would be meaningless — treat as free.
   */
  private wouldBillNow(a: ManagedAccount): boolean {
    if (!a.overageEnabled || !a.usageUpdatedAt) return false
    const limit = a.limitCount ?? 0
    return limit > 0 && (a.usedCount ?? 0) >= limit
  }

  getCurrentOrNext(): ManagedAccount | null {
    const now = Date.now()
    const usable = this.accounts.filter((a) => {
      if (!evaluateAccount(a, now).usable) return false
      // Recovered past recoveryTime: clear stale flags to match the live verdict.
      if (!a.isHealthy) {
        a.isHealthy = true
        delete a.unhealthyReason
        delete a.recoveryTime
      }
      return true
    })
    // Drain accounts that serve for free before any that would bill now, so
    // money is spent only once no free one is usable. See wouldBillNow.
    const free = usable.filter((a) => !this.wouldBillNow(a))
    const available = free.length > 0 ? free : usable
    let selected: ManagedAccount | undefined
    if (available.length > 0) {
      if (this.strategy === 'sticky') {
        selected = available.find((_, i) => i === this.cursor) || available[0]
      } else if (this.strategy === 'round-robin') {
        // Cursor anchored to this.accounts, not the filtered `available` list
        const n = this.accounts.length
        for (let i = 0; i < n; i++) {
          const candidate = this.accounts[(this.cursor + i) % n]
          if (candidate && available.includes(candidate)) {
            selected = candidate
            this.cursor = (this.accounts.indexOf(candidate) + 1) % n
            break
          }
        }
      } else if (this.strategy === 'lowest-usage') {
        selected = [...available].sort(compareByUsageShare)[0]
      }
    }
    if (!selected) {
      // Fall back to a temporarily-unhealthy account, never a permanent one, and
      // still prefer a free one over a billing one.
      const candidates = this.accounts.filter(
        (a) => !a.isHealthy && a.failCount < 10 && !a.recoveryTime && !isPermanentlyUnusable(a, now)
      )
      const freeCandidates = candidates.filter((a) => !this.wouldBillNow(a))
      const fallback = (freeCandidates.length > 0 ? freeCandidates : candidates).sort(
        compareByUsageShare
      )[0]
      if (fallback) {
        fallback.isHealthy = true
        delete fallback.unhealthyReason
        selected = fallback
      }
    }
    if (selected) {
      selected.lastUsed = now
      selected.usedCount = (selected.usedCount || 0) + 1
      if (this.strategy !== 'round-robin') {
        this.cursor = this.accounts.indexOf(selected)
      }
      return selected
    }
    return null
  }
  updateUsage(
    id: string,
    meta: {
      usedCount: number
      limitCount: number
      email?: string
      overageEnabled?: boolean
      overageRate?: number
    }
  ): void {
    const a = this.accounts.find((x) => x.id === id)
    if (a) {
      a.usedCount = meta.usedCount
      a.limitCount = meta.limitCount
      if (meta.email) a.email = meta.email
      if (meta.overageEnabled !== undefined) a.overageEnabled = meta.overageEnabled
      if (meta.overageRate !== undefined) a.overageRate = meta.overageRate
      a.overageEstimateCredits = meta.usedCount
      if (!isPermanentError(a.unhealthyReason)) {
        a.failCount = 0
        a.isHealthy = true
        delete a.unhealthyReason
        delete a.recoveryTime
      }
      kiroDb.upsertAccount(a).catch((e) =>
        logger.warn('DB write failed', {
          method: 'updateUsage',
          email: a.email,
          error: e instanceof Error ? e.message : String(e)
        })
      )
    }
  }
  async addAccount(a: ManagedAccount): Promise<void> {
    try {
      await kiroDb.upsertAccount(a)
    } catch (e) {
      logger.warn('addAccount: DB write failed, in-memory state not modified', {
        method: 'addAccount',
        email: a.email,
        error: e instanceof Error ? e.message : String(e)
      })
      return
    }
    const i = this.accounts.findIndex((x) => x.id === a.id)
    if (i === -1) this.accounts.push(a)
    else this.accounts[i] = a
  }
  /**
   * Takes an account out of the live pool and deletes its row from kiro.db.
   *
   * @param a the account to remove
   */
  removeAccount(a: ManagedAccount): void {
    if (!this.detachAccount(a)) return
    kiroDb.deleteAccount(a.id).catch((e) =>
      logger.warn('DB write failed', {
        method: 'removeAccount',
        email: a.email,
        error: e instanceof Error ? e.message : String(e)
      })
    )
  }

  /**
   * Takes an account out of the live pool but leaves its row in kiro.db, so the
   * next start (or a start where its credential is visible again) loads it back.
   *
   * @param a the account to park
   * @returns whether the account was in the pool
   */
  detachAccount(a: ManagedAccount): boolean {
    const removedIndex = this.accounts.findIndex((x) => x.id === a.id)
    if (removedIndex === -1) return false
    this.accounts = this.accounts.filter((x) => x.id !== a.id)
    if (this.accounts.length === 0) this.cursor = 0
    else if (this.cursor >= this.accounts.length) this.cursor = this.accounts.length - 1
    else if (removedIndex <= this.cursor && this.cursor > 0) this.cursor--
    return true
  }
  async updateFromAuth(a: ManagedAccount, auth: KiroAuthDetails): Promise<void> {
    const acc = this.accounts.find((x) => x.id === a.id)
    if (!acc) return

    const snapshot = {
      accessToken: acc.accessToken,
      refreshToken: acc.refreshToken,
      expiresAt: acc.expiresAt,
      email: acc.email,
      profileArn: acc.profileArn,
      clientId: acc.clientId,
      failCount: acc.failCount,
      isHealthy: acc.isHealthy,
      unhealthyReason: acc.unhealthyReason,
      recoveryTime: acc.recoveryTime,
      lastUsed: acc.lastUsed
    }

    acc.accessToken = auth.access
    acc.expiresAt = auth.expires
    acc.lastUsed = Date.now()
    if (auth.email) acc.email = auth.email
    const p = decodeRefreshToken(auth.refresh)
    acc.refreshToken = p.refreshToken
    if (p.profileArn) acc.profileArn = p.profileArn
    if (p.clientId) acc.clientId = p.clientId
    acc.failCount = 0
    acc.isHealthy = true
    delete acc.unhealthyReason
    delete acc.recoveryTime

    try {
      // Single-row update, not the full-table merge upsert: a refresh only
      // touches this one account, and the merge's file-lock round-trip is what
      // turned synchronized refreshes into multi-second stalls at scale.
      await kiroDb.updateAccountTokens({
        id: acc.id,
        accessToken: acc.accessToken,
        refreshToken: acc.refreshToken,
        expiresAt: acc.expiresAt,
        lastUsed: acc.lastUsed,
        email: acc.email,
        profileArn: acc.profileArn,
        clientId: acc.clientId,
        isHealthy: acc.isHealthy,
        failCount: acc.failCount,
        unhealthyReason: acc.unhealthyReason ?? null,
        recoveryTime: acc.recoveryTime ?? null
      })
    } catch (e) {
      Object.assign(acc, snapshot)
      logger.warn('updateFromAuth: DB write failed, in-memory state reverted', {
        method: 'updateFromAuth',
        email: acc.email,
        error: e instanceof Error ? e.message : String(e)
      })
      return
    }

    writeToKiroCli(acc).catch((e) =>
      logger.warn('CLI write failed', {
        method: 'updateFromAuth',
        email: acc.email,
        error: e instanceof Error ? e.message : String(e)
      })
    )
  }
  async markRateLimited(a: ManagedAccount, ms: number): Promise<void> {
    const acc = this.accounts.find((x) => x.id === a.id)
    if (!acc) return

    const oldReset = acc.rateLimitResetTime
    acc.rateLimitResetTime = Date.now() + ms

    try {
      await kiroDb.upsertAccount(acc)
    } catch (e) {
      acc.rateLimitResetTime = oldReset
      logger.warn('markRateLimited: DB write failed, in-memory state reverted', {
        method: 'markRateLimited',
        email: acc.email,
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }
  async markUnhealthy(a: ManagedAccount, reason: string, recovery?: number): Promise<void> {
    const acc = this.accounts.find((x) => x.id === a.id)
    if (!acc) return

    const isPermanent = isPermanentError(reason)

    const snapshot = {
      failCount: acc.failCount,
      isHealthy: acc.isHealthy,
      unhealthyReason: acc.unhealthyReason,
      recoveryTime: acc.recoveryTime,
      lastUsed: acc.lastUsed
    }

    if (isPermanent) {
      logger.warn('Account marked as permanently unhealthy', {
        email: acc.email,
        reason,
        accountId: acc.id
      })
      acc.failCount = 10
      acc.isHealthy = false
      acc.unhealthyReason = reason
      delete acc.recoveryTime
    } else {
      acc.failCount = (acc.failCount || 0) + 1
      acc.unhealthyReason = reason
      acc.lastUsed = Date.now()
      if (acc.failCount >= 10) {
        acc.isHealthy = false
        acc.recoveryTime = recovery || Date.now() + 3600000
      }
    }

    try {
      await kiroDb.upsertAccount(acc)
    } catch (e) {
      acc.failCount = snapshot.failCount
      acc.isHealthy = snapshot.isHealthy
      acc.unhealthyReason = snapshot.unhealthyReason
      acc.recoveryTime = snapshot.recoveryTime
      acc.lastUsed = snapshot.lastUsed
      logger.warn('markUnhealthy: DB write failed, in-memory state reverted', {
        method: 'markUnhealthy',
        email: acc.email,
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }
  async saveToDisk(): Promise<void> {
    await kiroDb.batchUpsertAccounts(this.accounts)
  }
  toAuthDetails(a: ManagedAccount): KiroAuthDetails {
    const p: RefreshParts = {
      refreshToken: a.refreshToken,
      profileArn: a.profileArn,
      clientId: a.clientId,
      clientSecret: a.clientSecret,
      authMethod: a.authMethod
    }
    return {
      refresh: encodeRefreshToken(p),
      access: a.accessToken,
      expires: a.expiresAt,
      authMethod: a.authMethod,
      region: a.region,
      oidcRegion: a.oidcRegion,
      profileArn: a.profileArn,
      clientId: a.clientId,
      clientSecret: a.clientSecret,
      email: a.email
    }
  }
}
