import { basename, dirname, join, sep } from 'node:path'
import {
  ANTIGRAVITY_ACP_HOME,
  ANTIGRAVITY_HISTORY_ROOTS
} from '../../shared/agent-session/lifecycle/provider-handles/antigravity-session-origin'
import {
  createAntigravityWorkspaceResolver,
  type AntigravityWorkspaceTarget,
  readLocalAntigravityHistory
} from '../ai-vault/scanners/antigravity/session-scanner-antigravity-history'
import { readAntigravityOpeningPrompt } from '../ai-vault/scanners/antigravity/session-scanner-antigravity-parser'
import { isMissingTranscriptPathError } from '../ai-vault/discovery/session-path-absence'
import { waitForPromiseWithSignal } from '../../shared/concurrency/abort-signal-reason'
import { isPosixAbsolutePath } from '../../shared/file-access/cross-platform-path'
import {
  foldWslUncPathCaseInsensitiveParts,
  parseWslUncPath,
  toWindowsWslUncPath
} from '../../shared/file-access/wsl-paths'
import { parseJsonObject } from '../ai-vault/parsing/session-json-object'
import { cwdProjectKey, resolveUsagePath } from './workspace-attribution'
import {
  wslGatedLstat,
  wslGatedReadFile
} from '../native-chat/transcript-filesystem/wsl-transcript-fs-access'
import { validCall } from './measured-calls'
import type { CachedConversation, Source } from './conversation-sources'

// Older CLI histories may keep the workspace only in history.jsonl or the metadata index.
export type PromptWorkspaceResult = { cwd: string | null; promptHash: string | null }
export type PromptWorkspace = (source: Source) => Promise<PromptWorkspaceResult | undefined>

