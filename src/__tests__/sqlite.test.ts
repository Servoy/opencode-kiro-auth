import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KiroDatabase } from '../plugin/storage/sqlite.js'
import type { ManagedAccount } from '../plugin/types.js'
import { closeDbAndRemoveDir } from './helpers/cleanup.js'

function makeAccount(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'acc-1',
    email: 'test@example.com',
    authMethod: 'idc',
    region: 'eu-central-1',
    refreshToken: 'r',
    accessToken: 'a',
    expiresAt: Date.now() + 3600000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    lastUsed: 0,
    usedCount: 0,
    limitCount: 0,
    ...overrides
  }
}

let dir: string
let dbPath: string
let db: KiroDatabase

describe('KiroDatabase: write-ahead log', () => {
  // The wal file is scanned by every reader on every open, and this database is
  // shared by every project on the machine. No pragma can bound it while another
  // project is reading — a checkpoint cannot complete — so the log is reclaimed
  // when a project is finished with it instead. Left unreclaimed it had grown to
  // three megabytes of pages for a two-hundred-kilobyte database, which every new
  // project then paid to read.
  test('reclaims the log when a project is done writing', () => {
    const { Database } = require('bun:sqlite')
    const reader = new Database(dbPath)
    // An open read transaction is what blocks a checkpoint; without another
    // project reading, the writer alone always checkpoints and the log never
    // grows. This is the condition that left three megabytes of pages behind for
    // a two-hundred-kilobyte database, every new project then reading on open.
    reader.exec('BEGIN')
    reader.prepare('SELECT COUNT(*) FROM accounts').get()

    for (let i = 0; i < 6; i++) {
      db.setModelCatalog(`key-${i}`, { blob: 'x'.repeat(900_000) }, Date.now(), 60_000)
    }
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(1024 * 1024)

    reader.exec('ROLLBACK')
    reader.close()
    db.close()

    expect(statSync(`${dbPath}-wal`).size).toBeLessThan(1024 * 1024)
    db = new KiroDatabase(dbPath)
  })
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kiro-test-'))
  dbPath = join(dir, 'test.db')
  db = new KiroDatabase(dbPath)
})

afterEach(async () => {
  // bun:sqlite frees handles asynchronously on Windows — closing then deleting
  // right away EBUSY's ~80 cleanups in this file.
  await closeDbAndRemoveDir(db, dir)
})

// ── accounts CRUD ─────────────────────────────────────────────────────────────

describe('KiroDatabase: file permissions', () => {
  // POSIX only; a filesystem that cannot represent modes is not the target of
  // this guard. kiro.db holds long-lived bearer credentials and is machine-
  // shared, so it must not be world/group-readable.
  const posix = process.platform !== 'win32'

  test.if(posix)('a freshly created kiro.db is owner-only (0600), not 0644', () => {
    const d = mkdtempSync(join(tmpdir(), 'kiro-perm-'))
    const p = join(d, 'fresh.db')
    const fresh = new KiroDatabase(p)
    try {
      expect(statSync(p).mode & 0o777).toBe(0o600)
    } finally {
      fresh.close()
      rmSync(d, { recursive: true, force: true })
    }
  })

  test.if(posix)('an existing world-readable db is clamped to 0600 on open', () => {
    const d = mkdtempSync(join(tmpdir(), 'kiro-perm-'))
    const p = join(d, 'legacy.db')
    // Simulate a db left 0644 by an older version.
    writeFileSync(p, '')
    chmodSync(p, 0o644)
    const reopened = new KiroDatabase(p)
    try {
      expect(statSync(p).mode & 0o777).toBe(0o600)
    } finally {
      reopened.close()
      rmSync(d, { recursive: true, force: true })
    }
  })
})

