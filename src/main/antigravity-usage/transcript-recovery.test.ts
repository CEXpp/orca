import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import Database from '../sqlite/sync-database'
import { readUsageSourceCache, writeUsageSourceCache } from '../usage/cache/usage-source-cache-file'
import * as transcriptFs from '../native-chat/transcript-filesystem/wsl-transcript-fs-access'
import { USAGE_SCAN_CHECKPOINT_INTERVAL_MS } from '../usage/source-input/usage-scan-pacing'
import {
  getDefaultAntigravityUsageState,
  normalizeAntigravityUsageState
} from './persisted-state-normalization'
import { scanAntigravityUsage, type CachedConversation } from './scanner'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orca-agy-recovery-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const logs = join(root, 'brain', 'session', '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  const scan = (previous: CachedConversation[] = [], roots = [root]) =>
    scanAntigravityUsage(
      { roots, listedSlotParents: new Set() },
      [],
      previous,
      () => {},
      async () => {}
    )
  return { root, logs, file: join(logs, 'transcript.jsonl'), scan }
}

const first =
  '{"created_at":"2024-01-01T12:00:00Z","type":"PLANNER_RESPONSE","source":"MODEL","step_index":1,"input_tokens":10}'
const second =
  '{"created_at":"2024-01-01T12:00:00Z","type":"PLANNER_RESPONSE","source":"MODEL","step_index":2,"input_tokens":20}'

it('keeps supported transcript days through a report reload', async () => {
  const { file, scan } = fixture()
  const dated = first.replace('2024-01-01T12:00:00Z', '0999-01-01T12:00:00')
  const undated = second.replace('2024', '+010000')
  writeFileSync(file, `${dated}\n${undated}`)
  const { sessions, dailyAggregates, coverage, reportTimeZone } = await scan()
  expect(coverage.undated).toBe(1)
  const restored = normalizeAntigravityUsageState({
    ...getDefaultAntigravityUsageState(),
    reportTimeZone,
    sessions,
    dailyAggregates
  })
  expect(restored.sessions).toMatchObject([{ day: '0999-01-01', totalTokens: 10 }])
})

it('discards zero-token offline readings without blocking other history', async () => {
  const { file, scan } = fixture()
  writeFileSync(file, first)
  const source = (await scan()).sources[0]!
  const call = source.calls[0]!
  const zero = { ...call.primary!, inputTokens: 0 }
  const offline = { ...source, root: 'offline' }
  const restored = await scan([
    { ...offline, id: 'a', path: 'a', calls: [{ ...call, primary: zero }] },
    { ...offline, id: 'b', path: 'b', calls: [{ ...call, primary: null, attempts: [zero] }] }
  ])
  expect(restored.sessions).toMatchObject([{ sessionId: 'session', totalTokens: 10 }])
})

it('keeps the last complete transcript across an interrupted rewrite', async () => {
  const { file, logs, scan } = fixture()
  writeFileSync(file, `${first}\n${second}`)
  utimesSync(file, 2, 2)
  const initial = await scan()
  expect(initial.sessions[0]?.totalTokens).toBe(30)
  writeFileSync(file, `${first}\n${second.slice(0, -1)}`)
  utimesSync(file, 2.5, 2.5)
  const partial = await scan()
  const offline = await scan(partial.sources, [])
  expect(offline.sessions[0]?.totalTokens).toBe(10)
  expect(offline.incomplete).toBe(true)
  expect((await scan(initial.sources, [])).incomplete).toBe(false)
  const interrupted = await scan(initial.sources)
  expect(interrupted.sessions[0]?.totalTokens).toBe(30)
  expect((await scan(interrupted.sources, [])).incomplete).toBe(true)
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  const backup = join(chunks, '1.jsonl')
  writeFileSync(backup, second)
  utimesSync(backup, 1, 1)
  const prefix = await scan()
  expect(prefix.incomplete).toBe(true)
  expect(prefix.sessions[0]?.totalTokens).toBe(10)
  expect((await scan(interrupted.sources)).sessions[0]?.totalTokens).toBe(30)
  utimesSync(backup, 3, 3)
  const recovered = await scan(interrupted.sources)
  expect(recovered.sessions[0]?.totalTokens).toBe(20)
  writeFileSync(backup, '')
  utimesSync(backup, 4, 4)
  const empty = await scan(interrupted.sources)
  expect(empty.incomplete).toBe(true)
  expect(empty.sessions[0]?.totalTokens).toBe(30)
  const emptiedChunks = await scan(recovered.sources)
  expect(emptiedChunks.incomplete).toBe(true)
  expect(emptiedChunks.sessions[0]?.totalTokens).toBe(20)
  writeFileSync(backup, second)
  writeFileSync(file, first)
  const restored = await scan(emptiedChunks.sources)
  expect(restored.sessions[0]?.totalTokens).toBe(10)
  writeFileSync(file, '')
  const cleared = await scan(restored.sources)
  expect(cleared.incomplete).toBe(false)
  expect(cleared.sessions).toEqual([])
})

