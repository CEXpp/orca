import { realpath } from 'node:fs/promises'
import { win32 } from 'node:path'
import {
  normalizeWindowsTranscriptPath,
  parseWslUncPath,
  toWindowsWslUncPath,
  uncRouteKey,
  wslUncDrivePathToWindows
} from '../../shared/file-access/wsl-paths'
import {
  areWorktreePathsEqual,
  canonicalWorktreePath,
  isWorktreePathDescendant
} from '../git/worktrees/catalog/worktree-path-comparison'
import { canonicalizeUsageWorktreePaths } from '../usage/worktree-attribution/usage-worktree-canonicalizer'
import {
  normalizeComparablePath,
  normalizeFsPath
} from '../usage/worktree-attribution/usage-path-comparison'
import type { UsageScanWorktreeRef } from '../usage/provider-lifecycle/usage-provider-contract'

/** Maps an event's `cwd` to the worktree that contains it, or null when it is outside every one. */
export type UsageWorktreeResolver = (cwd: string) => UsageScanWorktreeRef | null

// Resolving a historical UNC path could boot a stopped distro or contact a network share.
export async function resolveUsagePath(value: string): Promise<string> {
  if (process.platform === 'win32' && uncRouteKey(value)) {
    return value
  }
  return realpath(value).catch(() => value)
}

export function usageWslPath(value: string) {
  if (process.platform !== 'win32') {
    return null
  }
  const wsl = parseWslUncPath(value) ?? parseWslUncPath(normalizeWindowsTranscriptPath(value))
  if (!wsl) {
    return null
  }
  // Give both share aliases the same length before sorting nested worktrees.
  const unc = win32.resolve(toWindowsWslUncPath(wsl.linuxPath, wsl.distro))
  return { unc, drive: wslUncDrivePathToWindows(unc, wsl.distro) }
}

export function cwdProjectKey(cwd: string) {
  const wsl = usageWslPath(cwd)
  return wsl && !wsl.drive
    ? canonicalWorktreePath(wsl.unc)
    : normalizeComparablePath(wsl?.drive ?? cwd)
}

async function canonicalizePath(pathValue: string): Promise<string> {
  const resolved = await resolveUsagePath(pathValue)
  const wsl = usageWslPath(resolved)
  return wsl?.drive ?? wsl?.unc ?? normalizeFsPath(resolved)
}

/** Memoize per cwd within one scan to avoid events × worktrees attribution cost (STA-7724). */
export async function createUsageWorktreeResolver(
  worktrees: readonly UsageScanWorktreeRef[]
): Promise<UsageWorktreeResolver> {
  const canonicalized = await canonicalizeUsageWorktreePaths(worktrees, canonicalizePath)
  canonicalized.sort(
    (a, b) =>
      b.canonicalPath.length - a.canonicalPath.length || a.worktreeId.localeCompare(b.worktreeId)
  )
  // Most sessions run at a worktree root; skip the linear containment scan for those.
  const worktreeByPath = new Map<string, (typeof canonicalized)[number]>()
  for (const worktree of canonicalized) {
    const key = canonicalWorktreePath(worktree.canonicalPath)
    if (!worktreeByPath.has(key)) {
      worktreeByPath.set(key, worktree)
    }
  }
  const match = (cwd: string) => {
    const exact = worktreeByPath.get(canonicalWorktreePath(cwd))
    if (exact && areWorktreePathsEqual(exact.canonicalPath, cwd)) {
      return exact
    }
    return canonicalized.find(
      ({ canonicalPath }) =>
        areWorktreePathsEqual(canonicalPath, cwd) || isWorktreePathDescendant(cwd, canonicalPath)
    )
  }
  const worktreeByCwd = new Map<string, UsageScanWorktreeRef | null>()
  return (cwd) => {
    const memoized = worktreeByCwd.get(cwd)
    // Outside-worktree null results are cached too; only undefined misses.
    if (memoized !== undefined) {
      return memoized
    }
    const wsl = usageWslPath(cwd)
    // A distro root may also own a mounted directory without a matching Windows worktree.
    const resolved =
      (wsl?.drive ? match(wsl.drive) : null) ?? match(wsl?.unc ?? normalizeFsPath(cwd)) ?? null
    worktreeByCwd.set(cwd, resolved)
    return resolved
  }
}