export async function resolveLegacyWorkspaces(
  root: string,
  sources: Source[],
  workspaces: Map<string, string>,
  promptLookups: Map<string, PromptWorkspace>,
  { signal, onProgress }: { signal?: AbortSignal; onProgress: () => void }
) {
  if (!ANTIGRAVITY_HISTORY_ROOTS.some((name) => name === basename(root))) {
    return false
  }
  const history = join(root, 'history.jsonl')
  const cache = join(root, 'cache')
  let unavailable = false
  const readHistory = async (path: string) => {
    try {
      if (dirname(path) === cache && !(await wslGatedLstat(cache, 'scan', signal)).isDirectory()) {
        return null
      }
      if (!(await wslGatedLstat(path, 'scan', signal)).isFile()) {
        return null
      }
      return await readLocalAntigravityHistory(
        path,
        signal,
        () => {
          unavailable = true
        },
        { retryDenied: true }
      )
    } catch (error) {
      signal?.throwIfAborted()
      if (!isMissingTranscriptPathError(error)) {
        unavailable = true
      }
      return null
    }
  }
  let lastPromptHash: string | null = null
  const resolver = createAntigravityWorkspaceResolver(readHistory, undefined, {
    async readOpeningPrompt(path, onError) {
      try {
        if ((await wslGatedLstat(path, 'scan', signal)).isFile()) {
          const opening = await readAntigravityOpeningPrompt(path, signal, onError)
          lastPromptHash = opening?.hash ?? null
          return opening
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (!isMissingTranscriptPathError(error)) {
          onError?.()
        }
      }
      return undefined
    },
    onMetadataReadFailure: () => {
      unavailable = true
    }
  })
  const lookup = async (source: Source, allowOpeningPromptRead: boolean) => {
    const filePath = source.chunks?.length ? join(source.path, source.chunks[0]!) : source.path
    const { cwd } = await resolver.enrich<AntigravityWorkspaceTarget>(
      { agent: 'antigravity', filePath, sessionId: source.id, cwd: null },
      history,
      { allowOpeningPromptRead }
    )
    return cwd
  }
  const checked = new Set<string>()
  for (const source of sources) {
    if (workspaces.has(source.id) || checked.has(source.id)) {
      continue
    }
    signal?.throwIfAborted()
    checked.add(source.id)
    const cwd = await lookup(source, false)
    onProgress()
    if (cwd) {
      workspaces.set(source.id, cwd)
    }
  }
  if (!unavailable && checked.size) {
    promptLookups.set(root, async (source) => {
      unavailable = false
      lastPromptHash = null
      const cwd = await lookup(source, true)
      return unavailable ? undefined : { cwd, promptHash: lastPromptHash }
    })
  }
  return unavailable
}

async function readWorkspaceMetadata(source: Source, signal?: AbortSignal) {
  let found = false
  try {
    const directory = join(source.root, 'conversations')
    if (!(await wslGatedLstat(directory, 'scan', signal)).isDirectory()) {
      return null
    }
    const meta = join(directory, `${source.id}.meta`)
    const stat = await wslGatedLstat(meta, 'scan', signal)
    if (!stat.isFile() || stat.size > 65536) {
      return undefined
    }
    found = true
    const data = parseJsonObject(await wslGatedReadFile(meta, 'utf8', 'scan', signal))
    if (!data || (data.cwd != null && typeof data.cwd !== 'string')) {
      return undefined
    }
    return data.cwd?.trim() || null
  } catch (error) {
    signal?.throwIfAborted()
    return !found && isMissingTranscriptPathError(error) ? null : undefined
  }
}

// ACP writes its actual session directory in the sidecar, even when a summary exists.
export async function conversationCwd(source: Source, signal?: AbortSignal) {
  let cwd = source.cwd
  const parent = basename(dirname(source.root))
  const acp =
    basename(source.root) === ANTIGRAVITY_ACP_HOME ||
    parent === 'agy-sessions' ||
    parent === 'sessions'
  if (!cwd || acp) {
    const metadata = await readWorkspaceMetadata(source, signal)
    if (metadata === undefined) {
      return undefined
    }
    cwd = metadata ?? cwd
  }
  if (!cwd) {
    return source.workspaceUnavailable ? undefined : null
  }
  return resolveConversationPath(source.root, cwd, signal)
}

export async function inferSelectedWorkspace(
  selected: CachedConversation,
  sources: Source[],
  promptLookups: Map<string, PromptWorkspace>,
  offline: Set<string>,
  resolveFallback: (
    source: Source,
    signal?: AbortSignal
  ) => Promise<Source | { unavailablePath: string } | null>,
  signal?: AbortSignal
) {
  if (selected.cwd || selected.failedRead || offline.has(selected.path)) {
    return null
  }
  const lookup = promptLookups.get(selected.root)
  if (!lookup) {
    return null
  }
  const candidates: Source[] = []
  if (!selected.database) {
    candidates.push(selected)
  } else {
    for (const log of sources) {
      if (log.database || log.root !== selected.root || offline.has(log.path)) {
        continue
      }
      candidates.push(log)
      if (log.fallbackPath) {
        const chunks = await resolveFallback(log, signal)
        if (chunks && 'unavailablePath' in chunks) {
          return selected
        }
        if (chunks) {
          candidates.push(chunks)
        }
      }
    }
  }
  // Only infer a database's workspace when all prompt-bearing sibling logs agree.
  let matched: { key: string; cwd: string } | null = null
  let conflict = false
  for (const candidate of candidates) {
    const inferred = await lookup(candidate)
    if (inferred === undefined) {
      return selected
    }
    if (conflict || (!inferred.promptHash && !inferred.cwd)) {
      continue
    }
    if (!inferred.cwd) {
      conflict = true
      continue
    }
    const resolved = await resolveConversationPath(selected.root, inferred.cwd, signal)
    const key = cwdProjectKey(resolved)
    if (!matched) {
      matched = { key, cwd: resolved }
    } else if (matched.key !== key) {
      conflict = true
    }
  }
  if (matched && !conflict) {
    selected.cwd = matched.cwd
  }
  return null
}

function resolveConversationPath(root: string, cwd: string, signal?: AbortSignal) {
  const share = process.platform === 'win32' && parseWslUncPath(root)
  if (share && isPosixAbsolutePath(cwd)) {
    return toWindowsWslUncPath(cwd, share.distro)
  }
  return waitForPromiseWithSignal(resolveUsagePath(cwd), signal)
}

export function historyPathKey(path: string) {
  return foldWslUncPathCaseInsensitiveParts(path) ?? path
}

function validSnapshot(entry: CachedConversation) {
  return (
    !!entry &&
    typeof entry.path === 'string' &&
    typeof entry.root === 'string' &&
    typeof entry.id === 'string' &&
    typeof entry.database === 'boolean' &&
    (entry.cwd === null || typeof entry.cwd === 'string') &&
    [entry.mtimeMs, entry.walMtimeMs].every(
      (value) => Number.isFinite(value) && Math.abs(value) <= 8.64e15
    ) &&
    [entry.size, entry.walSize].every((value) => Number.isSafeInteger(value) && value >= 0) &&
    (entry.fileIdentity === undefined || typeof entry.fileIdentity === 'string') &&
    (entry.incomplete === undefined || typeof entry.incomplete === 'boolean') &&
    (entry.failedRead === undefined || typeof entry.failedRead === 'boolean') &&
    Array.isArray(entry.ancestorIds) &&
    entry.ancestorIds.every((id) => typeof id === 'string') &&
    Array.isArray(entry.calls) &&
    entry.calls.every(validCall)
  )
}

// Reuse the current UNC spelling without folding case in a Linux path.
export function alignHistoryRoots(
  records: CachedConversation[],
  roots: string[],
  unregistered: readonly string[]
) {
  const current = new Map(roots.map((root) => [historyPathKey(root), root]))
  const removed = new Set(unregistered)
  const cached = new Map<string, CachedConversation>()
  for (const entry of records) {
    if (!validSnapshot(entry)) {
      continue
    }
    const root = current.get(historyPathKey(entry.root))
    if (
      !root &&
      removed.size &&
      removed.has(parseWslUncPath(entry.root)?.distro.toLowerCase() ?? '')
    ) {
      continue
    }
    if (!root || root === entry.root) {
      cached.set(entry.path, entry)
    } else if (entry.path.startsWith(entry.root + sep)) {
      const path = root + entry.path.slice(entry.root.length)
      cached.set(path, { ...entry, root, path })
    }
  }
  return cached
}