it('retains a fallback chunk series on I/O failure and releases it on confirmed removal', async () => {
  const { file, logs, scan } = fixture()
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  writeFileSync(file, '{')
  writeFileSync(join(chunks, '1.jsonl'), first)
  const initial = await scan()
  expect(initial.sessions[0]?.totalTokens).toBe(10)
  const list = transcriptFs.wslGatedReaddir
  const fault = vi
    .spyOn(transcriptFs, 'wslGatedReaddir')
    .mockImplementation(async (path, ...args) => {
      if (path === chunks) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' })
      }
      return list(path, ...args)
    })
  const failed = await scan(initial.sources).finally(() => fault.mockRestore())
  expect(failed.incomplete).toBe(true)
  expect(failed.sessions[0]?.totalTokens).toBe(10)
  rmSync(join(chunks, '1.jsonl'))
  expect((await scan(failed.sources)).sessions).toEqual([])
})

it('takes the final measurement for a response within a single transcript', async () => {
  const { file, scan } = fixture()
  const row = {
    created_at: '2024-01-01T12:00:00Z',
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    status: 'DONE',
    response_id: 'r',
    step_index: 1
  }
  writeFileSync(
    file,
    [20, 30].map((output_tokens) => JSON.stringify({ ...row, output_tokens })).join('\n')
  )
  expect((await scan()).sessions).toMatchObject([{ totalTokens: 30, eventCount: 1 }])
})

it('retains a chunk series if an enumerated member disappears before it can be opened', async () => {
  const { logs, scan } = fixture()
  const dir = join(logs, 'chunks', 'transcript')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '1.jsonl'), `${first}\n`)
  const member = join(dir, '2.jsonl')
  writeFileSync(member, second)
  const initial = await scan()
  writeFileSync(member, `${second}\n`)
  const stat = transcriptFs.wslGatedLstat
  const fault = vi
    .spyOn(transcriptFs, 'wslGatedLstat')
    .mockImplementation(async (path, ...args) => {
      if (path === member) {
        throw Object.assign(new Error('replaced'), { code: 'ENOENT' })
      }
      return stat(path, ...args)
    })
  const raced = await scan(initial.sources).finally(() => fault.mockRestore())
  expect(raced.incomplete).toBe(true)
  expect(raced.sessions[0]?.totalTokens).toBe(30)
  expect((await scan(raced.sources)).incomplete).toBe(false)
})

