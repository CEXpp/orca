import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import Database from '../sqlite/sync-database'
import type { MeasuredCall } from './measured-calls'
import { scanAntigravityUsage, type CachedConversation } from './scanner'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-antigravity-scan-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function log(root: string, name: string, entries: [number, number][]) {
  const path = join(root, 'brain', 'session', '.system_generated', 'logs', name)
  mkdirSync(dirname(path), { recursive: true })
  const rows = entries
    .map(([index, tokens]) =>
      JSON.stringify({
        type: index === 1 ? 'PLANNER_RESPONSE' : 'CHECKPOINT',
        source: index === 1 ? 'MODEL' : 'SYSTEM',
        status: 'DONE',
        step_index: index,
        created_at: '2024-01-01T00:00:00Z',
        input_tokens: tokens
      })
    )
    .join('\n')
  writeFileSync(path, `${rows}\n`)
  return path
}

function scan(
  roots: string[],
  previous: CachedConversation[] = [],
  listedSlotParents = new Set<string>()
) {
  return scanAntigravityUsage(
    { roots, listedSlotParents },
    [],
    previous,
    () => {},
    async () => {}
  )
}

function timedDatabase(path: string) {
  const db = new Database(path)
  db.exec(
    "CREATE TABLE trajectory_metadata_blob(data BLOB); INSERT INTO trajectory_metadata_blob VALUES (X'120608c0d2caac06')"
  )
  return db
}

it('selects one source for the whole session and flags a cold fallback during a failed database read', async () => {
  const root = fixture()
  const path = join(root, 'conversations', 'session.db')
  mkdirSync(dirname(path))
  const db = timedDatabase(path)
  try {
    db.exec('CREATE TABLE steps(idx INTEGER, metadata BLOB)')
    // Input=40, response ID="a", step time=2025; compact JSONL omits the ID and uses the earlier creation time.
    db.prepare('INSERT INTO steps VALUES (1, ?)').run(
      Buffer.from([10, 6, 8, 128, 139, 210, 187, 6, 74, 5, 16, 40, 90, 1, 97])
    )
  } finally {
    db.close()
  }
  log(root, 'transcript_full.jsonl', [
    [1, 40],
    [2, 7]
  ])
  log(root, 'chunks/transcript/1.jsonl', [[1, 40]])
  log(root, 'chunks/transcript/2.jsonl', [[2, 7]])
  const first = await scan([root])
  const tokens = (result: typeof first) => result.sessions.map((session) => session.totalTokens)
  expect(tokens(first)).toEqual([40])
  expect(first.sources).toHaveLength(1)
  expect(first.sources.find((source) => source.database)?.calls).toHaveLength(1)
  writeFileSync(path, 'unreadable SQLite fixture')
  const warm = await scan([root], first.sources)
  expect(tokens(warm)).toEqual([40])
  expect(warm.incomplete).toBe(true)
  const cold = await scan([root])
  expect(tokens(cold)).toEqual([47])
  expect(cold.incomplete).toBe(true)
  expect(cold.coverage.logSessions).toBe(1)
})

it('retries malformed metadata without clearing the last readable meter or hiding a valid deletion', async () => {
  const root = fixture()
  const path = join(root, 'conversations', 'session.db')
  mkdirSync(dirname(path))
  const db = timedDatabase(path)
  try {
    db.exec("CREATE TABLE steps(metadata BLOB); INSERT INTO steps VALUES (X'4a021028')")
    let stamp = Date.parse('2024-01-01T00:00:00Z')
    const rescan = (previous: CachedConversation[] = []) => {
      stamp += 2000
      const next = new Date(stamp)
      utimesSync(path, next, next)
      return scan([root], previous)
    }
    const first = await rescan()
    expect(first.sessions[0]?.totalTokens).toBe(40)
    db.exec("UPDATE steps SET metadata = X'4d00000000'")
    const broken = await rescan(first.sources)
    expect(broken.incomplete).toBe(true)
    expect(broken.sessions[0]?.totalTokens).toBe(40)
    db.exec("UPDATE steps SET metadata = X'4a02102f'")
    const repaired = await rescan(broken.sources)
    expect(repaired.sessions[0]?.totalTokens).toBe(47)
    db.exec("UPDATE steps SET metadata = X'0a020801'")
    expect((await rescan(repaired.sources)).sessions).toEqual([])
  } finally {
    db.close()
  }
})

