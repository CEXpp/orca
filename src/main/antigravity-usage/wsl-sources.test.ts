import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import Database from '../sqlite/sync-database'
import { readWslDatabase } from './wsl-database'
import { readConversationDatabase } from './conversation-database'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import { wslGeminiHomes } from './wsl-sources'

it('admits a custom Gemini root only for a running distro and preserves Linux path case', () => {
  const homes = ['\\\\wsl.localhost\\Ubuntu\\home\\alice']
  const roots = wslGeminiHomes(homes, '//wsl$/UBUNTU/home/alice/Custom Gemini/')
  expect(roots.map((path) => parseWslUncPath(path)?.linuxPath)).toEqual([
    '/home/alice/.gemini',
    '/home/alice/Custom Gemini'
  ])
  const extended = '//?/UNC/wsl.localhost/Ubuntu/home/alice/Custom Gemini'
  expect(wslGeminiHomes(homes, extended)).toEqual(roots)
  expect(wslGeminiHomes([], extended)).toEqual([])
  expect(wslGeminiHomes(homes, '//wsl$/Debian/elsewhere')).toEqual([
    '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.gemini'
  ])
})

it('reads the committed WAL with its database and refuses an active rollback journal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-agy-wal-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'conversation.db')
  const db = new Database(path)
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); INSERT INTO steps VALUES(1,X'4a0510285a0161')"
    )
    const data = await readWslDatabase(path, readConversationDatabase)
    expect(data.calls).toMatchObject([{ primary: { responseId: 'a', inputTokens: 40 } }])
    writeFileSync(`${path}-journal`, 'active')
    await expect(readWslDatabase(path, readConversationDatabase)).rejects.toThrow('not ready')
  } finally {
    db.close()
  }
})