it('keeps unavailable workspace metadata retryable while retaining metered events', async () => {
  const { root, file, scan } = fixture()
  writeFileSync(file, first)
  const directory = join(root, 'conversations')
  mkdirSync(directory)
  expect((await scan()).incomplete).toBe(false)
  const meta = join(directory, 'session.meta')
  writeFileSync(meta, JSON.stringify({ cwd: root }))
  const stat = transcriptFs.wslGatedLstat
  const fault = vi
    .spyOn(transcriptFs, 'wslGatedLstat')
    .mockImplementation(async (path, ...args) => {
      if (path === meta) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' })
      }
      return stat(path, ...args)
    })
  const result = await scan().finally(() => fault.mockRestore())
  expect(result.incomplete).toBe(true)
  expect(result.sessions).toMatchObject([{ totalTokens: 10 }])
  const recovered = await scan(result.sources)
  expect(recovered.incomplete).toBe(false)
  expect(recovered.sources[0]?.cwd).toBeTruthy()
  writeFileSync(meta, '{')
  const malformed = await scan(recovered.sources)
  expect(malformed.incomplete).toBe(true)
  expect(malformed.sources[0]?.cwd).toBe(recovered.sources[0]?.cwd)
  writeFileSync(meta, '{}')
  const unscoped = await scan(malformed.sources)
  expect(unscoped.incomplete).toBe(false)
  expect(unscoped.sources[0]?.cwd).toBeNull()
})

it('recovers an unread chunk fallback offline after another session checkpoints', async () => {
  const { root, file, logs, scan } = fixture()
  writeFileSync(file, '{')
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  writeFileSync(join(chunks, '1.jsonl'), `${first}\n${second}`)
  const previous = await scan()
  const earlier = fixture()
  const otherLogs = join(earlier.root, 'brain', 'other', '.system_generated', 'logs')
  mkdirSync(otherLogs, { recursive: true })
  writeFileSync(join(otherLogs, 'transcript.jsonl'), first)
  let checkpoint: CachedConversation[] = []
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
  const interrupted = scanAntigravityUsage(
    { roots: [earlier.root, root], listedSlotParents: new Set() },
    [],
    previous.sources,
    () => clock.mockReturnValue(USAGE_SCAN_CHECKPOINT_INTERVAL_MS),
    async (sources) => {
      checkpoint = sources
      throw new Error('interrupted')
    }
  )
  await expect(interrupted.finally(() => clock.mockRestore())).rejects.toThrow('interrupted')
  const recovered = await scanAntigravityUsage(
    { roots: [], listedSlotParents: new Set() },
    [],
    checkpoint,
    () => {},
    async () => {}
  )
  expect(recovered.sessions.map((session) => session.totalTokens).sort((a, b) => a - b)).toEqual([
    10, 30
  ])
})

it('requires the chunks to cover the observed revision even if the primary cannot be decoded', async () => {
  const { file, logs, scan } = fixture()
  writeFileSync(file, `${first}\n${second}`)
  utimesSync(file, 2, 2)
  const initial = await scan()
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  const backup = join(chunks, '1.jsonl')
  writeFileSync(backup, second)
  utimesSync(backup, 3, 3)
  writeFileSync(file, '{')
  utimesSync(file, 4, 4)
  const failed = await scan(initial.sources)
  expect(failed.incomplete).toBe(true)
  expect(failed.sessions).toMatchObject([{ totalTokens: 30 }])
  utimesSync(backup, 4, 4)
  const recovered = await scan(failed.sources)
  expect(recovered.incomplete).toBe(false)
  expect(recovered.sessions).toMatchObject([{ totalTokens: 20 }])
})

it('matches a legacy opening prompt only when the history identifies one workspace', async () => {
  const { root, scan } = fixture()
  const home = join(root, 'antigravity-cli')
  const logs = join(home, 'brain', 'session', '.system_generated', 'logs', 'chunks', 'transcript')
  mkdirSync(logs, { recursive: true })
  const timestamp = '2024-01-01T12:00:00Z'
  const prompt = {
    type: 'USER_INPUT',
    source: 'USER',
    content: 'find my bug',
    created_at: timestamp
  }
  writeFileSync(join(logs, '1.jsonl'), `${JSON.stringify(prompt)}\n${first}`)
  const history = join(home, 'history.jsonl')
  const entry = { display: prompt.content, timestamp, workspace: join(root, 'project') }
  const resolve = async (rows: (typeof entry & { conversationId?: string })[]) => {
    writeFileSync(history, rows.map((row) => JSON.stringify(row)).join('\n'))
    return (await scan([], [home])).sources[0]?.cwd
  }
  const other = { ...entry, workspace: join(root, 'other') }
  expect(await resolve([entry])).toBe(entry.workspace)
  expect(await resolve([entry, other])).toBeNull()
  expect(await resolve([entry, { ...other, conversationId: 'session' }])).toBe(other.workspace)
})

