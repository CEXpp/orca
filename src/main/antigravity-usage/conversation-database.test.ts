import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import Database from '../sqlite/sync-database'
import { readUsageSourceCache, writeUsageSourceCache } from '../usage/cache/usage-source-cache-file'
import { readConversationDatabase } from './conversation-database'
import { getDefaultAntigravityUsageState } from './persisted-state-normalization'
import { scanAntigravityUsage, type CachedConversation } from './scanner'

function varint(value: number): Buffer {
  const bytes: number[] = []
  while (value >= 128) {
    bytes.push((value % 128) + 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

function field(key: number, value: number | Buffer | string): Buffer {
  if (typeof value === 'number') {
    return Buffer.concat([varint(key * 8), varint(value)])
  }
  const bytes = Buffer.from(value)
  return Buffer.concat([varint(key * 8 + 2), varint(bytes.length), bytes])
}

function seedConversation(seed: (db: Database) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-agy-usage-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'conversations'))
  const path = join(dir, 'conversations', 'sample.db')
  const db = new Database(path)
  try {
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    seed(db)
  } finally {
    db.close()
  }
  return { dir, path }
}

function conversation(seed: (db: Database) => void) {
  return readConversationDatabase(seedConversation(seed).path)
}

function scan(dir: string, previous: CachedConversation[] = []) {
  return scanAntigravityUsage(
    { roots: [dir], listedSlotParents: new Set() },
    [],
    previous,
    () => {},
    async () => {}
  )
}

it('preserves the steps linked to a generation and the parent conversation across SQLite decoding', () => {
  const primary = Buffer.concat([
    field(2, 20),
    field(4, 10),
    field(5, 170),
    field(3, 50),
    field(9, 12),
    field(7, 'message'),
    field(11, 'success'),
    field(12, 'provider')
  ])
  const retry = Buffer.concat([field(2, 30), field(11, 'retry')])
  const { calls, ancestorIds } = conversation((db) => {
    db.prepare('INSERT INTO steps VALUES (131, ?)').run(
      Buffer.concat([field(8, field(1, 1704067200)), field(9, primary)])
    )
    const generation = Buffer.concat([
      field(4, primary),
      field(17, field(2, primary)),
      field(17, field(2, retry)),
      field(19, 'gemini-4-neon')
    ])
    db.prepare('INSERT INTO gen_metadata VALUES (8, ?)').run(
      Buffer.concat([field(1, generation), field(2, 0), field(2, Buffer.from([131, 1, 5]))])
    )
    db.prepare('INSERT INTO parent_references VALUES (0, ?)').run(
      Buffer.concat([field(1, 'trajectory'), field(6, 'parent')])
    )
  })
  expect(ancestorIds).toEqual(['parent'])
  expect(calls).toMatchObject([
    {
      kind: 'step',
      index: 131,
      timestamp: '2024-01-01T00:00:00.000Z',
      primary: {
        responseId: 'success',
        providerMessageId: 'provider',
        messageId: 'message',
        inputTokens: 200,
        cachedInputTokens: 170,
        outputTokens: 50,
        reasoningOutputTokens: 12
      }
    },
    {
      kind: 'generation',
      index: 8,
      stepIndices: [0, 131, 5],
      model: 'gemini-4-neon',
      timestamp: null,
      primary: { responseId: 'success' },
      attempts: [{ responseId: 'success' }, { responseId: 'retry', inputTokens: 30 }]
    }
  ])
})

it('keeps parent references for forks metered only in the transcript', () => {
  const { calls, ancestorIds } = conversation((db) => {
    db.prepare('INSERT INTO parent_references VALUES (0, ?)').run(field(6, 'parent'))
  })
  expect(calls).toEqual([])
  expect(ancestorIds).toEqual(['parent'])
})

it('retains checkpoint usage recorded only on retries and distinguishes missing reasoning from zero', () => {
  const { calls } = conversation((db) => {
    const first = field(28, field(2, field(3, 7)))
    const second = field(28, field(2, Buffer.concat([field(9, 0), field(10, 9)])))
    db.prepare('INSERT INTO steps VALUES (0, ?)').run(Buffer.concat([first, second]))
  })
  expect(calls).toMatchObject([
    {
      index: 0,
      primary: null,
      attempts: [
        { outputTokens: 7, reasoningOutputTokens: null },
        { outputTokens: 9, reasoningOutputTokens: 0 }
      ]
    }
  ])
})

it('rejects a truncated packed step index instead of accepting a disconnected generation', () => {
  expect(() =>
    conversation((db) => {
      const usage = field(1, field(4, field(2, 40)))
      db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
        Buffer.concat([usage, field(2, Buffer.from([128]))])
      )
    })
  ).toThrow(/varint/)
})

