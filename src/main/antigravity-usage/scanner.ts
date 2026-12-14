import { waitForPromiseWithSignal } from '../../shared/concurrency/abort-signal-reason'
import {
  alignHistoryRoots,
  conversationCwd,
  historyPathKey,
  inferSelectedWorkspace
} from './conversation-workspaces'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import { readWslDatabase } from './wsl-database'
import { dirname, join, sep } from 'node:path'
import type { UsageScanWorktreeRef } from '../usage/provider-lifecycle/usage-provider-contract'
import { createUsageWorktreeResolver } from './workspace-attribution'
import {
  UsageScanReadBudget,
  createUsageScanCheckpointClock
} from '../usage/source-input/usage-scan-pacing'
import {
  discoverSources,
  fallbackChunks,
  fingerprint,
  type ConversationRoots,
  type CachedConversation,
  type Source
} from './conversation-sources'
import { readConversationDatabase } from './conversation-database'
import type { ConversationReadings } from './measured-calls'
import { sourcePriority, hasDatedUsage, selectConversationSources } from './conversation-links'
import { readTranscript } from './transcript'
import { aggregateUsage } from './aggregation'

export type { CachedConversation } from './conversation-sources'

type ReadOptions = { budget: UsageScanReadBudget; force: boolean; signal?: AbortSignal }

async function readSource(
  source: Source,
  cached: CachedConversation | undefined,
  stamp: NonNullable<Awaited<ReturnType<typeof fingerprint>>>,
  { budget, force, signal }: ReadOptions
): Promise<CachedConversation> {
  if (
    !force &&
    cached &&
    !cached.incomplete &&
    !cached.failedRead &&
    cached.fileIdentity === stamp.fileIdentity &&
    cached.mtimeMs === stamp.mtimeMs &&
    cached.size === stamp.size &&
    cached.walSize === stamp.walSize &&
    cached.walMtimeMs === stamp.walMtimeMs
  ) {
    return { ...cached, ...source }
  }
  const wsl = source.database && process.platform === 'win32' ? parseWslUncPath(source.path) : null
  let readings: ConversationReadings
  if (wsl) {
    readings = await readWslDatabase(source.path, readConversationDatabase, signal)
  } else if (source.database) {
    readings = readConversationDatabase(source.path)
  } else {
    readings = { ...(await readTranscript(source, signal)), ancestorIds: [] }
  }
  signal?.throwIfAborted()
  await waitForPromiseWithSignal(budget.consume(stamp.size + stamp.walSize), signal)
  return { ...source, ...stamp, ...readings }
}

type SourceRead =
  | { status: 'complete'; record: CachedConversation }
  | { status: 'partial'; record?: CachedConversation; observedMtimeMs?: number }

async function readCandidate(
  source: Source,
  cached: CachedConversation | undefined,
  options: ReadOptions
): Promise<SourceRead> {
  let observedMtimeMs: number | undefined
  try {
    const stamp = await fingerprint(source, options.signal)
    if (!stamp) {
      return { status: 'partial', record: cached }
    }
    observedMtimeMs = stamp.mtimeMs
    const record = await readSource(source, cached, stamp, options)
    if (!record.incomplete) {
      return { status: 'complete', record }
    }
    return {
      status: 'partial',
      record: cached && !cached.incomplete ? cached : record,
      observedMtimeMs
    }
  } catch {
    // Discovery saw this source. Even ENOENT here can be a replacement in progress.
    options.signal?.throwIfAborted()
  }
  return { status: 'partial', record: cached, observedMtimeMs }
}

async function readWithFallback(
  source: Source,
  cached: Map<string, CachedConversation>,
  options: ReadOptions
): Promise<SourceRead> {
  const primary = await readCandidate(source, cached.get(source.path), options)
  if (primary.status === 'complete') {
    return primary
  }
  const chunks = await fallbackChunks(source, options.signal)
  if (!chunks) {
    return primary
  }
  const last = cached.get('unavailablePath' in chunks ? chunks.unavailablePath : chunks.path)
  const backup: SourceRead =
    'unavailablePath' in chunks
      ? { status: 'partial', record: last }
      : await readCandidate(chunks, last, options)
  // Only a successful primary read can confirm that history was cleared.
  const candidate: SourceRead =
    backup.record && hasDatedUsage(backup.record)
      ? backup
      : { status: 'partial', record: last && hasDatedUsage(last) ? last : undefined }
  const { record } = candidate
  // The last complete snapshot may be keyed by the chunk directory, not the primary file.
  const prior =
    primary.record && !primary.record.incomplete
      ? primary.record
      : last && !last.incomplete && hasDatedUsage(last)
        ? last
        : primary.record
  if (primary.observedMtimeMs === undefined) {
    return { status: 'partial', record: prior ?? record }
  }
  if (
    !record ||
    record.mtimeMs < primary.observedMtimeMs ||
    (prior && (record.mtimeMs < prior.mtimeMs || (!prior.incomplete && record.incomplete)))
  ) {
    return { status: 'partial', record: prior }
  }
  return candidate
}