describe('KiroDatabase: accounts', () => {
  test('starts empty', () => {
    expect(db.getAccounts()).toHaveLength(0)
  })

  test('upsertAccount stores and retrieves account', async () => {
    const acc = makeAccount()
    await db.upsertAccount(acc)
    const rows = db.getAccounts()
    expect(rows).toHaveLength(1)
    expect(rows[0].email).toBe('test@example.com')
    expect(rows[0].is_healthy).toBe(1)
  })

  test('upsertAccount updates token fields on existing account', async () => {
    const acc = makeAccount()
    await db.upsertAccount(acc)
    await db.upsertAccount({ ...acc, accessToken: 'new-token' })
    const rows = db.getAccounts()
    expect(rows).toHaveLength(1)
    expect(rows[0].access_token).toBe('new-token')
  })

  test('upsertAccount with permanent error sets isHealthy=false', async () => {
    const acc = makeAccount()
    await db.upsertAccount(acc)
    await db.upsertAccount({
      ...acc,
      isHealthy: false,
      unhealthyReason: 'ExpiredTokenException'
    })
    const rows = db.getAccounts()
    expect(rows).toHaveLength(1)
    expect(rows[0].is_healthy).toBe(0)
  })

  test('updateAccountTokens writes only the token fields of the target row', async () => {
    const a = makeAccount({ id: 'a', email: 'a@example.com', accessToken: 'old-a' })
    const b = makeAccount({ id: 'b', email: 'b@example.com', accessToken: 'old-b' })
    await db.batchUpsertAccounts([a, b])

    await db.updateAccountTokens({
      id: 'a',
      accessToken: 'new-a',
      refreshToken: 'r-a2',
      expiresAt: 5555,
      lastUsed: 4444
    })

    const rows = db.getAccounts()
    const rowA = rows.find((r: any) => r.id === 'a')
    const rowB = rows.find((r: any) => r.id === 'b')
    // Target row updated...
    expect(rowA.access_token).toBe('new-a')
    expect(rowA.refresh_token).toBe('r-a2')
    expect(rowA.expires_at).toBe(5555)
    expect(rowA.last_used).toBe(4444)
    // ...email untouched (not a token field), and the OTHER row completely
    // untouched — proving no full-table rewrite happened.
    expect(rowA.email).toBe('a@example.com')
    expect(rowB.access_token).toBe('old-b')
    expect(rowB.email).toBe('b@example.com')
  })

  test('updateAccountTokens on a missing id is a no-op, not an insert', async () => {
    await db.updateAccountTokens({
      id: 'ghost',
      accessToken: 't',
      refreshToken: 'r',
      expiresAt: 1,
      lastUsed: 1
    })
    expect(db.getAccounts()).toHaveLength(0)
  })

  test('a token refresh clears a prior unhealthy state on the row', async () => {
    // updateFromAuth marks the account healthy again after a good refresh, so
    // the single-row token write must carry that recovery to disk too.
    const acc = makeAccount({ isHealthy: false, unhealthyReason: 'HTTP_401', failCount: 5 })
    await db.upsertAccount(acc)

    await db.updateAccountTokens({
      id: 'acc-1',
      accessToken: 'fresh',
      refreshToken: 'r2',
      expiresAt: 9999,
      lastUsed: 8888,
      isHealthy: true,
      failCount: 0,
      unhealthyReason: null,
      recoveryTime: null
    })

    const row = db.getAccounts()[0]
    expect(row.access_token).toBe('fresh')
    expect(row.is_healthy).toBe(1)
    expect(row.fail_count).toBe(0)
    expect(row.unhealthy_reason).toBeNull()
  })

  test('updateAccountUsage writes only usage columns of the target row', async () => {
    const a = makeAccount({ id: 'a', email: 'a@example.com', usedCount: 1, limitCount: 100 })
    const b = makeAccount({ id: 'b', email: 'b@example.com', usedCount: 2, limitCount: 200 })
    await db.batchUpsertAccounts([a, b])

    await db.updateAccountUsage({ id: 'a', usedCount: 42, limitCount: 500, lastSync: 7777 })

    const rows = db.getAccounts()
    const rowA = rows.find((r: any) => r.id === 'a')
    const rowB = rows.find((r: any) => r.id === 'b')
    expect(rowA.used_count).toBe(42)
    expect(rowA.limit_count).toBe(500)
    expect(rowA.last_sync).toBe(7777)
    // Other row untouched — no full-table rewrite.
    expect(rowB.used_count).toBe(2)
    expect(rowB.limit_count).toBe(200)
  })

  test('updateAccountUsage on a missing id is a no-op, not an insert', async () => {
    await db.updateAccountUsage({ id: 'ghost', usedCount: 1, limitCount: 1, lastSync: 1 })
    expect(db.getAccounts()).toHaveLength(0)
  })

  test('overageEnabled round-trips through upsert and getAccounts', async () => {
    await db.upsertAccount(makeAccount({ id: 'paid', overageEnabled: true }))
    await db.upsertAccount(makeAccount({ id: 'free', email: 'f@x.com', overageEnabled: false }))
    const rows = db.getAccounts()
    expect(rows.find((r: any) => r.id === 'paid').overage_enabled).toBe(1)
    expect(rows.find((r: any) => r.id === 'free').overage_enabled).toBe(0)
  })

  test('a never-synced account stores overage_enabled as NULL, not 0', async () => {
    await db.upsertAccount(makeAccount({ id: 'unknown' }))
    expect(db.getAccounts()[0].overage_enabled).toBeNull()
  })

  test('updateAccountUsage with overageEnabled persists the flag', async () => {
    await db.upsertAccount(makeAccount({ id: 'a' }))
    await db.updateAccountUsage({
      id: 'a',
      usedCount: 5,
      limitCount: 100,
      lastSync: 1,
      overageEnabled: true
    })
    expect(db.getAccounts()[0].overage_enabled).toBe(1)
  })

  test('updateAccountUsage without overageEnabled leaves a stored flag intact', async () => {
    await db.upsertAccount(makeAccount({ id: 'a', overageEnabled: true }))
    await db.updateAccountUsage({ id: 'a', usedCount: 9, limitCount: 100, lastSync: 2 })
    expect(db.getAccounts()[0].overage_enabled).toBe(1)
  })

  test('batchUpsertAccounts stores multiple accounts', async () => {
    const a = makeAccount({ id: 'a', email: 'a@example.com' })
    const b = makeAccount({ id: 'b', email: 'b@example.com' })
    await db.batchUpsertAccounts([a, b])
    expect(db.getAccounts()).toHaveLength(2)
  })

  test('deleteAccount removes account', async () => {
    const acc = makeAccount()
    await db.upsertAccount(acc)
    await db.deleteAccount('acc-1')
    expect(db.getAccounts()).toHaveLength(0)
  })

  test('deleteAccount on non-existent id is a no-op', async () => {
    await expect(db.deleteAccount('does-not-exist')).resolves.toBeUndefined()
  })

  test('deleteApiKeyAccounts removes only apikey rows and returns their ids', async () => {
    await db.upsertAccount(makeAccount({ id: 'k1', email: 'k1@x', authMethod: 'apikey' }))
    await db.upsertAccount(makeAccount({ id: 'k2', email: 'k2@x', authMethod: 'apikey' }))
    await db.upsertAccount(makeAccount({ id: 'i1', email: 'i1@x', authMethod: 'idc' }))

    const removed = await db.deleteApiKeyAccounts()

    expect(removed.sort()).toEqual(['k1', 'k2'])
    const left = db.getAccounts()
    expect(left).toHaveLength(1)
    expect(left[0].id).toBe('i1')
  })

  test('deleteApiKeyAccounts is a no-op when no apikey rows exist', async () => {
    await db.upsertAccount(makeAccount({ id: 'i1', authMethod: 'idc' }))
    const removed = await db.deleteApiKeyAccounts()
    expect(removed).toEqual([])
    expect(db.getAccounts()).toHaveLength(1)
  })
})