it('uses metadata-only links without creating empty usage events', () => {
  const { calls } = conversation((db) => {
    db.exec(`
      INSERT INTO steps VALUES (1, X'420608808bd2bb06'), (2, X'420608808bd2bb064a021028');
      INSERT INTO gen_metadata VALUES (1, X'0a04220210281001'), (2, X'0a099a010667656d696e691002120102');
    `)
  })
  expect(calls).toMatchObject([
    { kind: 'step', index: 2, model: 'gemini', primary: { inputTokens: 40 } },
    {
      kind: 'generation',
      index: 1,
      linkedTimestamp: '2025-01-01T00:00:00.000Z',
      primary: { inputTokens: 40 }
    }
  ])
})

it('dates an undated linked meter from metadata without overriding a measured step date', async () => {
  const { dir } = seedConversation((db) => {
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?)')
    insert.run(1, field(8, field(1, 1704067200)))
    insert.run(2, field(9, field(2, 20)))
    insert.run(3, Buffer.concat([field(8, field(1, 1704153600)), field(9, field(2, 30))]))
    const generation = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    for (const index of [2, 3]) {
      generation.run(
        index,
        Buffer.concat([field(1, field(4, field(2, index * 10))), field(2, 1), field(2, index)])
      )
    }
  })
  expect((await scan(dir)).sessions).toMatchObject([
    { totalTokens: 20, firstTimestamp: '2024-01-01T00:00:00.000Z' },
    { totalTokens: 30, firstTimestamp: '2024-01-02T00:00:00.000Z' }
  ])
})

it('uses a linked date only for retries that have neither their own date nor a dated owner', async () => {
  const { dir } = seedConversation((db) => {
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?)')
    insert.run(1, field(8, field(1, 1704110400)))
    insert.run(2, field(9, field(2, 10)))
    const retries = Buffer.concat([
      field(17, field(2, field(2, 3))),
      field(17, field(2, field(2, 4)))
    ])
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
      Buffer.concat([field(1, retries), field(2, 1), field(2, 2)])
    )
  })
  const result = await scan(dir)
  expect(result.sessions).toMatchObject([
    { totalTokens: 7, firstTimestamp: '2024-01-01T12:00:00.000Z' }
  ])
  expect(result.coverage.undated).toBe(1)
})