it('keeps chunk-only history while a root is offline and drops files confirmed deleted on reconnect', async () => {
  const root = fixture()
  const file = log(root, 'chunks/transcript/1.jsonl', [[1, 40]])
  log(root, 'chunks/transcript/2.jsonl', [[2, 40]])
  const online = await scan([root])
  expect(online.sessions.map((session) => session.totalTokens)).toEqual([80])
  const offline = await scan([], online.sources)
  expect(offline.sessions).toEqual(online.sessions)
  const removed = await scan([], online.sources, new Set([dirname(root)]))
  expect(removed.sessions).toEqual([])
  expect(removed.sources).toEqual([])
  rmSync(file)
  const reconnected = await scan([root], offline.sources)
  expect(reconnected.sessions.map((session) => session.totalTokens)).toEqual([40])
})

it('keeps the SQLite-only retry when a readable transcript survives a database read failure', async () => {
  const root = fixture()
  const path = join(root, 'conversations', 'session.db')
  mkdirSync(dirname(path))
  const db = timedDatabase(path)
  try {
    db.exec('CREATE TABLE steps(idx INTEGER, metadata BLOB)')
    // Both tables report 4425 tokens for the response and 4000 for its separate retry.
    db.exec(
      "CREATE TABLE gen_metadata(data BLOB); INSERT INTO gen_metadata VALUES (X'0a18220810c9225a0377696e8a010b120910a01f5a046661696c')"
    )
    db.prepare('INSERT INTO steps VALUES (1, ?)').run(
      Buffer.from([
        74, 8, 16, 201, 34, 90, 3, 119, 105, 110, 226, 1, 11, 18, 9, 16, 160, 31, 90, 4, 102, 97,
        105, 108
      ])
    )
  } finally {
    db.close()
  }
  log(root, 'transcript.jsonl', [[1, 4425]])
  const first = await scan([root])
  const sum = (result: typeof first) => result.sessions.map((session) => session.totalTokens)
  expect(sum(first)).toEqual([8425])
  const original = readFileSync(path)
  writeFileSync(path, 'unreadable fixture')
  expect(sum(await scan([root], first.sources))).toEqual([8425])
  log(root, 'transcript.jsonl', [[1, 4500]])
  const changed = await scan([root], first.sources)
  expect(sum(changed)).toEqual([8425])
  expect(sum(await scan([root], changed.sources))).toEqual([8425])
  const offline = await scan([], changed.sources)
  expect(sum(offline)).toEqual([8425])
  writeFileSync(path, original)
  const restored = await scan([root], offline.sources)
  expect(sum(restored)).toEqual([8425])
  expect(sum(await scan([root], restored.sources))).toEqual([8425])
  expect(sum(await scan([root]))).toEqual([8425])
  rmSync(path)
  expect(sum(await scan([root], first.sources))).toEqual([4500])
})

it('keeps one log across duplicate roots and preserves independent responses sharing a step', async () => {
  const a = fixture()
  const b = fixture()
  const path = log(a, 'transcript.jsonl', [[1, 40]])
  const row = {
    created_at: '2024-01-01T12:00:00Z',
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    status: 'DONE',
    step_index: 1
  }
  writeFileSync(
    path,
    ['first', 'second']
      .map((response_id) => JSON.stringify({ ...row, response_id, input_tokens: 20 }))
      .join('\n')
  )
  log(b, 'transcript.jsonl', [[2, 7]])
  const online = await scan([a, b])
  expect(online.sessions.map((session) => session.totalTokens)).toEqual([40])
  const partial = await scan([b], online.sources)
  expect(partial.sessions.map((session) => session.totalTokens)).toEqual([40])
})

it('keeps known reasoning across repeated named rows and unindexed transcript copies', async () => {
  const root = fixture()
  const full = log(root, 'transcript_full.jsonl', [])
  const compact = log(root, 'transcript.jsonl', [])
  const row = {
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    created_at: '2024-01-01T00:00:00Z',
    output_tokens: 20
  }
  const named = { ...row, step_index: 1, response_id: 'a', output_tokens: 30 }
  const lines = [
    { ...named, model: 'gemini', thinking_output_tokens: 7 },
    { ...named, created_at: undefined },
    { ...row, thinking_output_tokens: 5 }
  ]
  writeFileSync(full, lines.map((item) => JSON.stringify(item)).join('\n'))
  writeFileSync(compact, JSON.stringify(row))
  const result = await scan([root])
  expect(result.sessions[0]?.totalTokens).toBe(50)
  expect(result.dailyAggregates.find((item) => item.model === 'gemini')).toMatchObject({
    totalTokens: 30,
    reasoningOutputTokens: 7
  })
  writeFileSync(compact, JSON.stringify({ ...row, thinking_output_tokens: 0 }))
  expect((await scan([root])).sessions[0]?.totalTokens).toBe(50)
})