it('keeps the last good chunk snapshot through a newer broken primary and offline reload', async () => {
  const { root, file, logs, scan } = fixture()
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  const member = join(chunks, '1.jsonl')
  writeFileSync(file, '{')
  utimesSync(file, 2, 2)
  writeFileSync(member, first.replace('"input_tokens":10', '"input_tokens":40'))
  utimesSync(member, 3, 3)
  const ref = {
    path: join(root, 'sources.json'),
    schemaVersion: getDefaultAntigravityUsageState().schemaVersion,
    worktreeFingerprint: null
  }
  const initial = await scan()
  expect(initial.incomplete).toBe(false)
  await writeUsageSourceCache(ref, initial.sources)
  utimesSync(file, 4, 4)
  const failed = await scan(await readUsageSourceCache<CachedConversation>(ref))
  expect(failed.incomplete).toBe(true)
  await writeUsageSourceCache(ref, failed.sources)
  const restored = await readUsageSourceCache<CachedConversation>(ref)
  const offline = await scan(restored, [])
  expect(offline.incomplete).toBe(true)
  expect(offline.sessions).toMatchObject([{ totalTokens: 40 }])
  expect((await scan()).sessions).toEqual([])
  rmSync(member)
  expect((await scan(restored)).sources).toEqual([])
})

it('uses the selected chunks across a split prompt only when the session has no explicit directory', async () => {
  const { root, scan } = fixture()
  const home = join(root, 'antigravity-cli')
  const logs = join(home, 'brain', 'session', '.system_generated', 'logs')
  const chunks = join(logs, 'chunks', 'transcript')
  mkdirSync(chunks, { recursive: true })
  const timestamp = '2024-01-01T12:00:00Z'
  const display = 'fix \u9519\u8bef'
  const prompt = JSON.stringify({
    type: 'USER_INPUT',
    source: 'USER',
    content: display,
    created_at: timestamp
  })
  const data = Buffer.from(`${prompt}\n${first}`)
  const split = data.indexOf('\u9519') + 1
  const workspace = join(root, 'inferred')
  writeFileSync(join(home, 'history.jsonl'), JSON.stringify({ timestamp, display, workspace }))
  const main = join(logs, 'transcript.jsonl')
  writeFileSync(main, '{')
  utimesSync(main, 1, 1)
  writeFileSync(join(chunks, '2.jsonl'), data.subarray(0, split))
  writeFileSync(join(chunks, '10.jsonl'), data.subarray(split))
  const inferred = await scan([], [home])
  expect(inferred.sources).toMatchObject([{ cwd: workspace }])
  const cwd = join(root, 'explicit')
  mkdirSync(join(home, 'conversations'))
  writeFileSync(join(home, 'conversations', 'session.meta'), JSON.stringify({ cwd }))
  expect((await scan(inferred.sources, [home])).sources).toMatchObject([{ cwd }])
})