// ── stale-account sweep ───────────────────────────────────────────────────────

describe('KiroDatabase: cleanupTestAndStaleAccounts', () => {
  const day = 24 * 60 * 60 * 1000

  const arn = 'arn:aws:codewhisperer:eu-central-1:1:profile/X'

  test('sweeps a permanently-rejected apikey account past its recovery window', async () => {
    // The exact row that used to survive: a withdrawn/rejected API key, which
    // 'unauthorized' marks permanent but the old IN (...) list did not match.
    await db.upsertAccount(
      makeAccount({
        id: 'dead',
        email: 'dead@x',
        authMethod: 'apikey',
        profileArn: arn,
        isHealthy: false,
        unhealthyReason: 'unauthorized: API key rejected by Kiro',
        recoveryTime: Date.now() - 40 * day
      })
    )
    const removed = await db.cleanupTestAndStaleAccounts()
    expect(removed).toBe(1)
    expect(db.getAccounts()).toHaveLength(0)
  })

  test('keeps a permanent account still inside its recovery window', async () => {
    await db.upsertAccount(
      makeAccount({
        id: 'resting',
        email: 'resting@x',
        authMethod: 'apikey',
        profileArn: arn,
        isHealthy: false,
        unhealthyReason: 'unauthorized: API key rejected by Kiro',
        recoveryTime: Date.now() + 5 * day
      })
    )
    const removed = await db.cleanupTestAndStaleAccounts()
    expect(removed).toBe(0)
    expect(db.getAccounts()).toHaveLength(1)
  })

  test('keeps a healthy account and a transiently-unhealthy one', async () => {
    await db.upsertAccount(
      makeAccount({
        id: 'ok',
        email: 'ok@x',
        authMethod: 'apikey',
        profileArn: arn,
        isHealthy: true
      })
    )
    await db.upsertAccount(
      makeAccount({
        id: 'blip',
        email: 'blip@x',
        authMethod: 'apikey',
        profileArn: arn,
        isHealthy: false,
        unhealthyReason: 'Internal Server Error',
        recoveryTime: Date.now() - 40 * day
      })
    )
    const removed = await db.cleanupTestAndStaleAccounts()
    expect(removed).toBe(0)
    expect(db.getAccounts()).toHaveLength(2)
  })

  test('still sweeps a suspended account, as before', async () => {
    await db.upsertAccount(
      makeAccount({
        id: 'susp',
        email: 'susp@x',
        authMethod: 'idc',
        profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/X',
        isHealthy: false,
        unhealthyReason: 'Account Suspended',
        recoveryTime: Date.now() - 40 * day
      })
    )
    const removed = await db.cleanupTestAndStaleAccounts()
    expect(removed).toBe(1)
  })
})