it('keeps a distinct anonymous meter in the same log, regardless of record order', async () => {
  const root = fixture()
  const path = log(root, 'transcript.jsonl', [])
  const entry = {
    created_at: '2024-01-01T12:00:00Z',
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    step_index: 1
  }
  const named = JSON.stringify({ ...entry, response_id: 'a', input_tokens: 20, model: 'a' })
  const other = JSON.stringify({ ...entry, input_tokens: 7, model: 'b' })
  for (const rows of [
    [named, other],
    [other, named]
  ]) {
    writeFileSync(path, rows.join('\n'))
    expect((await scan([root])).sessions.map((row) => row.totalTokens)).toEqual([27])
  }
})

it('skips directory links below a selected conversation root', async () => {
  const root = fixture()
  const outside = fixture()
  log(outside, 'transcript.jsonl', [[1, 20]])
  symlinkSync(join(outside, 'brain'), join(root, 'brain'), 'junction')
  expect((await scan([root])).sessions).toEqual([])
})

it('stitches a metered error split inside a UTF-8 code point in numeric chunk order', async () => {
  const root = fixture()
  const first = log(root, 'chunks/transcript/2.jsonl', [])
  const last = log(root, 'chunks/transcript/10.jsonl', [])
  const row = Buffer.from(
    JSON.stringify({
      created_at: '2024-01-01T12:00:00Z',
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'ERROR',
      model: '模型',
      step_index: 5,
      input_tokens: 33,
      output_tokens: 2
    })
  )
  const offset = row.indexOf('模') + 1
  writeFileSync(first, row.subarray(0, offset))
  writeFileSync(last, row.subarray(offset))
  const result = await scan([root])
  expect(result.sessions).toMatchObject([{ primaryModel: '模型', totalTokens: 35 }])
})

it('joins an anonymous generation to its metered step and dates it from the trajectory', async () => {
  const root = fixture()
  const path = join(root, 'conversations', 'session.db')
  mkdirSync(dirname(path))
  const db = timedDatabase(path)
  try {
    db.exec(`
      CREATE TABLE steps(idx INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB);
      INSERT INTO steps VALUES (5, X'4a021028');
      INSERT INTO gen_metadata VALUES (1, X'0a13220210288a0104120210289a010567656d6d611203040505');
    `)
  } finally {
    db.close()
  }
  const result = await scan([root])
  expect(result.sessions).toMatchObject([
    {
      totalTokens: 40,
      eventCount: 1,
      primaryModel: 'gemma',
      firstTimestamp: '2024-01-01T12:00:00.000Z'
    }
  ])
})

it('credits the original response before the fork and reclaims it after parent removal', async () => {
  const root = fixture()
  const dir = join(root, 'conversations')
  mkdirSync(dir)
  for (const id of ['a', 'z']) {
    const db = timedDatabase(join(dir, `${id}.db`))
    try {
      db.exec(
        "CREATE TABLE steps(idx INTEGER, metadata BLOB); INSERT INTO steps VALUES (1, X'4a0510285a0161')"
      )
      // a references z, which only references its own (now absent) parent.
      db.exec('CREATE TABLE parent_references(data BLOB)')
      db.prepare('INSERT INTO parent_references VALUES (?)').run(
        Buffer.from(id === 'a' ? '32017a' : '320170', 'hex')
      )
    } finally {
      db.close()
    }
  }
  const result = await scan([root])
  expect(result.sessions).toMatchObject([{ sessionId: 'z', totalTokens: 40 }])
  expect((await scan([], result.sources.toReversed())).sessions).toMatchObject([
    { sessionId: 'z', totalTokens: 40 }
  ])
  rmSync(join(dir, 'z.db'))
  expect((await scan([root], result.sources)).sessions).toMatchObject([
    { sessionId: 'a', totalTokens: 40 }
  ])
})

it('keeps each response once when copies disagree about a retry', async () => {
  const root = fixture()
  const dir = join(root, 'conversations')
  mkdirSync(dir)
  // b=4 conflicts with b=10. The separate response a=6 still counts.
  for (const [id, data] of [
    ['a', '0a212207180a48045a01628a01091207180648035a01618a01091207180448015a0162'],
    ['b', '0a1f2207180a48045a01628a01091207180648035a01618a0107120518045a0162']
  ] as const) {
    const db = timedDatabase(join(dir, `${id}.db`))
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB)')
      db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(Buffer.from(data, 'hex'))
    } finally {
      db.close()
    }
  }
  const result = await scan([root])
  expect(result.dailyAggregates).toMatchObject([{ outputTokens: 16, reasoningOutputTokens: 7 }])
  expect((await scan([], result.sources.toReversed())).dailyAggregates).toEqual(
    result.dailyAggregates
  )
})

