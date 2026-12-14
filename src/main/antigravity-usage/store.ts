import { join } from 'node:path'
import type {
  AntigravityUsageBreakdownKind,
  AntigravityUsageBreakdownRow,
  AntigravityUsageDailyPoint,
  AntigravityUsageRange,
  AntigravityUsageScope,
  AntigravityUsageSessionRow,
  AntigravityUsageSnapshot,
  AntigravityUsageSummary
} from '../../shared/agent-usage/analytics/antigravity-usage-types'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import type { AntigravityWslSources, UsageStoreHost } from '../usage/usage-store-host'
import { UsageProviderStoreLifecycle } from '../usage/provider-lifecycle/usage-provider-store-lifecycle'
import { combineSessions } from './aggregation'
import { shiftDay } from '../usage/reporting/range-query/usage-calendar-range'
import {
  scanAntigravityUsageViaWorker,
  splitUsageCacheFileViaWorker
} from '../usage/scan-worker/usage-scan-worker-spawn'
import {
  getAntigravityReportDay,
  getDefaultAntigravityUsageState,
  normalizeAntigravityUsageState
} from './persisted-state-normalization'
import {
  buildAntigravityUsageBreakdownRows,
  buildAntigravityUsageDailyPoints,
  buildAntigravityUsageRecentSessions,
  buildAntigravityUsageSummary
} from './snapshot-rollups'
import type { AntigravityUsagePersistedState } from './types'

type ScanResult = Awaited<ReturnType<typeof scanAntigravityUsageViaWorker>>

export class AntigravityUsageStore extends UsageProviderStoreLifecycle<
  'processedFiles',
  AntigravityUsagePersistedState,
  'hasAnyAntigravityData'