it('avoids inferring a database workspace from broken or conflicting sibling logs while keeping single-log inference', async () => {
  const { root, scan } = fixture()
  const projectA = join(root, 'ProjectA')
  const projectB = join(root, 'ProjectB')
  const projectC = join(root, 'ProjectC')
  mkdirSync(projectA)
  mkdirSync(projectB)
  mkdirSync(projectC)
  const timestamp = '2024-01-01T12:00:00Z'
  const userLine = (content: string) =>
    JSON.stringify({ type: 'USER_INPUT', source: 'USER', content, created_at: timestamp })
  const modelLine = (id: string, tokens: number) =>
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      response_id: id,
      created_at: timestamp,
      input_tokens: tokens,
      status: 'DONE'
    })
  const writeDb = (home: string) => {
    const conversations = join(home, 'conversations')
    mkdirSync(conversations, { recursive: true })
    const db = new Database(join(conversations, 'session.db'))
    try {
      db.exec(`
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
        INSERT INTO steps VALUES (1, X'42060880a4d7ac064a0510285a0161');
      `)
    } finally {
      db.close()
    }
  }

  // 1. Broken primary log pointing to A + newer complete chunk pointing to B.
  const brokenHome = join(root, 'broken', 'antigravity-cli')
  const brokenLogs = join(brokenHome, 'brain', 'session', '.system_generated', 'logs')
  const brokenChunks = join(brokenLogs, 'chunks', 'transcript')
  mkdirSync(brokenChunks, { recursive: true })
  writeFileSync(
    join(brokenHome, 'history.jsonl'),
    [
      { timestamp, display: 'prompt-a', workspace: projectA },
      { timestamp, display: 'prompt-b', workspace: projectB }
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')
  )
  writeFileSync(join(brokenLogs, 'transcript.jsonl'), `${userLine('prompt-a')}\n{`)
  utimesSync(join(brokenLogs, 'transcript.jsonl'), 100, 100)
  writeFileSync(join(brokenChunks, '2.jsonl'), `${userLine('prompt-b')}\n${modelLine('a', 40)}`)
  utimesSync(join(brokenChunks, '2.jsonl'), 200, 200)
  expect((await scan([], [brokenHome])).sources).toMatchObject([{ cwd: projectB }])
  writeDb(brokenHome)
  const brokenWithDb = await scan([], [brokenHome])
  expect(brokenWithDb.sessions).toMatchObject([{ totalTokens: 40 }])
  expect(brokenWithDb.sources).toMatchObject([{ database: true, cwd: null }])

  // 2. Short transcript_full pointing to A + fuller transcript pointing to B.
  const splitHome = join(root, 'split', 'antigravity-cli')
  const splitLogs = join(splitHome, 'brain', 'session', '.system_generated', 'logs')
  mkdirSync(splitLogs, { recursive: true })
  writeFileSync(
    join(splitHome, 'history.jsonl'),
    [
      { timestamp, display: 'prompt-a', workspace: projectA },
      { timestamp, display: 'prompt-b', workspace: projectB }
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')
  )
  writeFileSync(
    join(splitLogs, 'transcript_full.jsonl'),
    `${userLine('prompt-a')}\n${modelLine('a', 1)}`
  )
  writeFileSync(
    join(splitLogs, 'transcript.jsonl'),
    `${userLine('prompt-b')}\n${modelLine('a', 40)}\n${modelLine('b', 20)}`
  )
  writeDb(splitHome)
  const splitWithDb = await scan([], [splitHome])
  expect(splitWithDb.sources).toMatchObject([{ database: true, cwd: null }])

  // Explicit .meta still wins over conflicting sibling logs.
  writeFileSync(join(splitHome, 'conversations', 'session.meta'), JSON.stringify({ cwd: projectC }))
  expect((await scan(splitWithDb.sources, [splitHome])).sources).toMatchObject([
    { database: true, cwd: projectC }
  ])

  // 3. Single valid sibling log still infers the database workspace.
  const singleHome = join(root, 'single', 'antigravity-cli')
  const singleLogs = join(singleHome, 'brain', 'session', '.system_generated', 'logs')
  mkdirSync(singleLogs, { recursive: true })
  writeFileSync(
    join(singleHome, 'history.jsonl'),
    JSON.stringify({ timestamp, display: 'prompt-a', workspace: projectA })
  )
  writeFileSync(
    join(singleLogs, 'transcript.jsonl'),
    `${userLine('prompt-a')}\n${modelLine('a', 40)}`
  )
  writeDb(singleHome)
  expect((await scan([], [singleHome])).sources).toMatchObject([{ database: true, cwd: projectA }])
})
