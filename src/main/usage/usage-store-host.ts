import type { AgentTokenUsageDaily } from '../../shared/telemetry/schemas/telemetry-agent-token-usage-schema'
import type { UsageWorktreeRef } from './worktree-attribution/usage-worktree-metadata'

export type UsageWorktreeCatalog = {
  repoIds: string[]
  worktreesByRepo: [string, UsageWorktreeRef[]][]
}

export type UsageTelemetryHost = {
  isEnabled(): Promise<boolean>
  capture(totals: AgentTokenUsageDaily): Promise<boolean>
}

export type AntigravityWslRequest = {
  retryDistros?: string[]
}

export type AntigravityWslSources = {
  confirmed: boolean
  geminiHomes: string[]
  unregisteredDistros?: string[]
}

export type UsageStoreHost = {
  signal: AbortSignal
  userDataPath: string
  readCatalog(): Promise<UsageWorktreeCatalog>
  claudeProfileDirs(): Promise<string[]>
  antigravityWslSources?(
    request: AntigravityWslRequest,
    signal: AbortSignal
  ): Promise<AntigravityWslSources>
  openCodeAccountDataDirs(): Promise<string[]>
  telemetry: UsageTelemetryHost
}
