import { basename, dirname } from 'node:path'
import { ANTIGRAVITY_USAGE_ROOTS } from '../../shared/agent-session/lifecycle/provider-handles/antigravity-session-origin'
import type { CachedConversation, Source } from './conversation-sources'
import { measureConversation, sameCounts } from './conversation-measurements'
import type { MeasuredCall, UsageReading } from './measured-calls'

function orderConversations(sources: Iterable<CachedConversation>) {
  const groups = Map.groupBy(sources, (record) => record.id)
  const ordered: CachedConversation[][] = []
  const visited = new Set<string>()
  const stack = [...groups.keys()]
    .sort()
    .toReversed()
    .map((id) => ({ id, emit: false }))
  for (let item = stack.pop(); item; item = stack.pop()) {
    const records = groups.get(item.id)
    if (!records) {
      continue
    }
    if (item.emit) {
      ordered.push(records)
    } else if (!visited.has(item.id)) {
      visited.add(item.id)
      stack.push({ ...item, emit: true })
      const parents = new Set(records.flatMap((r) => r.ancestorIds))
      for (const id of [...parents].sort().toReversed()) {
        stack.push({ id, emit: false })
      }
    }
  }
  return ordered
}

export function hasDatedUsage({ calls }: CachedConversation) {
  return calls.some((call) => call.timestamp || call.linkedTimestamp || call.trajectoryTimestamp)
}

export function sourcePriority(a: Source, b: Source) {
  const rank = (s: Source) =>
    s.database
      ? basename(s.root) === 'antigravity-backup'
        ? 1
        : 0
      : basename(s.path).startsWith('transcript_full')
        ? 2
        : 3
  return rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export function selectConversationSources(records: CachedConversation[]) {
  const candidates = records.filter((r) => r.calls.length).sort(sourcePriority)
  const databases = candidates.filter((r) => r.database)
  const active = databases.filter((r) => basename(r.root) !== 'antigravity-backup')
  if (active.some(hasDatedUsage)) {
    return active
  }
  const backup = databases.find(hasDatedUsage)
  if (backup) {
    return [backup]
  }
  const log = candidates
    .filter((r) => !r.database && hasDatedUsage(r))
    .sort(
      (a, b) => Number(!!a.incomplete) - Number(!!b.incomplete) || b.calls.length - a.calls.length
    )[0]
  if (log) {
    return [log]
  }
  if (active.length) {
    return active
  }
  return candidates.slice(0, 1)
}

function workspace(source: CachedConversation, records: CachedConversation[]) {
  if (source.cwd || !source.database) {
    return source.cwd
  }
  const standard = (s: CachedConversation) =>
    ANTIGRAVITY_USAGE_ROOTS.some((name) => name === basename(s.root))
  if (!standard(source)) {
    return null
  }
  const locations = new Set(
    records
      .filter(
        (r) =>
          r.database &&
          r.cwd &&
          standard(r) &&
          dirname(r.root) === dirname(source.root) &&
          r.calls.length === source.calls.length &&
          r.calls.every((call, i) => JSON.stringify(call) === JSON.stringify(source.calls[i]))
      )
      .map((r) => r.cwd)
  )
  return locations.size === 1 ? [...locations][0]! : null
}

type Measurement = UsageReading & {
  model: string | null
  timestamp: string | null
  linkedTimestamp?: string | null
  trajectoryTimestamp?: string
  owner?: string | null
}

type Event = { call: Measurement; sessionId: string; cwd: string | null }

function agree(a: string | null | undefined, b: string | undefined) {
  if (b === undefined || a === b) {
    return a
  }
  return a === undefined ? b : null
}

export function conversationUsage(sources: Iterable<CachedConversation>, signal?: AbortSignal) {
  const coverage = { logSessions: 0, conflicts: 0, undated: 0 }
  const owned = new Map<string, Event>()
  for (const records of orderConversations(sources)) {
    signal?.throwIfAborted()
    let conflict = false
    for (const source of selectConversationSources(records)) {
      const sessionId = source.id
      const cwd = workspace(source, records)
      if (!source.database) {
        coverage.logSessions++
      }
      const record = (
        meter: { key: string; reading: UsageReading },
        row: MeasuredCall,
        owner?: string
      ) => {
        const { key, reading } = meter
        const { model, timestamp, linkedTimestamp, trajectoryTimestamp } = row
        const prior = owned.get(key)
        const call = prior?.call
        if (call) {
          if (sameCounts(call, reading)) {
            if (
              call.reasoningOutputTokens !== null &&
              reading.reasoningOutputTokens !== null &&
              call.reasoningOutputTokens !== reading.reasoningOutputTokens
            ) {
              conflict = true
            }
            call.reasoningOutputTokens ??= reading.reasoningOutputTokens
            call.timestamp ??= timestamp
            call.model ??= model
            call.linkedTimestamp = agree(call.linkedTimestamp, linkedTimestamp)
            call.trajectoryTimestamp ??= trajectoryTimestamp
            if (owner !== key) {
              call.owner = agree(call.owner, owner)
            }
            return
          }
          conflict = true
          if (
            call.timestamp ||
            call.linkedTimestamp ||
            call.trajectoryTimestamp ||
            !(timestamp || linkedTimestamp || trajectoryTimestamp)
          ) {
            return
          }
        }
        owned.set(key, {
          sessionId,
          cwd,
          call: {
            ...reading,
            model,
            timestamp,
            linkedTimestamp,
            trajectoryTimestamp,
            owner: owner === key ? undefined : owner
          }
        })
      }
      const rows = measureConversation(sessionId, source.calls)
      // Resolve primaries before mirrors in this source, while preserving ancestor ownership.
      for (const { call, primary } of rows) {
        if (primary) {
          record(primary, call)
        }
      }
      for (const { call, primary, retries, owner } of rows) {
        for (const retry of retries) {
          record(retry, call, primary?.key ?? owner?.key)
        }
      }
    }
    if (conflict) {
      coverage.conflicts++
    }
  }
  // Explicit dates from any copy take precedence over linked metadata.
  const events: Event[] = []
  for (const event of owned.values()) {
    const { call } = event
    const primary = call.owner ? owned.get(call.owner)?.call : undefined
    events.push({
      ...event,
      call: {
        ...call,
        timestamp: call.timestamp ?? primary?.timestamp ?? call.linkedTimestamp ?? null,
        model: call.model ?? primary?.model ?? null
      }
    })
  }
  return { owned: events, coverage }
}
