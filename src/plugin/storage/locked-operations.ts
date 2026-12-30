import { existsSync, promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import lockfile from 'proper-lockfile'
import { isPermanentError } from '../health'
import * as logger from '../logger'
import type { ManagedAccount } from '../types'

const LOCK_OPTIONS = {
  stale: 10000,
  retries: {
    retries: 5,
    minTimeout: 100,
    maxTimeout: 1000,
    factor: 2
  },
  realpath: false
}

let inProcessLockChain: Promise<void> = Promise.resolve()
let inFlight = 0

/**
 * Serialise one DB write against every other in this process, then take the
 * cross-process file lock. All writes share one chain, so `label` names the
 * write and the logged `ahead` count reveals when one waited behind others.
 */
export async function withDatabaseLock<T>(
  dbPath: string,
  fn: () => Promise<T>,
  label = 'db'
): Promise<T> {
  let resolveInProcess!: () => void
  const prev = inProcessLockChain
  inProcessLockChain = new Promise<void>((r) => (resolveInProcess = r))

  const ahead = inFlight
  inFlight++

  // One outer finally guards the whole operation: anything that throws before
  // the lockfile try (the chain wait, creating the DB file — a bad path used to
  // land here) must still resolve the chain. A single unresolved link would
  // hang every later write in this process behind it forever.
  let release: (() => Promise<void>) | null = null
  try {
    const chainStart = Date.now()
    await prev
    const chainWait = Date.now() - chainStart

    if (!existsSync(dbPath)) {
      // dirname, not substring-on-'/': Windows paths carry backslashes and the
      // old split yielded '' → mkdir('') → ENOENT on every fresh DB on Windows.
      await fs.mkdir(dirname(dbPath), { recursive: true })
      await fs.writeFile(dbPath, '')
    }

    const waitStart = Date.now()
    release = await lockfile.lock(dbPath, LOCK_OPTIONS)
    const fileWait = Date.now() - waitStart
    const workStart = Date.now()
    try {
      return await fn()
    } finally {
      const held = Date.now() - workStart
      if (chainWait > 50 || fileWait > 50 || held > 250 || ahead > 0) {
        logger.debug(
          `[LOCK] ${label} chainWait=${chainWait}ms (ahead=${ahead}) fileWait=${fileWait}ms held=${held}ms`
        )
      }
    }
  } finally {
    inFlight--
    if (release) {
      try {
        await release()
      } catch (e) {
        console.warn('Failed to release lock:', e)
      }
    }
    resolveInProcess()
  }
}

export function mergeAccounts(
  existing: ManagedAccount[],
  incoming: ManagedAccount[]
): ManagedAccount[] {
  const accountMap = new Map<string, ManagedAccount>()

  for (const acc of existing) {
    accountMap.set(acc.id, acc)
  }

  for (const acc of incoming) {
    const existingAcc = accountMap.get(acc.id)

    if (existingAcc) {
      const incomingHasPermanentError = isPermanentError(acc.unhealthyReason)
      const hasPermanentError =
        isPermanentError(existingAcc.unhealthyReason) || incomingHasPermanentError
      const incomingRecovered = acc.isHealthy && !incomingHasPermanentError

      accountMap.set(acc.id, {
        ...existingAcc,
        ...acc,
        lastUsed: Math.max(existingAcc.lastUsed || 0, acc.lastUsed || 0),
        ...pickUsage(acc, existingAcc),
        overageEnabled: pickOverageEnabled(acc, existingAcc),
        usageUpdatedAt: Math.max(existingAcc.usageUpdatedAt || 0, acc.usageUpdatedAt || 0),
        rateLimitResetTime: Math.max(
          existingAcc.rateLimitResetTime || 0,
          acc.rateLimitResetTime || 0
        ),
        // Incoming is authoritative for isHealthy. OR-logic previously
        // (`existing.isHealthy || acc.isHealthy`) preserved a healthy DB
        // state when markUnhealthy set acc.isHealthy=false, leaving
        // in-memory and DB diverged.
        isHealthy: incomingRecovered ? true : hasPermanentError ? false : acc.isHealthy,
        unhealthyReason: incomingRecovered
          ? undefined
          : acc.unhealthyReason || existingAcc.unhealthyReason,
        recoveryTime: incomingRecovered ? undefined : acc.recoveryTime || existingAcc.recoveryTime,
        failCount: incomingRecovered
          ? acc.failCount || 0
          : Math.max(existingAcc.failCount || 0, acc.failCount || 0),
        lastSync: Math.max(existingAcc.lastSync || 0, acc.lastSync || 0)
      })
    } else {
      accountMap.set(acc.id, acc)
    }
  }

  return Array.from(accountMap.values())
}

/**
 * Resolve conflicting usage counters.
 *
 * The newest reading from the service wins, in either direction — quotas
 * reset, so "highest wins" ratchets the figure up forever. That guard only
 * applies when neither side was ever refreshed, where it stops an account
 * carrying no usage from zeroing a stored one.
 */
function pickUsage(
  incoming: ManagedAccount,
  existing: ManagedAccount
): { usedCount: number; limitCount: number } {
  const incomingAt = incoming.usageUpdatedAt || 0
  const existingAt = existing.usageUpdatedAt || 0

  if (incomingAt > 0 || existingAt > 0) {
    const fresher = incomingAt >= existingAt ? incoming : existing
    return { usedCount: fresher.usedCount || 0, limitCount: fresher.limitCount || 0 }
  }

  return {
    usedCount: Math.max(existing.usedCount || 0, incoming.usedCount || 0),
    limitCount: Math.max(existing.limitCount || 0, incoming.limitCount || 0)
  }
}

/**
 * Carry the overage flag forward from the fresher usage reading.
 *
 * The flag is only known after a usage sync, so an incoming row that was never
 * synced (undefined) must not erase a stored value. When the incoming reading
 * is the fresher of the two it wins — including flipping the flag off — so a
 * user turning overage off in Kiro takes effect; otherwise the existing value
 * stands, falling back across either side being undefined.
 */
function pickOverageEnabled(
  incoming: ManagedAccount,
  existing: ManagedAccount
): boolean | undefined {
  const incomingAt = incoming.usageUpdatedAt || 0
  const existingAt = existing.usageUpdatedAt || 0
  if (incoming.overageEnabled !== undefined && incomingAt >= existingAt) {
    return incoming.overageEnabled
  }
  return existing.overageEnabled ?? incoming.overageEnabled
}

export function deduplicateAccounts(accounts: ManagedAccount[]): ManagedAccount[] {
  const accountMap = new Map<string, ManagedAccount>()

  for (const acc of accounts) {
    const existing = accountMap.get(acc.id)
    if (!existing) {
      accountMap.set(acc.id, acc)
      continue
    }

    const currLastUsed = acc.lastUsed || 0
    const existLastUsed = existing.lastUsed || 0

    if (currLastUsed > existLastUsed) {
      accountMap.set(acc.id, acc)
    } else if (currLastUsed === existLastUsed) {
      const currAddedAt = acc.expiresAt || 0
      const existAddedAt = existing.expiresAt || 0
      if (currAddedAt > existAddedAt) {
        accountMap.set(acc.id, acc)
      }
    }
  }

  return Array.from(accountMap.values())
}
