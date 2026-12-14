import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isMissingTranscriptPathError } from '../ai-vault/discovery/session-path-absence'
import {
  openTranscriptReadStream,
  wslGatedLstat
} from '../native-chat/transcript-filesystem/wsl-transcript-fs-access'

async function stamp(path: string, signal?: AbortSignal) {
  const file = async (suffix: string) => {
    const stat = await wslGatedLstat(path + suffix, 'scan', signal).catch((error: unknown) => {
      signal?.throwIfAborted()
      if (suffix && isMissingTranscriptPathError(error)) {
        return null
      }
      throw error
    })
    if (!stat) {
      return null
    }
    if (!stat.isFile()) {
      throw new Error('Expected a regular Antigravity database file')
    }
    return { size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs, ino: stat.ino }
  }
  const main = await file('')
  const wal = await file('-wal')
  if (!main?.size || (await file('-journal'))?.size) {
    throw new Error('Antigravity database not ready')
  }
  return { main, wal }
}

// SQLite locks do not cross the WSL share reliably. Read a stable database/WAL pair locally.
export async function readWslDatabase<T>(
  path: string,
  read: (path: string) => T,
  signal?: AbortSignal
): Promise<T> {
  const before = await stamp(path, signal)
  const dir = await mkdtemp(join(tmpdir(), 'orca-agy-'))
  const local = join(dir, 'conversation.db')
  try {
    for (const [suffix, size] of [
      ['', before.main.size],
      ['-wal', before.wal?.size]
    ] as const) {
      if (!size) {
        continue
      }
      const source = openTranscriptReadStream(path + suffix, { end: size - 1 }, 'scan', signal)
      const target = createWriteStream(local + suffix, { flags: 'wx', mode: 0o600 })
      await pipeline(source, target, { signal })
      if (target.bytesWritten !== size) {
        throw new Error('Incomplete Antigravity database read')
      }
    }
    if (JSON.stringify(before) !== JSON.stringify(await stamp(path, signal))) {
      throw new Error('Antigravity database changed during read')
    }
    signal?.throwIfAborted()
    return read(local)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 })
  }
}