> {
  constructor(host: UsageStoreHost) {
    super(host, {
      logTag: '[antigravity-usage]',
      resolveCacheFile: () => join(host.userDataPath, 'orca-antigravity-usage.json'),
      createDefaultState: getDefaultAntigravityUsageState,
      normalizeState: normalizeAntigravityUsageState,
      sourceKey: 'processedFiles',
      dataPresenceKey: 'hasAnyAntigravityData',
      scan: async (worktrees, sourceCache) => {
        const signal = AbortSignal.any([host.signal, this.enabled.signal])
        this.state.worktreeFingerprint = null
        const wsl = (await host.antigravityWslSources?.(
          { retryDistros: this.state.failedWslDistros },
          signal
        )) ?? { confirmed: process.platform !== 'win32', geminiHomes: [] }
        signal.throwIfAborted()
        const pass = await scanAntigravityUsageViaWorker({
          operation: 'scan',
          providerId: 'antigravity',
          worktrees,
          sourceCache,
          userData: host.userDataPath,
          force: this.forceRead,
          signal,
          wsl
        })
        signal.throwIfAborted()
        const result = this.trackFailedDistros(wsl, pass)
        if (!wsl.confirmed || result.incomplete || result.wslReadFailed) {
          this.keepPartial(result)
          throw new Error(
            !wsl.confirmed || result.wslReadFailed
              ? 'Could not read all Antigravity usage in WSL. Refresh to retry.'
              : 'Could not read all Antigravity usage. Refresh to retry.'
          )
        }
        this.applyMetadata(result)
        return result
      },
      splitCacheFile: splitUsageCacheFileViaWorker
    })
  }

  private enabled = new AbortController()
  private forceRead = false

  override async setEnabled(enabled: boolean) {
    if (!enabled) {
      this.enabled.abort()
    } else if (this.enabled.signal.aborted) {
      this.enabled = new AbortController()
    }
    return super.setEnabled(enabled)
  }

  override stopScanAdmission() {
    this.enabled.abort()
    super.stopScanAdmission()
  }

  override async refresh(force = false) {
    await this.ensureLoaded()
    if (this.state.reportTimeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
      this.state.worktreeFingerprint = null
    }
    if (!force) {
      return super.refresh()
    }
    // A manual scan must reread files even if a cached scan was already in flight.
    await this.settleScansForShutdown()
    const report = this.state.sessions
    this.forceRead = true
    try {
      return await super.refresh(true)
    } catch (error) {
      if (this.state.sessions === report) {
        this.state.worktreeFingerprint = null
        await this.writeToDisk().catch(() => {})
      }
      throw error
    } finally {
      this.forceRead = false
    }
  }

  getSnapshot(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    recentSessionLimit = 10
  ): AntigravityUsageSnapshot {
    const rows = this.filtered(scope, range)
    const { daily, sessions } = rows
    return {
      scanState: this.getScanState(),
      summary: this.buildSummary(scope, range, rows),
      daily: buildAntigravityUsageDailyPoints(daily),
      modelBreakdown: buildAntigravityUsageBreakdownRows('model', scope, daily, sessions),
      projectBreakdown: buildAntigravityUsageBreakdownRows('project', scope, daily, sessions),
      recentSessions: buildAntigravityUsageRecentSessions(sessions, recentSessionLimit)
    }
  }

  async getSummary(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange
  ): Promise<AntigravityUsageSummary> {
    await this.refresh(false)
    return this.buildSummary(scope, range)
  }

  async getDaily(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange
  ): Promise<AntigravityUsageDailyPoint[]> {
    await this.refresh(false)
    return buildAntigravityUsageDailyPoints(this.getFilteredDaily(scope, this.inRange(range)))
  }

  async getBreakdown(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    kind: AntigravityUsageBreakdownKind
  ): Promise<AntigravityUsageBreakdownRow[]> {
    await this.refresh(false)
    const { daily, sessions } = this.filtered(scope, range)
    return buildAntigravityUsageBreakdownRows(kind, scope, daily, sessions)
  }

  async getRecentSessions(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    limit = 10
  ): Promise<AntigravityUsageSessionRow[]> {
    await this.refresh(false)
    return buildAntigravityUsageRecentSessions(
      this.getFilteredSessions(scope, this.inRange(range)),
      limit
    )
  }

  private applyMetadata(result: ScanResult) {
    this.state.scanState.coverage = result.coverage
    this.state.reportTimeZone = result.reportTimeZone
  }

  private keepPartial(result: ScanResult) {
    if (this.state.scanState.lastScanCompletedAt !== null) {
      return
    }
    this.applyMetadata(result)
    this.state.sessions = result.sessions
    this.state.dailyAggregates = result.dailyAggregates
  }

  private trackFailedDistros(wsl: AntigravityWslSources, result: ScanResult): ScanResult {
    // A cold read failure can leave no source cache entry to retry.
    const failed = new Set(this.state.failedWslDistros)
    for (const distro of wsl.unregisteredDistros ?? []) {
      failed.delete(distro)
    }
    for (const home of wsl.geminiHomes) {
      const path = parseWslUncPath(home)
      if (path) {
        failed.delete(path.distro.toLowerCase())
      }
    }
    for (const distro of result.failedWslDistros) {
      failed.add(distro.toLowerCase())
    }
    this.state.failedWslDistros = [...failed]
    return failed.size ? { ...result, wslReadFailed: true } : result
  }

  private buildSummary(
    scope: AntigravityUsageScope,
    range: AntigravityUsageRange,
    { daily, sessions } = this.filtered(scope, range)
  ): AntigravityUsageSummary {
    return buildAntigravityUsageSummary(scope, range, daily, sessions)
  }

  private inRange(range: AntigravityUsageRange) {
    if (range === 'all') {
      return () => true
    }
    const today = getAntigravityReportDay(new Date(), this.state.reportTimeZone)
    const cutoff = shiftDay(today, 1 - Number.parseInt(range, 10))
    return (day: string) => day >= cutoff && day <= today
  }

  private filtered(scope: AntigravityUsageScope, range: AntigravityUsageRange) {
    const includes = this.inRange(range)
    return {
      daily: this.getFilteredDaily(scope, includes),
      sessions: this.getFilteredSessions(scope, includes)
    }
  }

  private getFilteredDaily(scope: AntigravityUsageScope, includes: (day: string) => boolean) {
    return this.state.dailyAggregates.filter(
      (row) => includes(row.day) && (scope === 'all' || row.worktreeId !== null)
    )
  }

  private getFilteredSessions(scope: AntigravityUsageScope, includes: (day: string) => boolean) {
    return combineSessions(
      this.state.sessions.filter(
        (row) => includes(row.day) && (scope === 'all' || row.primaryWorktreeId !== null)
      )
    )
  }
}