it('keeps reported reasoning without inferring containment of distinct responses', async () => {
  const root = fixture()
  const dir = join(root, 'conversations')
  mkdirSync(dir)
  const db = timedDatabase(join(dir, 'session.db'))
  try {
    // Step p reports 4 reasoning tokens. Its generation reports only a=6 and b=4.
    db.exec(`
      CREATE TABLE steps(idx INTEGER, metadata BLOB);
      INSERT INTO steps VALUES (1, X'4a07180a48045a0170');
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB);
      INSERT INTO gen_metadata VALUES (0, X'0a1b2205180a5a01708a0107120518065a01618a0107120518045a0162120101');
    `)
  } finally {
    db.close()
  }
  const result = await scan([root])
  expect(result.dailyAggregates).toMatchObject([{ outputTokens: 20, reasoningOutputTokens: 4 }])
})

it('does not replace independent parent readings with retry metadata from a fork', async () => {
  const root = fixture()
  const dir = join(root, 'conversations')
  mkdirSync(dir)
  const parent = timedDatabase(join(dir, 'z.db'))
  const child = timedDatabase(join(dir, 'a.db'))
  try {
    parent.exec(`
      CREATE TABLE steps(idx INTEGER,metadata BLOB);
      INSERT INTO steps VALUES (1,X'4a0510645a0170'),(2,X'4a05103c5a0161');
    `)
    child.exec(`
      CREATE TABLE parent_references(data BLOB);
      INSERT INTO parent_references VALUES (X'32017a');
      CREATE TABLE gen_metadata(idx INTEGER,data BLOB);
      INSERT INTO gen_metadata VALUES (1,X'0a1b220510645a01708a01071205103c5a01618a0107120510285a0162120101');
    `)
  } finally {
    parent.close()
    child.close()
  }
  const result = await scan([root])
  expect(result.sessions).toMatchObject([
    { sessionId: 'z', totalTokens: 160, eventCount: 2 },
    { sessionId: 'a', totalTokens: 40, eventCount: 1 }
  ])
  expect(result.coverage.conflicts).toBe(0)
  expect((await scan([], result.sources.toReversed())).sessions).toEqual(result.sessions)
})

it('does not assign undated measurements to the date the database was copied', async () => {
  const root = fixture()
  const dir = join(root, 'conversations')
  mkdirSync(dir)
  const db = new Database(join(dir, 'session.db'))
  try {
    db.exec("CREATE TABLE steps(metadata BLOB); INSERT INTO steps VALUES (X'4a021028')")
  } finally {
    db.close()
  }
  const result = await scan([root])
  expect(result.sessions).toEqual([])
  expect(result.coverage.undated).toBe(1)
  log(root, 'transcript.jsonl', [[1, 11]])
  const fallback = await scan([root], result.sources)
  expect(fallback.sessions).toMatchObject([{ totalTokens: 11 }])
  expect(fallback.coverage.logSessions).toBe(1)

  const database = fallback.sources.find((source) => source.database)!
  database.calls = [
    { ...base, kind: 'step', timestamp: null, primary: output('p', 40), attempts: [] },
    { ...base, kind: 'generation', stepIndices: [1], primary: output(undefined, 9), attempts: [] }
  ]
  const restored = await scan([], fallback.sources)
  expect(restored.sessions).toMatchObject([{ totalTokens: 9 }])
  expect(restored.coverage.undated).toBe(1)
})

function output(
  responseId: string | undefined,
  outputTokens: number,
  reasoningOutputTokens: number | null = null
) {
  return { responseId, outputTokens, reasoningOutputTokens, inputTokens: 0, cachedInputTokens: 0 }
}

function forkSource(parent: CachedConversation, id: string, calls: MeasuredCall[]) {
  return { ...parent, id, path: `${id}.db`, ancestorIds: [parent.id], calls }
}

function replay(calls: MeasuredCall[]) {
  return scan(
    [],
    [
      {
        id: 'session',
        path: 'offline.db',
        root: 'offline',
        database: true,
        ancestorIds: [],
        mtimeMs: 1,
        walMtimeMs: 0,
        size: 1,
        walSize: 0,
        fileIdentity: 'offline',
        calls,
        cwd: null
      }
    ]
  )
}