export async function scanAntigravityUsage(
  { roots, listedSlotParents, unavailableSlotParents }: ConversationRoots,
  worktrees: UsageScanWorktreeRef[],
  previous: CachedConversation[],
  progress: (count: number) => void,
  checkpoint: (sources: CachedConversation[]) => Promise<void>,
  force = false,
  signal?: AbortSignal,
  unregisteredDistros: readonly string[] = []
) {
  const unavailable = new Set(unavailableSlotParents)
  const due = createUsageScanCheckpointClock()
  const { sources: remaining, promptLookups } = await discoverSources(roots, {
    unavailable,
    signal,
    onProgress: () => progress(0)
  })
  const cached = alignHistoryRoots(previous, roots, unregisteredDistros)
  const listed = new Set([...listedSlotParents].map(historyPathKey))
  const pastWorkspaces = new Map<string, string>()
  const offline = new Set<string>()
  const onlineRoots = new Set(roots)
  for (const entry of cached.values()) {
    if (entry.cwd) {
      pastWorkspaces.set(join(entry.root, entry.id), entry.cwd)
    }
    if (!onlineRoots.has(entry.root) && listed.has(historyPathKey(dirname(entry.root)))) {
      continue
    }
    if (
      !onlineRoots.has(entry.root) ||
      [...unavailable].some((dir) => entry.path === dir || entry.path.startsWith(dir + sep))
    ) {
      offline.add(entry.path)
      const group = remaining.get(entry.id) ?? []
      group.push(entry)
      remaining.set(entry.id, group)
    }
  }
  const current = new Map<string, CachedConversation>()
  const resolver = await waitForPromiseWithSignal(createUsageWorktreeResolver(worktrees), signal)
  const options = { budget: new UsageScanReadBudget(), force, signal }
  async function saveProgress() {
    const snapshot = [...current.values()]
    for (const pending of Array.from(remaining.values()).flat()) {
      signal?.throwIfAborted()
      const prior = cached.get(pending.path)
      const backup = pending.fallbackPath && cached.get(pending.fallbackPath)
      if (prior) {
        snapshot.push(prior)
      } else if (backup && (await fallbackChunks(pending, signal))) {
        // The last complete copy may live in chunks. Confirm it hasn't been removed.
        snapshot.push(backup)
      }
    }
    signal?.throwIfAborted()
    await checkpoint(snapshot)
  }

  for (const [id, sources] of remaining) {
    const workspaces = new Map<string, string | null | undefined>()
    const records: CachedConversation[] = []
    let hasDatabase = false
    for (const source of sources.sort(sourcePriority)) {
      signal?.throwIfAborted()
      if (hasDatabase && !source.database) {
        break
      }
      const isOffline = offline.has(source.path)
      const result = isOffline ? null : await readWithFallback(source, cached, options)
      let record = result ? result.record : cached.get(source.path)
      if (result?.status === 'partial' || record?.incomplete || (isOffline && record?.failedRead)) {
        unavailable.add(source.path)
      }
      if (!record) {
        continue
      }
      if (record.calls.length && !isOffline) {
        if (!workspaces.has(source.root)) {
          workspaces.set(source.root, await conversationCwd(source, signal))
        }
        let cwd = workspaces.get(source.root)
        if (cwd === undefined) {
          unavailable.add(source.path)
          cwd =
            cached.get(record.path)?.cwd ?? pastWorkspaces.get(join(record.root, record.id)) ?? null
        }
        record = { ...record, cwd: cwd ?? (result?.status === 'partial' ? record.cwd : null) }
      }
      if (unavailable.has(source.path)) {
        record = { ...record, failedRead: true }
      }
      current.set(record.path, record)
      records.push(record)
      if (record.database && hasDatedUsage(record)) {
        hasDatabase = true
      }
    }
    for (const selected of selectConversationSources(records)) {
      const failed = await inferSelectedWorkspace(
        selected,
        sources,
        promptLookups,
        offline,
        fallbackChunks,
        signal
      )
      if (failed) {
        unavailable.add(failed.path)
        failed.failedRead = true
        failed.cwd = pastWorkspaces.get(join(failed.root, id)) ?? null
      }
    }
    remaining.delete(id)
    progress(1)
    if (due()) {
      await saveProgress()
    }
  }

  const report = aggregateUsage(current.values(), resolver, signal)
  const failedWslDistros = new Set<string>()
  for (const path of unavailable) {
    const wsl = parseWslUncPath(path)
    if (wsl) {
      failedWslDistros.add(wsl.distro.toLowerCase())
    }
  }
  return {
    ...report,
    failedWslDistros: [...failedWslDistros],
    sources: [...current.values()],
    incomplete: unavailable.size > 0,
    wslReadFailed: failedWslDistros.size > 0
  }
}