it('defers linked retry dates until cross-fork copies resolve explicit timestamps and conflicts', async () => {
  const meter = (id: string, outputTokens: number) =>
    Buffer.concat([field(3, outputTokens), field(11, id)])
  const m = meter('owner', 10)
  const x = meter('x', 3)
  const y = meter('y', 4)
  const d1 = 1704110400
  const d2 = d1 + 86400
  const d3 = d2 + 86400
  const step = (usage: Buffer | null, epoch?: number) =>
    Buffer.concat([
      ...(usage ? [field(9, usage)] : []),
      ...(epoch ? [field(8, field(1, epoch))] : [])
    ])
  const gen = (primary: Buffer | null, attempts: Buffer[], epoch?: number, links: number[] = []) =>
    Buffer.concat([
      field(
        1,
        Buffer.concat([
          ...(primary ? [field(4, primary)] : []),
          ...attempts.map((attempt) => field(17, field(2, attempt))),
          ...(epoch ? [field(9, field(4, field(1, epoch)))] : [])
        ])
      ),
      ...links.map((index) => field(2, index))
    ])

  const build = (leafSeed?: (db: Database) => void, includePrimary = false) => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-agy-linked-fork-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const conversations = join(dir, 'conversations')
    mkdirSync(conversations)
    const create = (id: string, seed: (db: Database) => void, parentId?: string) => {
      const db = new Database(join(conversations, `${id}.db`))
      try {
        db.exec(`
          CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
          CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
        `)
        if (parentId) {
          db.prepare('INSERT INTO parent_references VALUES (0, ?)').run(field(6, parentId))
        }
        seed(db)
      } finally {
        db.close()
      }
    }
    create('ancestor', (db) => {
      db.prepare('INSERT INTO steps VALUES (1, ?)').run(step(null, d1))
      db.prepare('INSERT INTO steps VALUES (2, ?)').run(step(m))
      db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(
        gen(includePrimary ? m : null, includePrimary ? [m, x] : [x, y], undefined, [1, 2])
      )
    })
    if (leafSeed) {
      create('leaf', leafSeed, 'ancestor')
    }
    return dir
  }

  const linked = build((db) => {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(gen(m, [], d2))
    db.prepare('INSERT INTO gen_metadata VALUES (2, ?)').run(gen(x, [], d3))
  }, true)
  const dated = await scan(linked)
  expect(dated.sessions.map((s) => [s.firstTimestamp, s.totalTokens]).sort()).toEqual([
    ['2024-01-02T12:00:00.000Z', 10],
    ['2024-01-03T12:00:00.000Z', 3]
  ])

  const baseDir = build()
  const baseResult = await scan(baseDir)
  expect(baseResult.sessions).toMatchObject([
    { firstTimestamp: '2024-01-01T12:00:00.000Z', totalTokens: 7 }
  ])
  expect(baseResult.coverage.undated).toBe(1)

  const explicitDir = build((db) => {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(gen(x, [], d3))
  })
  const explicit = await scan(explicitDir)
  expect(explicit.sessions.map((s) => [s.firstTimestamp, s.totalTokens]).sort()).toEqual([
    ['2024-01-01T12:00:00.000Z', 4],
    ['2024-01-03T12:00:00.000Z', 3]
  ])
  expect(explicit.coverage.undated).toBe(1)

  const ownerDir = build((db) => {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(gen(m, [], d2))
  })
  const owner = await scan(ownerDir)
  expect(owner.sessions).toMatchObject([
    { firstTimestamp: '2024-01-02T12:00:00.000Z', totalTokens: 17 }
  ])
  expect(owner.coverage.undated).toBe(0)

  const conflictDir = build((db) => {
    db.prepare('INSERT INTO steps VALUES (1, ?)').run(step(null, d2))
    db.prepare('INSERT INTO steps VALUES (2, ?)').run(step(m))
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(gen(null, [x, y], undefined, [1, 2]))
  })
  const conflict = await scan(conflictDir)
  expect(conflict.sessions).toEqual([])
  expect(conflict.coverage.undated).toBe(3)

  // Persisted reload must preserve the deferred linked timestamp resolution.
  const ref = {
    path: join(ownerDir, 'sources.json'),
    schemaVersion: getDefaultAntigravityUsageState().schemaVersion,
    worktreeFingerprint: null
  }
  await writeUsageSourceCache(ref, owner.sources)
  const reloaded = await scanAntigravityUsage(
    { roots: [], listedSlotParents: new Set() },
    [],
    await readUsageSourceCache<CachedConversation>(ref),
    () => {},
    async () => {}
  )
  expect(reloaded.sessions).toMatchObject([
    { firstTimestamp: '2024-01-02T12:00:00.000Z', totalTokens: 17 }
  ])
})
