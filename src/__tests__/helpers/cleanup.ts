import { rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * bun:sqlite on Windows releases file handles asynchronously after close()
 * (measured: ~100ms for a readonly connection, up to ~1s read-write; an
 * explicit statement close does not speed it up). Deleting the temp directory
 * right after close therefore fails with EBUSY, and a reader opened inside
 * that window can hit a transient lock.
 *
 * Retry rmSync until the handle release lands (poll every 50ms, cap 2.5s) and
 * give up quietly: a cleanup race must never fail an otherwise passing test.
 */
export async function removeDirRobust(dir: string): Promise<void> {
  const deadline = Date.now() + 2500
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      if (Date.now() >= deadline) return
      await new Promise((r) => setTimeout(r, 50))
    }
  }
}

/** Close a database handle (if any) and remove its temp directory. */
export async function closeDbAndRemoveDir(
  db: { close(): void } | null | undefined,
  dir: string
): Promise<void> {
  try {
    db?.close()
  } catch {
    // already closed or unusable — cleanup continues regardless
  }
  await removeDirRobust(dir)
}

/** Small delay for tests that read a file immediately after a writer closes it. */
export async function settle(ms = 150): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

/**
 * OpenCode's auth.json directory for a fake home, mirroring the plugin's own
 * platform resolution (auth-bootstrap.ts getOpenCodeAuthPath): LOCALAPPDATA on
 * Windows, the XDG data dir elsewhere. A fixture that only sets HOME/XDG leaves
 * the plugin reading (and potentially writing) the developer's real auth.json
 * on Windows.
 */
export function hostAuthDir(home: string): string {
  return process.platform === 'win32'
    ? join(home, 'AppData', 'Local', 'opencode')
    : join(home, '.local', 'share', 'opencode')
}
