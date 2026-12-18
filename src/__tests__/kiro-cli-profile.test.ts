import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir: string
let dbPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kiro-profile-test-'))
  dbPath = join(dir, 'data.sqlite3')
})

// bun:sqlite on Windows releases file handles asynchronously after close()
// (measured: ~100ms for a readonly connection, up to ~1s read-write). A reader
// opened right after a close can hit a transient lock, and rmSync right after
// close fails with EBUSY — both showed up as flaky failures and cleanup errors.
async function settle(ms = 150): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

async function rmDirRobust(): Promise<void> {
  for (const wait of [0, 100, 300, 1000]) {
    if (wait > 0) await settle(wait)
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      // EBUSY: handle release still in flight — retry, then give up quietly.
      // A cleanup race must not fail an otherwise passing test.
    }
  }
}

afterEach(async () => {
  await rmDirRobust()
})

describe('readActiveProfileArnFromKiroCli', () => {
  test('returns undefined when DB file does not exist', async () => {
    process.env.KIROCLI_DB_PATH = join(dir, 'nonexistent.sqlite3')
    const { readActiveProfileArnFromKiroCli } = await import('../plugin/sync/kiro-cli-profile.js')
    expect(readActiveProfileArnFromKiroCli()).toBeUndefined()
    delete process.env.KIROCLI_DB_PATH
  })

  test('returns profileArn from state table', async () => {
    process.env.KIROCLI_DB_PATH = dbPath
    const db = new Database(dbPath)
    db.run('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)')
    db.run('INSERT INTO state (key, value) VALUES (?, ?)', [
      'api.codewhisperer.profile',
      JSON.stringify({ arn: 'arn:aws:codewhisperer:eu-central-1:123:profile/ABC' })
    ])
    db.close()
    await settle() // let Windows release the handle before the reader opens it

    const { readActiveProfileArnFromKiroCli } = await import('../plugin/sync/kiro-cli-profile.js')
    const result = readActiveProfileArnFromKiroCli()
    expect(result).toBe('arn:aws:codewhisperer:eu-central-1:123:profile/ABC')
    delete process.env.KIROCLI_DB_PATH
  })

  test('returns undefined when row is missing', async () => {
    process.env.KIROCLI_DB_PATH = dbPath
    const db = new Database(dbPath)
    db.run('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)')
    db.close()
    await settle()

    const { readActiveProfileArnFromKiroCli } = await import('../plugin/sync/kiro-cli-profile.js')
    expect(readActiveProfileArnFromKiroCli()).toBeUndefined()
    delete process.env.KIROCLI_DB_PATH
  })

  test('returns undefined when JSON has no arn field', async () => {
    process.env.KIROCLI_DB_PATH = dbPath
    const db = new Database(dbPath)
    db.run('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)')
    db.run('INSERT INTO state (key, value) VALUES (?, ?)', [
      'api.codewhisperer.profile',
      JSON.stringify({ other: 'field' })
    ])
    db.close()
    await settle()

    const { readActiveProfileArnFromKiroCli } = await import('../plugin/sync/kiro-cli-profile.js')
    expect(readActiveProfileArnFromKiroCli()).toBeUndefined()
    delete process.env.KIROCLI_DB_PATH
  })
})
