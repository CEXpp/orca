import { createHash } from 'node:crypto'
import SyncDatabase, { isSqliteAvailable } from '../sqlite/sync-database'
import { decodeMetadata, timestamp } from './database-metadata'
import type { ConversationReadings, MeasuredCall } from './measured-calls'
import { child, fields, textAt } from './usage-protobuf'

function binary(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error('Expected binary Antigravity metadata')
  }
  return value
}

function metered(row: MeasuredCall) {
  return !!row.primary || row.attempts.length > 0
}

function fallbackDetail(rows: MeasuredCall[], field: 'timestamp' | 'model') {
  if (!rows.some((row) => !metered(row) && row[field] !== null)) {
    return null
  }
  return unanimous(rows.map((row) => row[field]))
}

function unanimous(values: (string | null)[]) {
  const present = new Set(values.filter((value) => value !== null))
  return present.size === 1 ? present.values().next().value! : null
}

// Metadata-only rows can date or identify a linked meter, but never produce events themselves.
function linkDetails(steps: Map<number, MeasuredCall>, generation: MeasuredCall) {
  const linked = (generation.stepIndices ?? []).flatMap((i) => steps.get(i) ?? [])
  const metadata = linked.filter((step) => !metered(step))
  if (!metadata.length) {
    return
  }
  const date = unanimous(metadata.map((step) => step.timestamp))
  if (!generation.timestamp) {
    generation.linkedTimestamp = date ?? undefined
  }
  if (metadata.length === linked.length) {
    generation.model ??= unanimous(metadata.map((step) => step.model))
  }
}

export function readConversationDatabase(path: string): ConversationReadings {
  if (!isSqliteAvailable()) {
    throw new Error('SQLite is unavailable in this runtime')
  }
  const db = new SyncDatabase(path, { readonly: true, fileMustExist: true, timeout: 1500 })
  const columns = (table: string) =>
    new Set(
      db
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all(table)
        .map((row) => row.name)
    )
  try {
    db.exec('PRAGMA query_only = ON; BEGIN DEFERRED')
    const calls: MeasuredCall[] = []
    const steps = new Map<number, MeasuredCall>()
    const details = new Map<number, MeasuredCall[]>()
    let supported = false
    for (const [table, column, kind] of [
      ['steps', 'metadata', 'step'],
      ['gen_metadata', 'data', 'generation']
    ] as const) {
      const schema = columns(table)
      if (!schema.size) {
        continue
      }
      supported = true
      const indexed = schema.has('idx')
      const rows = db.prepare(
        `SELECT ${column} AS blob, ${indexed ? 'idx' : 'NULL'} AS idx
         FROM ${table} WHERE ${column} IS NOT NULL ORDER BY ${indexed ? 'idx' : 'rowid'}`
      )
      for (const row of rows.iterate()) {
        const index =
          typeof row.idx === 'number' && Number.isSafeInteger(row.idx) && row.idx >= 0
            ? row.idx
            : undefined
        const call = decodeMetadata(binary(row.blob), kind, index)
        if (kind === 'step' && index !== undefined) {
          steps.set(index, call)
        } else if (call.stepIndices && (metered(call) || call.stepIndices.length === 1)) {
          for (const id of call.stepIndices) {
            const rows = details.get(id) ?? []
            rows.push(call)
            details.set(id, rows)
          }
        }
        if (metered(call)) {
          if (kind === 'generation') {
            linkDetails(steps, call)
          }
          if (
            [call.primary, ...call.attempts].some(
              (r) => r && !r.responseId && !r.providerMessageId && !r.messageId
            )
          ) {
            call.digest = createHash('sha256').update(binary(row.blob)).digest('hex')
          }
          calls.push(call)
        }
      }
    }
    for (const [index, rows] of details) {
      const step = steps.get(index)
      if (step && metered(step)) {
        step.linkedTimestamp = fallbackDetail(rows, 'timestamp') ?? undefined
        step.model ??= fallbackDetail(rows, 'model')
      }
    }
    if (!supported) {
      throw new Error('Unrecognized Antigravity conversation schema')
    }
    if (calls.some((call) => !call.timestamp) && columns('trajectory_metadata_blob').has('data')) {
      for (const row of db
        .prepare('SELECT data FROM trajectory_metadata_blob WHERE data IS NOT NULL ORDER BY rowid')
        .iterate()) {
        const date = timestamp(child(fields(binary(row.data)), 2))
        if (!date) {
          continue
        }
        for (const call of calls) {
          if (!call.timestamp) {
            call.trajectoryTimestamp = date
          }
        }
        break
      }
    }
    const ancestors = new Set<string>()
    if (columns('parent_references').has('data')) {
      for (const row of db
        .prepare('SELECT data FROM parent_references WHERE data IS NOT NULL')
        .iterate()) {
        const cascadeId = textAt(fields(binary(row.data)), 6)
        if (cascadeId) {
          ancestors.add(cascadeId)
        }
      }
    }
    db.exec('COMMIT')
    return { calls, ancestorIds: [...ancestors] }
  } finally {
    db.close()
  }
}