// ── reauth lock ───────────────────────────────────────────────────────────────

describe('KiroDatabase: reauth lock', () => {
  test('acquireReauthLock returns true when no lock held', () => {
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('acquireReauthLock returns false when lock already held by this process', () => {
    db.acquireReauthLock()
    // Same process — process.kill(pid, 0) succeeds, so it's not dead
    expect(db.acquireReauthLock()).toBe(false)
  })

  test('isReauthLockHeld returns false when no lock', () => {
    expect(db.isReauthLockHeld()).toBe(false)
  })

  test('isReauthLockHeld returns true after acquire', () => {
    db.acquireReauthLock()
    expect(db.isReauthLockHeld()).toBe(true)
  })

  test('releaseReauthLock clears the lock', () => {
    db.acquireReauthLock()
    db.releaseReauthLock()
    expect(db.isReauthLockHeld()).toBe(false)
  })

  test('after release, lock can be acquired again', () => {
    db.acquireReauthLock()
    db.releaseReauthLock()
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('stale lock (dead pid) is evicted on acquire', () => {
    // Insert a lock row with a pid that no process uses (high number)
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb.prepare('INSERT INTO reauth_lock (id, pid, acquired_at) VALUES (1, 9999999, ?)').run(
      Date.now() - 1000 // recent but dead pid
    )
    rawDb.close()
    // Re-open our db instance
    db.close()
    db = new KiroDatabase(dbPath)
    // Should evict dead-pid lock and acquire
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('expired lock is evicted on acquire', () => {
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb.prepare('INSERT INTO reauth_lock (id, pid, acquired_at) VALUES (1, ?, ?)').run(
      process.pid,
      Date.now() - 200_000 // 200s ago, well past 120s TTL
    )
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('race-safe: row-replacement when prior dead-pid row exists', () => {
    // Simulate a row that the SELECT picked up as "expired" but is actually
    // the same one INSERT will try to write. INSERT OR REPLACE handles this.
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb
      .prepare('INSERT INTO reauth_lock (id, pid, acquired_at) VALUES (1, 9999998, ?)')
      .run(Date.now() - 200_000)
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    // Should not throw on PRIMARY KEY conflict
    expect(db.acquireReauthLock()).toBe(true)
    // The row now belongs to this process
    expect(db.isReauthLockHeld()).toBe(true)
  })
})

// ── usage sync lock ──────────────────────────────────────────────────────────

describe('KiroDatabase: usage sync lock', () => {
  test('acquireUsageSyncLock returns true when no lock held', () => {
    expect(db.acquireUsageSyncLock()).toBe(true)
  })

  test('acquireUsageSyncLock returns false when lock already held by this process', () => {
    db.acquireUsageSyncLock()
    expect(db.acquireUsageSyncLock()).toBe(false)
  })

  test('a usage lock does not block the reauth lock (separate purposes)', () => {
    db.acquireReauthLock()
    expect(db.acquireUsageSyncLock()).toBe(true)
  })

  test('a reauth lock does not block a usage lock', () => {
    db.acquireUsageSyncLock()
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('isUsageSyncLockHeld returns false when no lock', () => {
    expect(db.isUsageSyncLockHeld()).toBe(false)
  })

  test('isUsageSyncLockHeld returns true after acquire', () => {
    db.acquireUsageSyncLock()
    expect(db.isUsageSyncLockHeld()).toBe(true)
  })

  test('releaseUsageSyncLock clears the lock', () => {
    db.acquireUsageSyncLock()
    db.releaseUsageSyncLock()
    expect(db.isUsageSyncLockHeld()).toBe(false)
  })

  test('after release the lock can be re-acquired', () => {
    db.acquireUsageSyncLock()
    db.releaseUsageSyncLock()
    expect(db.acquireUsageSyncLock()).toBe(true)
  })

  test('recent usage lock from a dead pid is NOT evicted — it is the rate-limit gate', () => {
    // The bug this locks out: the plugin restarts on every workspace switch, so
    // the pid that fetched usage a moment ago is already dead. The reauth lock
    // evicts dead pids so a crashed sign-in can't wedge everyone; the usage lock
    // must NOT, because its whole job is to keep Kiro's wall-clock rate limit
    // from being hit twice in one TTL window. A dead pid inside the window means
    // "someone just fetched" — the successor must read the stored value and skip,
    // not re-fetch and eat a 429.
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb
      .prepare(
        'INSERT OR REPLACE INTO reauth_lock (id, pid, acquired_at, purpose) VALUES (?, ?, ?, ?)'
      )
      .run(1, 9999999, Date.now() - 1000, 'usage_sync')
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    expect(db.acquireUsageSyncLock()).toBe(false)
  })

  test('a dead-pid reauth lock is still evicted — a crashed sign-in must not wedge everyone', () => {
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb
      .prepare(
        'INSERT OR REPLACE INTO reauth_lock (id, pid, acquired_at, purpose) VALUES (?, ?, ?, ?)'
      )
      .run(1, 9999999, Date.now() - 1000, 'reauth')
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    expect(db.acquireReauthLock()).toBe(true)
  })

  test('expired usage lock is evicted on acquire', () => {
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb
      .prepare(
        'INSERT OR REPLACE INTO reauth_lock (id, pid, acquired_at, purpose) VALUES (?, ?, ?, ?)'
      )
      .run(1, process.pid, Date.now() - 400_000, 'usage_sync')
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    expect(db.acquireUsageSyncLock()).toBe(true)
  })

  test('releasing a usage lock does not release a reauth lock', () => {
    db.acquireReauthLock()
    db.acquireUsageSyncLock()
    db.releaseUsageSyncLock()
    expect(db.isReauthLockHeld()).toBe(true)
    expect(db.isUsageSyncLockHeld()).toBe(false)
  })

  // usage_sync must survive dispose/reinit, else a reload re-storms Kiro.
  test('close() releases the reauth lock but keeps the usage lock held', () => {
    db.acquireReauthLock()
    db.acquireUsageSyncLock()
    db.close()
    expect(db.isReauthLockHeld()).toBe(false)
    expect(db.isUsageSyncLockHeld()).toBe(true)
  })

  test('the usage lock survives close and blocks a fresh instance on the same db', () => {
    db.acquireUsageSyncLock()
    db.close()
    const reopened = new KiroDatabase(dbPath)
    try {
      // Same live pid within the TTL: a fresh instance must see it held.
      expect(reopened.acquireUsageSyncLock()).toBe(false)
    } finally {
      reopened.close()
    }
  })
})

// ── conversations ─────────────────────────────────────────────────────────────

describe('KiroDatabase: conversations', () => {
  test('getConversationId returns undefined when not set', () => {
    expect(db.getConversationId('ws', 'fp')).toBeUndefined()
  })

  test('setConversationId and getConversationId round-trip', () => {
    db.setConversationId('ws', 'fp', 'conv-123', 'agent-123')
    expect(db.getConversationId('ws', 'fp')).toEqual({
      convId: 'conv-123',
      agentContinuationId: 'agent-123'
    })
  })

  test('setConversationId updates existing entry', () => {
    db.setConversationId('ws', 'fp', 'conv-1', 'agent-1')
    db.setConversationId('ws', 'fp', 'conv-2', 'agent-2')
    expect(db.getConversationId('ws', 'fp')).toEqual({
      convId: 'conv-2',
      agentContinuationId: 'agent-2'
    })
  })

  test('different fingerprints are independent', () => {
    db.setConversationId('ws', 'fp1', 'conv-A', 'agent-A')
    db.setConversationId('ws', 'fp2', 'conv-B', 'agent-B')
    expect(db.getConversationId('ws', 'fp1')).toEqual({
      convId: 'conv-A',
      agentContinuationId: 'agent-A'
    })
    expect(db.getConversationId('ws', 'fp2')).toEqual({
      convId: 'conv-B',
      agentContinuationId: 'agent-B'
    })
  })

  test('TTL cleanup removes old entries', () => {
    const { Database } = require('bun:sqlite')
    const rawDb = new Database(dbPath)
    rawDb
      .prepare(
        'INSERT INTO conversations (workspace, fingerprint, conv_id, agent_continuation_id, last_used) VALUES (?, ?, ?, ?, ?)'
      )
      .run('ws', 'old', 'conv-old', 'agent-old', Date.now() - 10 * 24 * 3600000) // 10 days old
    rawDb.close()
    db.close()
    db = new KiroDatabase(dbPath)
    // Trigger cleanup by setting a new one (ttlDays=7)
    db.setConversationId('ws', 'new', 'conv-new', 'agent-new', 7)
    expect(db.getConversationId('ws', 'old')).toBeUndefined()
    expect(db.getConversationId('ws', 'new')).toEqual({
      convId: 'conv-new',
      agentContinuationId: 'agent-new'
    })
  })

  test('deleteConversationId removes entry so next lookup returns undefined', () => {
    db.setConversationId('ws', 'fp', 'conv-del', 'agent-del')
    expect(db.getConversationId('ws', 'fp')).toBeDefined()
    db.deleteConversationId('ws', 'fp')
    expect(db.getConversationId('ws', 'fp')).toBeUndefined()
  })

  test('deleteConversationId is a no-op for non-existent entry', () => {
    expect(() => db.deleteConversationId('ws', 'missing')).not.toThrow()
  })
})

describe('KiroDatabase: session affinity', () => {
  test('remembers nothing for a session that has not been served', () => {
    expect(db.getSessionAccount('ses_unknown')).toBeUndefined()
  })

  test('gives back the account that served the session', () => {
    db.setSessionAccount('ses_a', 'acc-2')
    expect(db.getSessionAccount('ses_a')).toBe('acc-2')
  })

  test('re-pinning moves the session to the new account', () => {
    // The pin is advisory: when the pinned account is rate-limited the
    // selector falls through and the session follows whoever answered.
    db.setSessionAccount('ses_a', 'acc-2')
    db.setSessionAccount('ses_a', 'acc-3')
    expect(db.getSessionAccount('ses_a')).toBe('acc-3')
  })

  test('keeps sessions apart', () => {
    db.setSessionAccount('ses_a', 'acc-2')
    db.setSessionAccount('ses_b', 'acc-3')
    expect(db.getSessionAccount('ses_a')).toBe('acc-2')
    expect(db.getSessionAccount('ses_b')).toBe('acc-3')
  })

  test('forgets a pin older than its TTL', async () => {
    const ONE_MS_IN_DAYS = 1 / (24 * 60 * 60 * 1000)
    db.setSessionAccount('ses_old', 'acc-2')
    await new Promise((resolve) => setTimeout(resolve, 5))
    // Any write sweeps what fell outside the window.
    db.setSessionAccount('ses_new', 'acc-3', ONE_MS_IN_DAYS)

    expect(db.getSessionAccount('ses_old')).toBeUndefined()
    expect(db.getSessionAccount('ses_new')).toBe('acc-3')
  })
})

// ── session usage (panel cost estimate) ───────────────────────────────────────

describe('KiroDatabase: plugin_instances', () => {
  test('heartbeatInstance records this pid with version and source', () => {
    db.heartbeatInstance('2.2.0', '/path/to/dist/plugin/usage-snapshot.js')
    const rows = db.getPluginInstances()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.pid).toBe(process.pid)
    expect(rows[0]?.version).toBe('2.2.0')
    expect(rows[0]?.source).toBe('/path/to/dist/plugin/usage-snapshot.js')
  })

  test('heartbeatInstance upserts rather than duplicating the pid', () => {
    db.heartbeatInstance('2.2.0', '/a')
    db.heartbeatInstance('2.3.0', '/b')
    const rows = db.getPluginInstances()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.version).toBe('2.3.0')
    expect(rows[0]?.source).toBe('/b')
  })

  test('heartbeatInstance reaps rows whose process is dead', () => {
    // A pid that cannot exist (process.kill throws), inserted directly, is
    // swept on the next live heartbeat.
    const deadPid = 2147483000
    ;(db as any).db
      .prepare('INSERT INTO plugin_instances (pid, version, source, last_seen) VALUES (?, ?, ?, ?)')
      .run(deadPid, '2.1.3', '/old', Date.now())
    db.heartbeatInstance('2.2.0', '/new')
    const pids = db.getPluginInstances().map((r) => r.pid)
    expect(pids).toContain(process.pid)
    expect(pids).not.toContain(deadPid)
  })
})

describe('KiroDatabase: session_usage', () => {
  test('recordSessionRequest counts requests per (session, account)', () => {
    expect(db.recordSessionRequest('ses-1', 'acc-1')).toBe(1)
    expect(db.recordSessionRequest('ses-1', 'acc-1')).toBe(2)
    expect(db.recordSessionRequest('ses-2', 'acc-1')).toBe(1)
    expect(db.getSessionUsage('ses-1')?.requests).toBe(2)
    expect(db.getSessionUsage('ses-2')?.requests).toBe(1)
  })

  test('a session served by two accounts keeps counts separate but sums the total', () => {
    db.recordSessionRequest('ses-r', 'acc-1')
    db.recordSessionRequest('ses-r', 'acc-1')
    db.recordSessionRequest('ses-r', 'acc-2')
    const usage = db.getSessionUsage('ses-r')
    expect(usage?.requests).toBe(3)
    expect(usage?.accounts).toHaveLength(2)
    const byId = new Map(usage!.accounts.map((a) => [a.accountId, a.requests]))
    expect(byId.get('acc-1')).toBe(2)
    expect(byId.get('acc-2')).toBe(1)
  })

  test('addMeteredCredits books one response on its own session and account only', () => {
    db.recordSessionRequest('ses-m', 'acc-1')
    db.recordSessionRequest('ses-m', 'acc-2')
    db.recordSessionRequest('ses-other', 'acc-1')
    db.addMeteredCredits('ses-m', 'acc-1', 1.25)
    db.addMeteredCredits('ses-m', 'acc-1', 0.75)
    const usage = db.getSessionUsage('ses-m')
    const byId = new Map(usage!.accounts.map((a) => [a.accountId, a.estCredits]))
    expect(byId.get('acc-1')).toBeCloseTo(2, 10)
    expect(byId.get('acc-2')).toBe(0)
    expect(db.getSessionUsage('ses-other')?.estCredits).toBe(0)
  })

  test('addMeteredCredits ignores zero, negative and non-numeric credits', () => {
    db.recordSessionRequest('ses-x', 'acc-1')
    db.addMeteredCredits('ses-x', 'acc-1', 0)
    db.addMeteredCredits('ses-x', 'acc-1', -5)
    db.addMeteredCredits('ses-x', 'acc-1', Number.NaN)
    expect(db.getSessionUsage('ses-x')?.estCredits).toBe(0)
  })

  test('addMeteredCredits creates no row for a session whose request was never recorded', () => {
    db.addMeteredCredits('ghost', 'acc-1', 3)
    expect(db.getSessionUsage('ghost')).toBeUndefined()
  })

  test('two instances sharing one db book a spend exactly once', () => {
    // The regression: each project instance computed its own account delta and
    // apportioned it into the shared db, so N syncing instances booked a spend
    // N times. Now only the instance that served a response books its metering.
    const second = new KiroDatabase(dbPath)
    try {
      db.recordSessionRequest('shared', 'acc-1') // instance A serves a request
      second.recordSessionRequest('shared', 'acc-1') // instance B serves another
      db.addMeteredCredits('shared', 'acc-1', 10) // A's response metered 10
      second.addMeteredCredits('shared', 'acc-1', 4) // B's response metered 4
      const burn = db.getBurnTotals(7 * 24 * 60 * 60 * 1000).find((b) => b.accountId === 'acc-1')
      expect(burn?.credits).toBeCloseTo(14, 10)
      expect(burn?.requests).toBe(2)
    } finally {
      second.close()
    }
  })

  test('getBurnTotals counts every request but only credits from sessions begun after metering', () => {
    db.recordSessionRequest('pre', 'acc-1')
    db.recordSessionRequest('pre', 'acc-1')
    db.addMeteredCredits('pre', 'acc-1', 50)
    const preStart = db.getSessionUsage('pre')!.firstUsed
    const measuredSince = preStart + 1
    const window = 7 * 24 * 60 * 60 * 1000
    const now = preStart + 1000

    const split = db.getBurnTotals(window, now, measuredSince).find((b) => b.accountId === 'acc-1')!
    // Requests never depended on how credits were booked: all of them count.
    expect(split.requests).toBe(2)
    // The pre-metering session's credits are left out, not mixed in.
    expect(split.credits).toBe(0)
    expect(split.measuredEarliestUsed).toBeUndefined()

    // With no cutoff every row's credits count, as before metering existed.
    const all = db.getBurnTotals(window, now).find((b) => b.accountId === 'acc-1')!
    expect(all.credits).toBe(50)
    expect(all.measuredEarliestUsed).toBe(preStart)
  })

  test('getCounterDeltas sums counter increases within the window, across a period reset', () => {
    const t0 = 1_800_000_000_000
    const day = 24 * 60 * 60 * 1000
    db.recordUsageReading('acc-1', 100, t0 - 9 * day) // before the window: pruned or ignored
    db.recordUsageReading('acc-1', 4900, t0 - 6 * day)
    db.recordUsageReading('acc-1', 4900, t0 - 5 * day) // unchanged: not stored
    db.recordUsageReading('acc-1', 5000, t0 - 4 * day) // +100
    db.recordUsageReading('acc-1', 20, t0 - 3 * day) // period reset: no negative spend
    db.recordUsageReading('acc-1', 70, t0 - 1 * day) // +50
    db.recordUsageReading('acc-2', 7, t0 - 2 * day) // a single reading: no movement yet

    const d = db.getCounterDeltas(7 * day, t0)
    expect(d.get('acc-1')).toEqual({ delta: 150, since: t0 - 6 * day })
    expect(d.get('acc-2')).toEqual({ delta: 0, since: t0 - 2 * day })
  })

  test('saveQuotaInfo keeps a stored field that a later sync omits', () => {
    db.saveQuotaInfo('acc-q', {
      resetAt: 1796083200000,
      plan: 'KIRO POWER',
      overageStatus: 'DISABLED'
    })
    // A param combination that returns no nextDateReset, and a plan change.
    db.saveQuotaInfo('acc-q', { resetAt: undefined, plan: 'KIRO PRO' })
    expect(db.getQuotaInfo().get('acc-q')).toEqual({
      resetAt: 1796083200000,
      plan: 'KIRO PRO',
      overageStatus: 'DISABLED'
    })
  })

  test('saveQuotaInfo survives a reopen of the db', () => {
    db.saveQuotaInfo('acc-q2', { resetAt: 1796083200000 })
    db.close()
    db = new KiroDatabase(dbPath)
    expect(db.getQuotaInfo().get('acc-q2')?.resetAt).toBe(1796083200000)
  })

  test('recordUsageReading prunes readings older than the retention', () => {
    const t0 = 1_800_000_000_000
    const day = 24 * 60 * 60 * 1000
    db.recordUsageReading('acc-1', 1, t0 - 10 * day)
    db.recordUsageReading('acc-1', 2, t0)
    expect(db.getCounterDeltas(30 * day, t0).get('acc-1')).toEqual({ delta: 0, since: t0 })
  })

  test('metered_since is set once and survives a reopen', async () => {
    const first = db.getMeteredSince()
    expect(typeof first).toBe('number')
    expect(first!).toBeLessThanOrEqual(Date.now())
    db.close()
    await new Promise((r) => setTimeout(r, 5))
    db = new KiroDatabase(dbPath)
    expect(db.getMeteredSince()).toBe(first!)
  })

  test('getRecentSessionUsage returns newest first with metadata, one row per session', () => {
    db.recordSessionRequest('ses-old', 'acc-1', { title: 'Old', directory: '/a' })
    db.recordSessionRequest('ses-new', 'acc-1', { title: 'New', directory: '/b' })
    db.recordSessionRequest('ses-new', 'acc-2', { title: 'New', directory: '/b' })
    const recent = db.getRecentSessionUsage(10)
    expect(recent.filter((r) => r.sessionId === 'ses-new')).toHaveLength(1)
    expect(recent[0]?.sessionId).toBe('ses-new')
    expect(recent[0]?.title).toBe('New')
    expect(recent[0]?.directory).toBe('/b')
    expect(recent[0]?.accounts).toHaveLength(2)
  })

  test('getBurnTotals sums est_credits per account across every session, not the display page', () => {
    for (let i = 0; i < 30; i++) {
      db.recordSessionRequest(`burn-${i}`, 'acc-1')
      db.addMeteredCredits(`burn-${i}`, 'acc-1', 2) // 60 credits over 30 sessions
    }
    const totals = db.getBurnTotals(7 * 24 * 60 * 60 * 1000)
    const acc1 = totals.find((t) => t.accountId === 'acc-1')
    // The recent-session page caps at 20, but the burn total covers all 30.
    expect(acc1?.credits).toBeCloseTo(60, 5)
  })

  test('getBurnTotals keeps accounts separate and reports the earliest activity', () => {
    const now = Date.now()
    db.recordSessionRequest('burn-a', 'acc-1')
    db.recordSessionRequest('burn-b', 'acc-2')
    db.addMeteredCredits('burn-a', 'acc-1', 10)
    db.addMeteredCredits('burn-b', 'acc-2', 25)
    const totals = db.getBurnTotals(7 * 24 * 60 * 60 * 1000, now)
    const byId = new Map(totals.map((t) => [t.accountId, t]))
    expect(byId.get('acc-1')?.credits).toBeCloseTo(10, 5)
    expect(byId.get('acc-2')?.credits).toBeCloseTo(25, 5)
    // earliestUsed is real activity, so the panel's credits/day divisor is the
    // measured span rather than a capped page.
    expect(byId.get('acc-1')!.earliestUsed).toBeLessThanOrEqual(now)
  })

  test('getBurnTotals sums the exact request count per account over the window', () => {
    db.recordSessionRequest('r1', 'acc-1')
    db.recordSessionRequest('r1', 'acc-1') // same session, +1 request
    db.recordSessionRequest('r2', 'acc-1')
    db.recordSessionRequest('r3', 'acc-2')
    const totals = db.getBurnTotals(7 * 24 * 60 * 60 * 1000)
    const byId = new Map(totals.map((t) => [t.accountId, t]))
    expect(byId.get('acc-1')?.requests).toBe(3)
    expect(byId.get('acc-2')?.requests).toBe(1)
  })

  test('getSessionsTotal counts distinct sessions in the window, not rows', () => {
    db.recordSessionRequest('s1', 'acc-1')
    db.recordSessionRequest('s1', 'acc-2') // same session across two accounts
    db.recordSessionRequest('s2', 'acc-1')
    expect(db.getSessionsTotal(7 * 24 * 60 * 60 * 1000)).toBe(2)
  })

  test('getSessionsTotal excludes sessions whose last activity predates the window', () => {
    db.recordSessionRequest('old', 'acc-1')
    expect(db.getSessionsTotal(1, Date.now() + 60 * 60 * 1000)).toBe(0)
  })

  test('getBurnTotals excludes sessions whose last activity predates the window', () => {
    db.recordSessionRequest('recent', 'acc-1')
    db.addMeteredCredits('recent', 'acc-1', 5)
    // Evaluate the window as if now were an hour in the future with a 1ms span:
    // the row's last_used sits well before that cutoff, so it must be excluded.
    const totals = db.getBurnTotals(1, Date.now() + 60 * 60 * 1000)
    expect(totals.find((t) => t.accountId === 'acc-1')).toBeUndefined()
  })
})