const base = { index: 1, timestamp: '2024-01-01T00:00:00.000Z', model: null }
it('matches the primary by response ID before considering a same-size anonymous attempt', async () => {
  const p = output('p', 100)
  const anonymous = output(undefined, 100)
  for (const attempts of [
    [p, anonymous],
    [anonymous, p]
  ]) {
    const result = await replay([{ ...base, kind: 'generation', primary: p, attempts }])
    expect(result.sessions).toMatchObject([{ totalTokens: 200, eventCount: 2 }])
  }
})

it('reports the first dated meter when a fork contradicts an undated response', async () => {
  const call: MeasuredCall = { ...base, kind: 'generation', primary: output('p', 10), attempts: [] }
  const parent = (await replay([call])).sources[0]!
  const fork = forkSource(parent, 'fork', [{ ...call, primary: output('p', 100) }])
  const undated = { ...parent, calls: [{ ...call, timestamp: null }] }
  const recovered = await scan([], [fork, undated])
  expect(recovered.sessions).toMatchObject([{ sessionId: 'fork', totalTokens: 100 }])
  expect(recovered.coverage).toMatchObject({ conflicts: 1, undated: 0 })
  expect((await scan([], [fork, parent])).sessions).toMatchObject([
    { sessionId: 'session', totalTokens: 10 }
  ])
})

it('prefers active usage to a later backup copy and retains backup-only sessions', async () => {
  const row: MeasuredCall = { ...base, kind: 'step', primary: output('a', 40), attempts: [] }
  const source = (await replay([row, { ...row, index: 2, primary: output('b', 20) }])).sources[0]!
  const active = { ...source, root: 'antigravity-cli', mtimeMs: 2 }
  const backup = {
    ...source,
    root: 'antigravity-backup',
    path: 'backup.db',
    mtimeMs: 4,
    calls: [row]
  }
  const both = await scan([], [backup, active])
  expect(both.sessions).toMatchObject([{ totalTokens: 60 }])
  expect(both.coverage.conflicts).toBe(0)
  expect((await scan([], [backup])).sessions).toMatchObject([{ totalTokens: 40 }])
})

it('counts distinct response IDs once without allocating smaller rows to larger rows', async () => {
  const common = [output('a', 1), output('b', 3), output('c', 7), output('d', 8)]
  for (const id of ['p', 'z']) {
    const first: MeasuredCall = {
      ...base,
      kind: 'generation',
      primary: output(id, 10),
      attempts: common
    }
    const second: MeasuredCall = {
      ...first,
      index: 2,
      primary: output('q', 10),
      attempts: [...common, output('e', 1)]
    }
    for (const rows of [
      [first, second],
      [second, first, second]
    ]) {
      expect((await replay(rows)).sessions).toMatchObject([{ totalTokens: 40, eventCount: 7 }])
    }
  }
})

it('keeps retry ownership with the parent when the child also mirrors a generation in steps', async () => {
  const b = output('b', 8)
  const parent = (
    await replay([
      { ...base, kind: 'generation', primary: output('p', 10), attempts: [output('a', 8), b] }
    ])
  ).sources[0]!
  const child: MeasuredCall = {
    ...base,
    kind: 'generation',
    stepIndices: [1],
    primary: b,
    attempts: [b]
  }
  const step: MeasuredCall = { ...base, kind: 'step', primary: b, attempts: [] }
  for (const rows of [[child], [step, child]]) {
    const fork = forkSource(parent, 'child', rows)
    const result = await scan([], [fork, parent])
    expect(result.sessions).toMatchObject([
      { sessionId: 'session', totalTokens: 26, eventCount: 3 }
    ])
    expect((await scan([], [fork])).sessions).toMatchObject([
      { sessionId: 'child', totalTokens: 8 }
    ])
  }
})

it('unites independent tails across active roots regardless of mtime and input order', async () => {
  const common: MeasuredCall = {
    ...base,
    kind: 'generation',
    primary: output('p', 10),
    attempts: []
  }
  const source = (await replay([common, { ...common, index: 2, primary: output('a', 6) }]))
    .sources[0]!
  const other = {
    ...source,
    root: 'managed',
    path: 'managed.db',
    calls: [common, { ...common, index: 2, primary: output('b', 20) }]
  }
  for (const mtimeMs of [0, 2]) {
    const result = await scan([], [other, { ...source, mtimeMs }])
    expect(result.sessions).toMatchObject([{ totalTokens: 36, eventCount: 3 }])
    expect((await scan([], result.sources.toReversed())).sessions).toEqual(result.sessions)
  }
})
