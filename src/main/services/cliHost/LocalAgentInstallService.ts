import type { ChildProcess } from 'node:child_process'
import { access, lstat, realpath, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

import { valid, gt } from 'semver'

import { application } from '@application'
import type { CliInstallPlan } from '@cherrystudio/agent-runtime/cli'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { resolveLocalContext } from '@main/ai/agentSession/localContext'
import { inspectAgentInstallation, selectAvailableInstallation } from '@main/ai/runtime/cli/installedCli'
import { readInstalledPackageVersion, resolveInstalledExecutable } from '@main/ai/runtime/cli/installedVersion'
import { resolveRequiredRuntime } from '@main/ai/runtime/cli/runtimeDependency'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { stripInheritedCherryProxyMarkers } from '@main/services/proxy/agentProxyEnvironment'
import { withWindowsPowerShellProxy } from '@main/services/proxy/powerShellProxy'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { regionService } from '@main/services/RegionService'
import { mergeBinaryExecutionEnv, mergePathPrefixes } from '@main/utils/binaryEnv'
import { isManagedBinaryPath } from '@main/utils/binaryResolver'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import { CHINA_NPM_REGISTRY, CHINA_PIP_INDEXES, OFFICIAL_NPM_REGISTRY } from '@main/utils/packageRegistry'
import {
  createOutputTail,
  crossPlatformSpawn,
  terminateProcessTree,
  waitForProcessExit
} from '@main/utils/processRunner'
import { getRawShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import {
  getLocalAgentPresetByCliTool,
  LOCAL_CLI_AGENT_PRESETS,
  type LocalAgentPreset,
  type LocalCliAgentPreset,
  type LocalAgentInstallResult,
  type LocalAgentUninstallComponent,
  type LocalAgentUninstallResult
} from '@shared/ai/localAgent'
import { CODE_CLI_TOOL_PRESET_BY_EXECUTABLE, type CodeCliToolPreset } from '@shared/data/presets/codeCliTools'
import type { BinaryInstallByNameRequest } from '@shared/types/binary'
import { LOCAL_AGENT_WEB_UI_IDS } from '@shared/types/managedTool'
import { SingleFlight } from '@shared/utils/async'
import { redactSecretText } from '@shared/utils/redaction'

import { installBinaryAgent } from './installBinary'
import {
  cliInstallers,
  cliSelfUpgraders,
  customRemoval,
  isAgentHostRunning,
  stopAgentHostForUninstall
} from './installPolicy'
import { resolveInstallRecipe, resolveCliInstallRecipe } from './installRecipe'
import { getBinaryAgentInstallation, ownsNpmExecutable, ownsUvExecutable, uninstallBinaryAgent } from './uninstall'
import {
  detectHomebrewUpgradeCommand,
  findSiblingNpmPrefix,
  ownsPnpmExecutable,
  resolveBunGlobalRoot
} from './upgradeOwnership'

type PackageUpgradePlan = {
  kind: 'package'
  manager: 'npm' | 'pnpm' | 'bun' | 'uv'
  command: string
  package: string
  args: string[]
}

type UpgradePlan =
  | { kind: 'binary'; recipe: Extract<CliInstallPlan, { manager: 'binary' }> }
  | { kind: 'self'; command: string; args: string[]; fallbackArgs?: string[] }
  | PackageUpgradePlan

const logger = loggerService.withContext('LocalAgentInstallService')
type InstallTarget = Pick<
  LocalCliAgentPreset,
  | 'id'
  | 'executable'
  | 'aliases'
  | 'npmPackage'
  | 'requiredRuntime'
  | 'terminalCli'
  | 'modelDependencies'
  | 'minimumAcpVersion'
> & {
  protocol?: LocalCliAgentPreset['protocol']
  cli?: CodeCliToolPreset
}

const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const PROXY_ENDPOINT_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'socks_proxy', 'grpc_proxy'])
const AUTO_UPDATE_SCHEDULE_ID = 'local-agent-install:auto-update'
const INITIAL_AUTO_UPDATE_DELAY_MS = 30_000
const AUTO_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000
const AUTO_UPDATE_JITTER_RATIO = 0.15

function mergeProxyBypassValues(shellValue: string, appValue: string): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const raw of [shellValue, appValue]) {
    for (const entry of raw.split(/[;,]/)) {
      const token = entry.trim()
      if (!token) continue
      if (token === '*') return '*'
      const normalized = token.toLowerCase()
      if (seen.has(normalized)) continue
      seen.add(normalized)
      merged.push(token)
    }
  }
  return merged.join(',')
}

function deleteEmptyCaseVariants(env: Record<string, string>, targetKey: string): void {
  const lower = targetKey.toLowerCase()
  for (const existingKey of Object.keys(env)) {
    if (existingKey !== targetKey && existingKey.toLowerCase() === lower && env[existingKey].trim() === '') {
      delete env[existingKey]
    }
  }
}

export function mergeInstallProxyEnv(
  shellEnv: Record<string, string>,
  processEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const hasShellProxy = Object.entries(shellEnv).some(
    ([key, value]) => PROXY_ENDPOINT_KEYS.has(key.toLowerCase()) && value.trim() !== ''
  )
  if (hasShellProxy) return shellEnv
  const appProxyEnv = stripInheritedCherryProxyMarkers(getProxyEnvironment(processEnv))
  const entries = Object.entries(appProxyEnv).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== ''
  )
  if (!entries.length) return shellEnv
  const merged = { ...shellEnv }
  const bypassEntries: Array<[string, string]> = []
  for (const [key, value] of entries) {
    if (key.toLowerCase() === 'no_proxy') {
      bypassEntries.push([key, value])
      continue
    }
    deleteEmptyCaseVariants(merged, key)
    merged[key] = value
  }
  if (bypassEntries.length > 0) {
    const shellBypassKeys = Object.keys(merged).filter((key) => key.toLowerCase() === 'no_proxy')
    const nonEmptyShellBypassKeys = shellBypassKeys.filter((key) => merged[key].trim() !== '')
    const firstShellBypassKey = nonEmptyShellBypassKeys[0]
    const shellFallback = firstShellBypassKey ? merged[firstShellBypassKey] : ''
    const appBypass = new Map(bypassEntries)
    const appFallback = bypassEntries[0][1]
    for (const key of shellBypassKeys) {
      if (merged[key].trim() === '') delete merged[key]
    }
    // POSIX clients can give different precedence to NO_PROXY and no_proxy.
    for (const key of new Set([...nonEmptyShellBypassKeys, ...appBypass.keys()])) {
      merged[key] = mergeProxyBypassValues(merged[key] ?? shellFallback, appBypass.get(key) ?? appFallback)
    }
  }
  return merged
}

const MAX_ERROR_DETAIL_CHARS = 2000

function keepErrorDetailTail(text: string): string {
  const start = Math.max(0, text.length - MAX_ERROR_DETAIL_CHARS)
  const first = text.charCodeAt(start)
  // A low surrogate at the cut starts mid-pair; drop it so the tail stays well-formed UTF-16.
  return text.slice(start + (start > 0 && first >= 0xdc00 && first <= 0xdfff ? 1 : 0))
}

export function formatInstallErrorDetail(raw: string): string {
  const redacted = redactSecretText(raw)
  const lines = redacted.split(/\r?\n/)
  const hasNpmError = lines.some((line) => /^npm (?:error|ERR!)(?:\s|$)/.test(line.trimStart()))
  const filtered = hasNpmError
    ? lines.filter((line) => !/^npm (?:warn|WARN) cleanup(?:\s|$)/.test(line.trimStart()))
    : lines
  return keepErrorDetailTail(filtered.join('\n').trim())
}

// DSH's 455-package graph needs ~12 min for resolution alone; the shared 15-min
// system budget truncates downloads on Windows + AV and drops dsh-scope.
// Managed repair uses BinaryManager's 30-minute budget, so the system
// fallback and npm-owned system upgrades for DSH also get the extended
// budget (#19313).
const DSH_SYSTEM_INSTALL_TIMEOUT_MS = 30 * 60_000
const isDshTarget = (preset: Pick<InstallTarget, 'id' | 'executable'>) =>
  preset.id === 'deepseek-harness' || preset.executable === 'dsh'

function classifyInstallFailureReason(detail: string): 'package_resolution' | 'incompatible_runtime' | 'failed' {
  if (/^\s*npm (?:error|ERR!) (?:code EBADENGINE\b|engine Unsupported engine\b)/m.test(detail)) {
    return 'incompatible_runtime'
  }
  if (
    /^\s*npm (?:error|ERR!) (?:code (?:ETARGET|E404)\b|(?:notarget|404)\b)/m.test(detail) ||
    /^\s*(?:×\s*)?No solution found when resolving dependencies\b/m.test(detail) ||
    /^\s*(?:╰─▶\s*)?Because .+ was not found in the package registry\b/m.test(detail)
  ) {
    return 'package_resolution'
  }
  return 'failed'
}

@Injectable('LocalAgentInstallService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager'])
export class LocalAgentInstallService extends BaseService {
  private readonly operations = new Map<
    string,
    { presetId: string; version?: string; systemOnly: boolean; promise: Promise<LocalAgentInstallResult> }
  >()
  private readonly removals = new Map<string, Promise<LocalAgentUninstallResult>>()
  private readonly children = new Set<ChildProcess>()
  private readonly failedAutoUpgradeVersions = new Map<string, string>()
  private readonly busyInstallResults = new WeakSet<LocalAgentInstallResult>()
  private readonly inFlightAutoUpgrades = new Set<string>()
  private readonly backgroundTasks = new Set<Promise<void>>()
  private readonly executableRevisions = new Map<string, number>()
  private readonly launchLeases = new Map<string, number>()
  private readonly launchLeaseWaiters = new Set<() => void>()
  private readonly autoUpdateFlight = new SingleFlight<void>()
  private abort = new AbortController()
  private hasReachedAllReady = false
  private autoUpdateRerunRequested = false
  private autoUpdateSchedule?: Disposable

  protected onInit() {
    this.abort = new AbortController()
    this.autoUpdateRerunRequested = false
    this.registerDisposable(() => this.unregisterAutoUpdateSchedule())
  }

  protected onReady() {
    // onAllReady runs once per service instance; re-bind preference subscription and schedule across restart().
    if (this.hasReachedAllReady) this.startAutoUpdateLifecycle()
  }

  protected onAllReady() {
    this.hasReachedAllReady = true
    this.startAutoUpdateLifecycle()
  }

  private startAutoUpdateLifecycle(): void {
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.code_cli.auto_update', (enabled) => {
        if (this.abort.signal.aborted) return
        if (enabled) {
          this.failedAutoUpgradeVersions.clear()
          if (this.autoUpdateFlight.isRunning) this.autoUpdateRerunRequested = true
          this.scheduleAutoUpdate(0)
        } else {
          this.autoUpdateRerunRequested = false
          this.unregisterAutoUpdateSchedule()
        }
      })
    )
    if (this.isAutoUpdateEnabled()) {
      this.scheduleAutoUpdate(INITIAL_AUTO_UPDATE_DELAY_MS)
    }
  }

  onLocalAgentEnabled(presetId?: string): void {
    if (!presetId || this.abort.signal.aborted || !this.isAutoUpdateEnabled()) return
    this.trackBackgroundTask(this.checkAndAutoUpgradePreset(presetId))
  }

  private trackBackgroundTask(promise: Promise<void>): void {
    const tracked = promise
      .catch((error) => {
        logger.warn('Background local agent task failed', { error })
      })
      .finally(() => {
        this.backgroundTasks.delete(tracked)
      })
    this.backgroundTasks.add(tracked)
  }

  private checkEnabledAgentsForAutoUpdate(): Promise<void> {
    return this.autoUpdateFlight.run(async () => {
      do {
        this.autoUpdateRerunRequested = false
        try {
          if (this.abort.signal.aborted || !this.isAutoUpdateEnabled()) return
          this.failedAutoUpgradeVersions.clear()
          const presetIds = this.getEnabledAutoUpgradablePresetIds()
          if (!presetIds.length) continue
          let registryPromise: Promise<unknown> | undefined
          const getRegistry = () => (registryPromise ??= this.fetchRegistry())
          for (const presetId of presetIds) {
            if (this.abort.signal.aborted || !this.isAutoUpdateEnabled()) break
            await this.checkAndAutoUpgradePreset(presetId, getRegistry)
          }
        } catch (error) {
          logger.warn('Scheduled local agent auto-update check failed', { error })
        }
      } while (this.autoUpdateRerunRequested && !this.abort.signal.aborted && this.isAutoUpdateEnabled())
    })
  }

  install(presetId: string, targetVersion?: string, systemOnly = false): Promise<LocalAgentInstallResult> {
    this.failedAutoUpgradeVersions.delete(presetId)
    const target = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    return target && !target.retired
      ? this.installTarget(target, targetVersion, systemOnly)
      : Promise.resolve({ ok: false, reason: 'unsupported' })
  }

  installCli({ name, targetVersion }: BinaryInstallByNameRequest): Promise<LocalAgentInstallResult> {
    const cli = CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[name]
    if (!cli) return Promise.resolve({ ok: false, reason: 'unsupported' })
    this.failedAutoUpgradeVersions.delete(getLocalAgentPresetByCliTool(cli.id)?.id ?? cli.id)
    // `installCli` is the global-install entry (cli_install tool, CodeCliService,
    // binary.install_tool): Code CLI presets install into the user's system, so
    // it must stay systemOnly. The managed DSH repair in performInstall is owned
    // by the Code page Install/Upgrade actions (install() with systemOnly false);
    // routing a global request through it would succeed via a managed mise copy
    // (repairBrokenManagedDsh) without installing DSH globally (#19313).
    return this.installTarget({ id: cli.id, executable: name, cli }, targetVersion, true)
  }

  private affectedLocalPresetIds(target: InstallTarget): string[] {
    const ids = new Set<string>()
    const mapped = getLocalAgentPresetByCliTool(target.id)?.id
    if (mapped) ids.add(mapped)
    ids.add(target.id)
    for (const preset of LOCAL_CLI_AGENT_PRESETS) {
      if (preset.executable === target.executable || preset.terminalCli?.executable === target.executable) {
        ids.add(preset.id)
      }
    }
    return [...ids]
  }

  private bumpExecutableRevision(executable: string): void {
    this.executableRevisions.set(executable, (this.executableRevisions.get(executable) ?? 0) + 1)
  }

  private installTarget(
    target: InstallTarget,
    targetVersion?: string,
    systemOnly = false
  ): Promise<LocalAgentInstallResult> {
    if (this.removals.size) return Promise.resolve({ ok: false, reason: 'failed' })
    const pending = this.operations.get(target.executable)
    if (pending)
      return pending.version === targetVersion && pending.systemOnly === systemOnly
        ? pending.promise
        : Promise.resolve({ ok: false, reason: 'failed' })
    const executables = this.installTargetExecutables(target)
    const run = this.hasActiveLaunchLease(executables)
      ? this.waitForLaunchLeases(executables, this.abort.signal).then((ready) => {
          if (!ready) return { ok: false as const, reason: 'stopping' as const }
          this.bumpExecutableRevision(target.executable)
          return this.performInstall(target, targetVersion, systemOnly)
        })
      : (() => {
          this.bumpExecutableRevision(target.executable)
          return this.performInstall(target, targetVersion, systemOnly)
        })()
    const operation = run
      .then((result) => {
        if (result.ok) {
          application.getExisting('BinaryManager')?.invalidateMiseInstallsCache?.()
          void application
            .getExisting('AgentSessionRuntimeService')
            ?.onLocalPresetChanged?.(this.affectedLocalPresetIds(target))
            ?.catch(() => {})
        }
        return result
      })
      .finally(() => {
        this.operations.delete(target.executable)
        this.bumpExecutableRevision(target.executable)
        this.publishInstallingState()
      })
    this.operations.set(target.executable, {
      presetId: target.id,
      version: targetVersion,
      systemOnly,
      promise: operation
    })
    this.publishInstallingState()
    return operation
  }

  private publishInstallingState(): void {
    if (this.abort.signal.aborted) return
    const installing: Partial<Record<LocalAgentPreset['id'], { targetVersion?: string }>> = Object.fromEntries(
      [...this.operations.values()].map(({ presetId, version }) => [
        getLocalAgentPresetByCliTool(presetId)?.id ?? presetId,
        version ? { targetVersion: version } : {}
      ])
    )
    application.get('CacheService').setShared('feature.local_agent.installing', installing)
  }

  private isAutoUpdateEnabled(): boolean {
    return application.get('PreferenceService').get('feature.code_cli.auto_update') === true
  }

  private scheduleAutoUpdate(delayMs: number): void {
    if (!this.hasReachedAllReady || this.abort.signal.aborted) return
    this.unregisterAutoUpdateSchedule()
    const currentSchedule = application
      .get('SchedulerService')
      .registerSchedule(AUTO_UPDATE_SCHEDULE_ID, { kind: 'once', at: Date.now() + delayMs }, async () => {
        if (this.autoUpdateSchedule === currentSchedule) this.autoUpdateSchedule = undefined
        await this.checkEnabledAgentsForAutoUpdate()
        if (this.hasReachedAllReady && !this.abort.signal.aborted && this.isAutoUpdateEnabled()) {
          this.scheduleAutoUpdate(this.nextAutoUpdateDelayMs())
        }
      })
    this.autoUpdateSchedule = currentSchedule
  }

  private unregisterAutoUpdateSchedule(): void {
    this.autoUpdateSchedule?.dispose()
    this.autoUpdateSchedule = undefined
  }

  private nextAutoUpdateDelayMs(): number {
    return Math.round(AUTO_UPDATE_INTERVAL_MS * (1 + (Math.random() * 2 - 1) * AUTO_UPDATE_JITTER_RATIO))
  }

  private getEnabledAutoUpgradablePresetIds(): string[] {
    const presetIds = new Set<string>()
    for (const agent of agentService.listAgents().agents) {
      if (agent.type !== 'local' || agent.deletedAt) continue
      const runtime = agent.localRuntime
      if (!runtime?.enabled || !runtime.presetId || runtime.executableOverride) continue
      if (LOCAL_CLI_AGENT_PRESETS.some((preset) => preset.id === runtime.presetId && !preset.retired)) {
        presetIds.add(runtime.presetId)
      }
    }
    return [...presetIds]
  }

  private findEnabledAutoUpgradablePreset(presetId: string): LocalCliAgentPreset | undefined {
    const preset = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId && !entry.retired)
    if (!preset) return undefined
    const enabled = agentService
      .listAgents()
      .agents.some(
        (agent) =>
          agent.type === 'local' &&
          !agent.deletedAt &&
          agent.localRuntime?.enabled === true &&
          agent.localRuntime.presetId === presetId &&
          !agent.localRuntime.executableOverride
      )
    return enabled ? preset : undefined
  }

  private async checkAndAutoUpgradePreset(presetId: string, getRegistry?: () => Promise<unknown>): Promise<void> {
    if (this.abort.signal.aborted || !this.isAutoUpdateEnabled()) return
    const preset = this.findEnabledAutoUpgradablePreset(presetId)
    if (!preset || this.removals.size || this.operations.has(preset.executable)) return
    const version = await this.resolveVersion(presetId, true, getRegistry)
    if (version.canUpgrade && 'latest' in version && version.latest) {
      await this.maybeAutoUpgrade(presetId, version.latest)
    }
  }

  private async maybeAutoUpgrade(presetId: string, targetVersion: string): Promise<void> {
    if (this.abort.signal.aborted || !this.isAutoUpdateEnabled() || this.inFlightAutoUpgrades.has(presetId)) return
    const preset = this.findEnabledAutoUpgradablePreset(presetId)
    if (!preset) return
    if (this.failedAutoUpgradeVersions.get(presetId) === targetVersion) return
    if (this.removals.size || this.operations.has(preset.executable)) return
    if (this.isPresetBusy([presetId])) {
      logger.debug('Skipping auto-update while local agent host or session is active', { presetId, targetVersion })
      return
    }
    this.inFlightAutoUpgrades.add(presetId)
    try {
      const revision = this.executableRevisions.get(preset.executable) ?? 0
      // Another upgrade may finish while this lookup is delayed, so revalidate the installed version first.
      const installed = await this.inspectInstalledVersion(preset)
      if (!installed?.current || !valid(installed.current) || !valid(targetVersion)) return
      if (!gt(targetVersion, installed.current)) {
        logger.debug('Skipping auto-update; installed CLI is already at or above the target version', {
          presetId,
          targetVersion,
          current: installed.current
        })
        return
      }
      if (
        (this.executableRevisions.get(preset.executable) ?? 0) !== revision ||
        this.abort.signal.aborted ||
        !this.isAutoUpdateEnabled() ||
        this.failedAutoUpgradeVersions.get(presetId) === targetVersion ||
        this.removals.size ||
        this.operations.has(preset.executable) ||
        !this.findEnabledAutoUpgradablePreset(presetId) ||
        this.isPresetBusy([presetId])
      )
        return
      const result = await this.installTarget(preset, targetVersion, false)
      if (result.ok) {
        const after = await this.inspectInstalledVersion(preset)
        if (after?.current && valid(after.current) && !gt(targetVersion, after.current)) {
          this.failedAutoUpgradeVersions.delete(presetId)
          logger.info('Auto-upgraded local agent CLI', { presetId, targetVersion, current: after.current })
          return
        }
        this.failedAutoUpgradeVersions.set(presetId, targetVersion)
        logger.warn('Local agent CLI auto-update exited cleanly without advancing to target version', {
          presetId,
          targetVersion,
          current: after?.current
        })
        return
      }
      if (result.reason === 'stopping' || this.busyInstallResults.has(result)) {
        logger.debug('Deferred auto-update for local agent CLI', { presetId, targetVersion, reason: result.reason })
        return
      }
      this.failedAutoUpgradeVersions.set(presetId, targetVersion)
      logger.warn('Local agent CLI auto-update failed', {
        presetId,
        targetVersion,
        reason: result.reason,
        detail: result.detail
      })
    } finally {
      this.inFlightAutoUpgrades.delete(presetId)
    }
  }

  private installTargetExecutables(target: InstallTarget): string[] {
    return [
      ...new Set(
        [target.executable, target.terminalCli?.executable, target.cli?.executable].filter(
          (executable): executable is string => !!executable
        )
      )
    ]
  }

  private presetExecutables(presetId: string): string[] {
    const preset = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    if (preset) {
      return [
        ...new Set(
          [preset.executable, preset.terminalCli?.executable].filter((executable): executable is string => !!executable)
        )
      ]
    }
    const cli = presetId.startsWith('cli:') ? CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[presetId.slice(4)] : undefined
    return cli ? [cli.executable] : []
  }

  private hasActiveLaunchLease(executables: readonly string[]): boolean {
    return executables.some((executable) => (this.launchLeases.get(executable) ?? 0) > 0)
  }

  private notifyLaunchLeaseWaiters(): void {
    for (const check of [...this.launchLeaseWaiters]) check()
  }

  private waitForLaunchLeases(executables: readonly string[], signal?: AbortSignal): Promise<boolean> {
    const ready = () => !this.hasActiveLaunchLease(executables)
    if (ready()) return Promise.resolve(!signal?.aborted)
    return new Promise<boolean>((resolve) => {
      const finish = (result: boolean) => {
        this.launchLeaseWaiters.delete(check)
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = () => finish(false)
      const check = () => {
        if (ready()) finish(true)
      }
      this.launchLeaseWaiters.add(check)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  /**
   * Shared launch lease: blocks install/update/uninstall while a launch resolves its executable,
   * and waits for active mutations to release before mutating.
   */
  acquirePresetLaunchLease(presetId: string): Disposable {
    const executables = this.presetExecutables(presetId)
    if (executables.some((executable) => this.removals.has(executable))) {
      throw new Error('Local agent is being uninstalled')
    }
    if (executables.some((executable) => this.operations.has(executable))) {
      throw new Error('Local agent is being updated')
    }
    for (const executable of executables) {
      this.launchLeases.set(executable, (this.launchLeases.get(executable) ?? 0) + 1)
    }
    let disposed = false
    return {
      dispose: () => {
        if (disposed) return
        disposed = true
        for (const executable of executables) {
          const count = this.launchLeases.get(executable) ?? 0
          if (count <= 1) this.launchLeases.delete(executable)
          else this.launchLeases.set(executable, count - 1)
        }
        this.notifyLaunchLeaseWaiters()
      }
    }
  }

  isUninstalling(presetId: string): boolean {
    const preset = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    return (
      !!preset && [preset.executable, preset.terminalCli?.executable].some((name) => name && this.removals.has(name))
    )
  }

  async getUninstallComponents(presetId: string, expectedPath: string): Promise<LocalAgentUninstallComponent[]> {
    const preset = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    return preset
      ? (await this.resolveUninstallComponents(preset, expectedPath)).map(({ executable, path }) => ({
          executable,
          path
        }))
      : []
  }

  uninstall(
    presetId: string,
    expectedPath: string,
    expectedComponents?: LocalAgentUninstallComponent[]
  ): Promise<LocalAgentUninstallResult> {
    const target = LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    return target
      ? this.uninstallTarget(target, expectedPath, expectedComponents)
      : Promise.resolve({ ok: false, reason: 'unsupported' })
  }

  uninstallCli(name: string, expectedPath: string): Promise<LocalAgentUninstallResult> {
    const cli = CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[name]
    return cli
      ? this.uninstallTarget({ id: cli.id, executable: name, cli }, expectedPath)
      : Promise.resolve({ ok: false, reason: 'unsupported' })
  }

  private async resolveUninstallComponents(target: InstallTarget, expectedPath: string) {
    const primary = await this.detect(target)
    if (primary.source === 'none' || primary.path !== expectedPath) return []
    const presets = target.cli
      ? LOCAL_CLI_AGENT_PRESETS.filter(
          (preset) => preset.executable === target.executable || preset.terminalCli?.executable === target.executable
        )
      : [target]
    const targets = new Map<string, InstallTarget>([[target.executable, target]])
    for (const preset of presets) {
      targets.set(preset.executable, preset)
      if (preset.terminalCli) {
        const executable = preset.terminalCli.executable
        targets.set(executable, {
          id: preset.id,
          executable,
          cli: CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[executable],
          npmPackage: preset.terminalCli.npmPackage
        })
      }
    }
    const installed = await Promise.all(
      [...targets.values()].map(async (target) => ({ target, detected: await this.detect(target) }))
    )
    return installed.flatMap(({ target, detected }) =>
      detected.source === 'none' ? [] : [{ executable: target.executable, path: detected.path, target }]
    )
  }

  private uninstallTarget(
    target: InstallTarget,
    expectedPath: string,
    expectedComponents?: LocalAgentUninstallComponent[]
  ): Promise<LocalAgentUninstallResult> {
    if (this.operations.size || this.removals.size) return Promise.resolve({ ok: false, reason: 'busy' })
    const executables = this.installTargetExecutables(target)
    const run = this.hasActiveLaunchLease(executables)
      ? this.waitForLaunchLeases(executables, this.abort.signal).then((ready) => {
          if (!ready) return { ok: false as const, reason: 'busy' as const }
          this.bumpExecutableRevision(target.executable)
          return this.performUninstall(target, expectedPath, expectedComponents)
        })
      : (() => {
          this.bumpExecutableRevision(target.executable)
          return this.performUninstall(target, expectedPath, expectedComponents)
        })()
    const operation = run.finally(() => {
      this.removals.delete(target.executable)
      this.bumpExecutableRevision(target.executable)
    })
    this.removals.set(target.executable, operation)
    return operation
  }

  private async detect(target: InstallTarget, { systemOnly = false, includeIncompatible = false } = {}) {
    const names = [target.executable, ...(target.aliases ?? [])]
    const snapshots = await application.get('BinaryManager').getToolSnapshots(names)
    const installed = includeIncompatible
      ? (await inspectAgentInstallation(target, snapshots)).installed
      : await selectAvailableInstallation(target, snapshots)
    return systemOnly && installed.source === 'mise' ? { source: 'none' as const } : installed
  }

  private listAgentSessionIds(presetIds: readonly string[]): string[] {
    const targets = new Set(presetIds)
    const runtime = application.get('AgentSessionRuntimeService')
    const trackedIds = runtime.listTrackedSessionIds()
    if (!trackedIds.length) return []
    const disconnectedIds = trackedIds.filter((sessionId) => !runtime.getConnectedLocalRuntime(sessionId))
    const agentIdBySessionId = disconnectedIds.length
      ? agentSessionService.getAgentIdsByIds(disconnectedIds)
      : new Map<string, string>()
    const agentIds = [...new Set(agentIdBySessionId.values())]
    const localAgentsById = new Map(
      (agentIds.length
        ? [
            ...agentService.listAgents({ ids: agentIds }).agents,
            ...agentService.listAgents({ ids: agentIds, inTrash: true }).agents
          ]
        : []
      )
        .filter((agent) => agent.type === 'local')
        .map((agent) => [agent.id, agent])
    )
    return trackedIds.filter((sessionId) => {
      const connected = runtime.getConnectedLocalRuntime(sessionId)
      if (connected) return targets.has(connected.presetId ?? '')
      const agentId = agentIdBySessionId.get(sessionId)
      const agent = agentId ? localAgentsById.get(agentId) : undefined
      if (!agent) return false
      const context = resolveLocalContext(sessionId)
      const presetId = context
        ? agentProviderService.getProviderConfiguration(context.providerId)?.presetId
        : agent.localRuntime?.presetId
      return targets.has(presetId ?? '')
    })
  }

  private isSessionBusyForTeardown(sessionId: string): boolean {
    return application.get('AgentSessionRuntimeService').getSessionBusyState(sessionId, { scope: 'teardown' }).busy
  }

  private hasBusyAgentSessions(presetIds: readonly string[]): boolean {
    return this.listAgentSessionIds(presetIds).some((sessionId) => this.isSessionBusyForTeardown(sessionId))
  }

  private isPresetBusy(presetIds: readonly string[]): boolean {
    return presetIds.some((presetId) => isAgentHostRunning(presetId)) || this.hasBusyAgentSessions(presetIds)
  }

  private async closeIdleAgentSessions(presetIds: readonly string[]): Promise<boolean> {
    const sessionIds = this.listAgentSessionIds(presetIds)
    if (sessionIds.some((sessionId) => this.isSessionBusyForTeardown(sessionId))) return false
    return application.get('AgentSessionRuntimeService').closeIdleSessions(sessionIds)
  }

  private async preparePresetForUpgrade(presetId: string): Promise<LocalAgentInstallResult | undefined> {
    if (isAgentHostRunning(presetId) || !(await this.closeIdleAgentSessions([presetId]))) {
      const result: LocalAgentInstallResult = { ok: false, reason: 'failed' }
      this.busyInstallResults.add(result)
      return result
    }
    return undefined
  }

  async getVersion(presetId: string, latest: boolean, { autoUpgrade = false }: { autoUpgrade?: boolean } = {}) {
    const version = await this.resolveVersion(presetId, latest)
    if (autoUpgrade && latest && version.canUpgrade && 'latest' in version && version.latest) {
      this.trackBackgroundTask(this.maybeAutoUpgrade(presetId, version.latest))
    }
    return version
  }

  private async inspectInstalledVersion(target: InstallTarget) {
    const detected = await this.detect(target, { includeIncompatible: true })
    if (detected.source === 'none') return undefined
    let current = 'version' in detected ? detected.version : await readInstalledPackageVersion(detected.path)
    if (!current) {
      const bundle = await getBinaryAgentInstallation(target.executable, detected.path).catch(() => undefined)
      const release = bundle && path.basename(bundle.bundle).slice(target.executable.length + 1, -7)
      current = valid(release) ?? undefined
    }
    if (!current) {
      try {
        const output = await this.run(detected.path, ['--version'], await getRawShellEnv(this.abort.signal), 8000)
        current = valid(output.trim()) ?? valid(output.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0]) ?? undefined
      } catch {
        return { detected, current: undefined, probeFailed: true }
      }
    }
    return { detected, current, probeFailed: false }
  }

  private async resolveVersion(presetId: string, latest: boolean, getRegistry?: () => Promise<unknown>) {
    const cli = presetId.startsWith('cli:') ? CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[presetId.slice(4)] : undefined
    const target = cli
      ? { id: cli.id, executable: cli.executable, cli }
      : LOCAL_CLI_AGENT_PRESETS.find((entry) => entry.id === presetId)
    if (!target) return { canUpgrade: false }
    const installed = await this.inspectInstalledVersion(target)
    if (!installed || installed.probeFailed) return { canUpgrade: false }
    const { detected, current } = installed
    if (!latest || !current || detected.source === 'bundled') return { current, canUpgrade: false }
    try {
      const env = await getRawShellEnv(this.abort.signal)
      const recipe = await this.recipe(target, undefined, getRegistry)
      let available: string | undefined
      if (
        recipe?.manager === 'binary' &&
        ((await getBinaryAgentInstallation(target.executable, detected.path)) ||
          (await this.matchesSelfUpgrader(target.executable, detected.path, env)))
      )
        available = recipe.version
      else if (recipe?.manager === 'npm' || recipe?.manager === 'uv') {
        const name = recipe.package.replace(recipe.manager === 'npm' ? /@[^@/]+$/ : /[=[].*$/, '')
        const url =
          recipe.manager === 'npm'
            ? `${OFFICIAL_NPM_REGISTRY}/${encodeURIComponent(name)}/latest`
            : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`
        const response = await fetch(url, { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]) })
        if (!response.ok) throw new Error(`Version lookup failed: HTTP ${response.status}`)
        const data = await response.json()
        available = valid(recipe.manager === 'npm' ? data.version : data.info?.version) ?? undefined
      }
      const newer = !!available && !!valid(current) && gt(available, current)
      if (!newer) return { current, latest: available, canUpgrade: false }
      const plan = await this.resolveUpgradePlan(target, recipe, detected.path, available, env).catch((error) => {
        logger.debug('Agent package ownership lookup unavailable', { presetId, error })
        return undefined
      })
      if (plan) return { current, latest: available, canUpgrade: true }
      const upgradeHint = await detectHomebrewUpgradeCommand(detected.path).catch(() => undefined)
      return {
        current,
        latest: available,
        canUpgrade: false,
        ...(upgradeHint ? { upgradeHint } : {})
      }
    } catch (error) {
      logger.debug('Agent update lookup unavailable', { presetId, error })
      return { current, canUpgrade: false }
    }
  }

  private async recipe(target: InstallTarget, targetVersion?: string, getRegistry?: () => Promise<unknown>) {
    if (target.npmPackage && !LOCAL_CLI_AGENT_PRESETS.some((preset) => preset.executable === target.executable))
      return { manager: 'npm' as const, package: target.npmPackage, args: ['install', '--global', target.npmPackage] }
    const recipe = target.cli
      ? resolveCliInstallRecipe(target.cli, targetVersion)
      : (resolveInstallRecipe(target.id) ??
        resolveInstallRecipe(target.id, await (getRegistry ? getRegistry() : this.fetchRegistry())))
    if (!recipe || !targetVersion || target.cli || recipe.manager === 'script') return recipe
    if (!valid(targetVersion)) throw new Error('Invalid agent version')
    if (recipe.manager === 'binary') {
      if (recipe.version !== targetVersion) throw new Error('Agent release changed; check for updates again')
      return recipe
    }
    const packageName = recipe.package.replace(recipe.manager === 'npm' ? /@[^@/]+$/ : /==.*$/, '')
    const spec = `${packageName}${recipe.manager === 'npm' ? '@' : '=='}${targetVersion}`
    return {
      ...recipe,
      package: spec,
      args: recipe.args.map((arg) => (arg === recipe.package ? spec : arg))
    }
  }

  private async matchesSelfUpgrader(
    executable: string,
    installedPath: string,
    env: Readonly<Record<string, string>>
  ): Promise<boolean> {
    const upgrader = cliSelfUpgraders.get(executable)
    if (!upgrader) return false
    const resolveOrKeep = (value: string) => realpath(value).catch(() => value)
    const resolved = await realpath(installedPath).catch(() => undefined)
    if (!resolved) return false
    const rawHome = application.getPath('sys.home')
    const homeDir = await resolveOrKeep(rawHome)
    // Normalize symlinked roots (e.g. macOS /var -> /private/var) so realPath comparisons stay accurate.
    const normalizedEnv: Record<string, string> = { ...env }
    for (const key of ['XDG_DATA_HOME', 'LOCALAPPDATA', 'OPENCODE_INSTALL_DIR'] as const) {
      if (normalizedEnv[key]) normalizedEnv[key] = await resolveOrKeep(normalizedEnv[key])
    }
    return upgrader.matchesInstallation({
      executablePath: installedPath,
      realPath: resolved,
      homeDir,
      env: normalizedEnv,
      platform: process.platform
    })
  }

  private async resolveUpgradePlan(
    target: InstallTarget,
    recipe: Awaited<ReturnType<LocalAgentInstallService['recipe']>>,
    installedPath: string,
    targetVersion: string | undefined,
    env: Record<string, string>
  ): Promise<UpgradePlan | undefined> {
    if (await this.isManagedPath(installedPath)) return undefined
    if (recipe?.manager === 'binary' && (await getBinaryAgentInstallation(target.executable, installedPath))) {
      return { kind: 'binary', recipe }
    }
    const upgrader = cliSelfUpgraders.get(target.executable)
    if (upgrader && (await this.matchesSelfUpgrader(target.executable, installedPath, env))) {
      let accepted = true
      if (upgrader.probe && upgrader.accepts) {
        const help = await this.run(installedPath, [...upgrader.probe], env, 8000, true).catch(() => '')
        accepted = upgrader.accepts(help)
      }
      if (accepted) {
        return {
          kind: 'self',
          command: installedPath,
          args: [...upgrader.args(targetVersion)],
          ...(upgrader.fallbackArgs ? { fallbackArgs: [...upgrader.fallbackArgs] } : {})
        }
      }
    }
    if (!recipe || recipe.manager === 'script' || recipe.manager === 'binary') return undefined
    if (recipe.manager === 'uv') {
      const command = await findExecutableInEnv('uv', { env })
      if (!command || (await this.isManagedPath(command))) return undefined
      const root = (await this.run(command, ['tool', 'dir'], env, 8000)).trim()
      if (!root || (await this.isManagedPath(root))) return undefined
      const name = recipe.package.replace(/[=[].*$/, '')
      return (await ownsUvExecutable(root, name.toLowerCase().replace(/[-_.]+/g, '-'), installedPath))
        ? { kind: 'package', manager: 'uv', command, package: recipe.package, args: recipe.args }
        : undefined
    }
    const name = recipe.package.replace(/@[^@/]+$/, '')
    const spec = targetVersion ? `${name}@${targetVersion}` : recipe.package
    // A failed root lookup is inconclusive, not proof that no manager owns
    // the executable: keep probing the remaining managers, and only throw
    // at the end if none of them confirmed ownership. Callers must fail
    // closed on that throw (no upgrade advertised, system upgrade
    // `unsupported`, and no managed DSH repair shadowing a system copy)
    // instead of treating a swallowed probe failure as conclusive
    // non-ownership.
    let ownershipLookupFailed = false
    const npmCommand = await findExecutableInEnv('npm', { env })
    if (npmCommand && !(await this.isManagedPath(npmCommand))) {
      const root = (
        await this.run(npmCommand, ['root', '--global'], env, 8000).catch(() => {
          ownershipLookupFailed = true
          return ''
        })
      ).trim()
      if (root && !(await this.isManagedPath(root)) && (await ownsNpmExecutable(root, name, installedPath))) {
        return { kind: 'package', manager: 'npm', command: npmCommand, package: spec, args: recipe.args }
      }
    }
    const sibling = await findSiblingNpmPrefix(installedPath, name).catch(() => {
      ownershipLookupFailed = true
      return undefined
    })
    if (sibling && !(await this.isManagedPath(sibling.npmCommand)) && !(await this.isManagedPath(sibling.globalRoot))) {
      const siblingRoot = (
        await this.run(sibling.npmCommand, ['root', '--global'], env, 8000).catch(() => {
          ownershipLookupFailed = true
          return ''
        })
      ).trim()
      if (
        siblingRoot &&
        !(await this.isManagedPath(siblingRoot)) &&
        (await ownsNpmExecutable(siblingRoot, name, installedPath))
      ) {
        return { kind: 'package', manager: 'npm', command: sibling.npmCommand, package: spec, args: recipe.args }
      }
    }
    const pnpmCommand = await findExecutableInEnv('pnpm', { env })
    if (pnpmCommand && !(await this.isManagedPath(pnpmCommand))) {
      const pnpmRoot = (
        await this.run(pnpmCommand, ['root', '-g'], env, 8000).catch(() => {
          ownershipLookupFailed = true
          return ''
        })
      ).trim()
      if (
        pnpmRoot &&
        !(await this.isManagedPath(pnpmRoot)) &&
        (await ownsPnpmExecutable(pnpmRoot, name, installedPath))
      ) {
        return {
          kind: 'package',
          manager: 'pnpm',
          command: pnpmCommand,
          package: spec,
          args: ['add', '--global', spec]
        }
      }
    }
    const bunCommand = await findExecutableInEnv('bun', { env })
    if (bunCommand && !(await this.isManagedPath(bunCommand))) {
      const bunRoot = resolveBunGlobalRoot(env, application.getPath('sys.home'))
      if (!(await this.isManagedPath(bunRoot)) && (await ownsNpmExecutable(bunRoot, name, installedPath))) {
        return {
          kind: 'package',
          manager: 'bun',
          command: bunCommand,
          package: spec,
          args: ['add', '--global', spec]
        }
      }
    }
    if (ownershipLookupFailed) throw new Error('Agent package ownership lookup unavailable')
    return undefined
  }

  private async verifyRemoved(file: string) {
    await lstat(file).then(
      () => {
        throw new Error('Installation files still exist after uninstall')
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      }
    )
  }

  private async removalAction(target: InstallTarget, expectedPath: string, env: Record<string, string>) {
    const detected = await this.detect(target)
    if (detected.source === 'none' || detected.path !== expectedPath) return undefined
    if (detected.source === 'mise') {
      const names = [target.executable, ...(target.aliases ?? [])]
      const manager = application.get('BinaryManager')
      const snapshots = await manager.getToolSnapshots(names)
      const name = names.find(
        (name) => snapshots[name]?.availability.source === 'mise' && snapshots[name]?.availability.path === expectedPath
      )
      if (!name) return undefined
      return async () => {
        const result = await manager.removeTool({ name })
        if (result.status !== 'removed') throw new Error(result.message ?? result.status)
      }
    }
    if (detected.source !== 'system') return undefined
    if (await getBinaryAgentInstallation(target.executable, expectedPath))
      return async () => {
        if (!(await uninstallBinaryAgent(target.executable, expectedPath))) throw new Error('Installation changed')
      }
    const removeInstallation = await customRemoval(target.executable)
    if (removeInstallation)
      return removeInstallation(expectedPath, env, (args, timeout, includeStderr) =>
        this.run(expectedPath, args, env, timeout, includeStderr)
      )
    const installer = cliInstallers.get(target.executable)
    const removal = installer?.removal
    if (removal?.kind === 'command') {
      const help = await this.run(expectedPath, removal.probe, env, 8000, true).catch(() => '')
      if (removal.accepts(help)) {
        const resolved = await realpath(expectedPath)
        const original = await lstat(resolved)
        return async () => {
          const current = await lstat(resolved)
          if (
            (await realpath(expectedPath)) !== resolved ||
            current.dev !== original.dev ||
            current.ino !== original.ino ||
            current.mtimeMs !== original.mtimeMs
          )
            throw new Error('Installation changed')
          await this.run(expectedPath, removal.args, env)
        }
      }
    }
    const recipe = removal?.kind === 'command' ? removal.fallback : await this.recipe(target)
    if (!recipe || recipe.manager === 'binary') return undefined
    if (recipe.manager === 'script') {
      if (removal?.kind !== 'file') return undefined
      const standalone = installer?.file?.()
      if (!standalone || path.resolve(expectedPath) !== standalone || !(await lstat(expectedPath)).isFile())
        return undefined
      const version = await this.run(expectedPath, ['--version'], env, 8000)
      if (!/\d+\.\d+/.test(version)) return undefined
      if (
        !removal.identity.test(version) &&
        !removal.identity.test(await this.run(expectedPath, ['--help'], env, 8000, true))
      )
        return undefined
      const original = await lstat(expectedPath)
      return async () => {
        const current = await lstat(expectedPath)
        if (
          !current.isFile() ||
          current.dev !== original.dev ||
          current.ino !== original.ino ||
          current.mtimeMs !== original.mtimeMs
        )
          throw new Error('Installation changed')
        await unlink(expectedPath)
      }
    }
    const command = await findExecutableInEnv(recipe.manager, { env })
    if (!command || (await this.isManagedPath(command))) return undefined
    const root = (
      await this.run(command, recipe.manager === 'npm' ? ['root', '--global'] : ['tool', 'dir'], env)
    ).trim()
    if (await this.isManagedPath(root)) return undefined
    const name = recipe.package.replace(recipe.manager === 'npm' ? /@[^@/]+$/ : /[=[].*$/, '')
    const packageName = recipe.manager === 'uv' ? name.toLowerCase().replace(/[-_.]+/g, '-') : name
    const owns = () =>
      recipe.manager === 'npm'
        ? ownsNpmExecutable(root, packageName, expectedPath)
        : ownsUvExecutable(root, packageName, expectedPath)
    if (!(await owns())) return undefined
    return async () => {
      if (!(await owns())) throw new Error('Installation changed')
      await this.run(
        command,
        recipe.manager === 'npm' ? ['uninstall', '--global', packageName] : ['tool', 'uninstall', packageName],
        env
      )
      await this.verifyRemoved(path.join(root, packageName))
    }
  }

  private async performUninstall(
    preset: InstallTarget,
    expectedPath: string,
    expectedComponents?: LocalAgentUninstallComponent[]
  ): Promise<LocalAgentUninstallResult> {
    const removed: string[] = []
    let remaining: string[] = []
    try {
      this.abort.signal.throwIfAborted()
      await refreshShellEnv()
      const components = await this.resolveUninstallComponents(preset, expectedPath)
      if (
        !components.length ||
        (expectedComponents &&
          JSON.stringify(components.map(({ executable, path }) => ({ executable, path }))) !==
            JSON.stringify(expectedComponents))
      )
        return { ok: false, reason: 'changed' }
      remaining = components.map(({ executable }) => executable)
      const env = await getRawShellEnv(this.abort.signal)
      const actions: Array<{ component: (typeof components)[number]; action: () => Promise<void> }> = []
      for (const component of components) {
        const action = await this.removalAction(component.target, component.path, env)
        if (!action) return { ok: false, reason: 'unsupported' }
        actions.push({ component, action })
      }
      const agents = LOCAL_CLI_AGENT_PRESETS.filter((agent) =>
        components.some(
          ({ executable }) => executable === agent.executable || executable === agent.terminalCli?.executable
        )
      )
      if (!(await this.closeIdleAgentSessions(agents.map((agent) => agent.id)))) return { ok: false, reason: 'busy' }
      for (const agent of agents) {
        const webUiId = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === agent.id)
        if (webUiId) await application.get('LocalAgentWebUiService').stop(webUiId)
        if (!(await stopAgentHostForUninstall(agent.id))) return { ok: false, reason: 'busy' }
      }
      for (const { component, action } of actions) {
        this.abort.signal.throwIfAborted()
        const current = await this.detect(component.target)
        if (current.source === 'none' || current.path !== component.path)
          return { ok: false, reason: removed.length ? 'partial' : 'changed', removed, remaining }
        await action()
        await this.verifyRemoved(component.path)
        removed.push(component.executable)
        remaining = remaining.filter((name) => name !== component.executable)
      }
      return { ok: true }
    } catch (error) {
      const detail = keepErrorDetailTail(redactSecretText(error instanceof Error ? error.message : String(error)))
      logger.warn('Local agent uninstall failed', { presetId: preset.id, detail })
      return {
        ok: false,
        reason: removed.length ? 'partial' : 'failed',
        detail,
        ...(removed.length ? { removed, remaining } : {})
      }
    } finally {
      await refreshShellEnv()
      application.getExisting('BinaryManager')?.invalidateMiseInstallsCache?.()
      void application
        .getExisting('AgentSessionRuntimeService')
        ?.onLocalPresetChanged?.(this.affectedLocalPresetIds(preset))
        ?.catch(() => {})
      application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
    }
  }

  protected async onStop() {
    this.autoUpdateRerunRequested = false
    this.unregisterAutoUpdateSchedule()
    this.abort.abort()
    await Promise.all(
      [...this.children].map(async (child) => {
        if (process.platform === 'win32') {
          await terminateProcessTree(child, true, 'local agent installation')
          await waitForProcessExit(child, 1000)
          return
        }
        await terminateProcessTree(child, false, 'local agent installation')
        if (!(await waitForProcessExit(child, 1000)))
          await terminateProcessTree(child, true, 'local agent installation')
      })
    )
    await Promise.allSettled([
      ...[...this.operations.values()].map(({ promise }) => promise),
      ...this.removals.values(),
      ...this.backgroundTasks,
      ...(this.autoUpdateFlight.promise ? [this.autoUpdateFlight.promise] : [])
    ])
  }

  private async performInstall(
    preset: InstallTarget,
    targetVersion: string | undefined,
    systemOnly: boolean
  ): Promise<LocalAgentInstallResult> {
    const presetId = preset.id
    if (targetVersion && cliInstallers.has(preset.executable) && !cliSelfUpgraders.has(preset.executable))
      return { ok: false, reason: 'unsupported' }
    // A truncated managed DSH install (missing dsh-scope) reports an active
    // version, so a plain system reinstall cannot see it and the Code page
    // Install button would never execute the managed repair it promises.
    // Delegate ONLY when snapshots prove a broken managed install exists:
    // first-time installs (absent, not broken) stay on the Code CLI
    // system-install contract so `dsh` lands on the user's shell PATH, and
    // upgrades of an npm-owned system copy stay on the ownership-checked
    // system npm path instead of shadowing/rejecting via BinaryManager
    // (#19313).
    if (isDshTarget(preset) && !systemOnly) {
      let brokenManagedDsh = false
      try {
        brokenManagedDsh = await this.isBrokenManagedDshAbortAware()
      } catch {
        // Abort during the pending snapshot settles as typed `stopping` so
        // `onStop` does not wait out the 5s service budget; snapshot
        // failures fail closed to the system path.
        if (this.abort.signal.aborted) return { ok: false, reason: 'stopping' }
        brokenManagedDsh = false
      }
      if (brokenManagedDsh) {
        await refreshShellEnv()
        const existing = await this.detect(preset, { systemOnly, includeIncompatible: !!targetVersion })
        if (!targetVersion) {
          // Repair path: only a broken tree with nothing usable repairs via
          // managed. Anything already runnable reuses through the system flow
          // below (system preferred, healthy managed reused).
          if (existing.source === 'none') {
            try {
              this.abort.signal.throwIfAborted()
              return await this.performManagedDshInstall(preset, targetVersion)
            } catch (error) {
              if (this.abort.signal.aborted) return { ok: false, reason: 'stopping' }
              const detail = redactSecretText(error instanceof Error ? error.message : String(error)).slice(-2000)
              logger.warn('Managed DSH installation failed', { presetId, detail })
              return { ok: false, reason: 'failed', detail }
            }
          }
        } else {
          // Upgrade path: an npm-owned system copy upgrades via system npm.
          // Only a non-system-owned target (broken managed, no usable system)
          // repairs/upgrades via managed.
          let systemOwnsUpgrade = false
          if (existing.source === 'system') {
            let upgradeRecipe: Awaited<ReturnType<LocalAgentInstallService['recipe']>>
            try {
              upgradeRecipe = await this.recipe(preset, targetVersion)
            } catch {
              // Recipe resolution failed (invalid target, registry): leave the
              // managed tree alone and let the system flow below report the
              // authoritative result instead of shadowing it via managed.
              upgradeRecipe = undefined
              systemOwnsUpgrade = true
            }
            if (!systemOwnsUpgrade) {
              if (!upgradeRecipe) {
                // No recipe means the system flow reports unsupported; a
                // managed repair would shadow that with an unrelated copy.
                systemOwnsUpgrade = true
              } else {
                try {
                  const env = mergeInstallProxyEnv(await getRawShellEnv(this.abort.signal))
                  systemOwnsUpgrade = !!(await this.resolveUpgradePlan(
                    preset,
                    upgradeRecipe,
                    existing.path,
                    targetVersion,
                    env
                  ))
                } catch {
                  if (this.abort.signal.aborted) return { ok: false, reason: 'stopping' }
                  // Ownership cannot be established (npm root lookup failed).
                  // Repairing managed and returning the unchanged system path
                  // would misreport success, so preserve unsupported.
                  return { ok: false, reason: 'unsupported' }
                }
              }
            }
          }
          if (!systemOwnsUpgrade) {
            try {
              this.abort.signal.throwIfAborted()
              return await this.performManagedDshInstall(preset, targetVersion)
            } catch (error) {
              if (this.abort.signal.aborted) return { ok: false, reason: 'stopping' }
              const detail = redactSecretText(error instanceof Error ? error.message : String(error)).slice(-2000)
              logger.warn('Managed DSH installation failed', { presetId, detail })
              return { ok: false, reason: 'failed', detail }
            }
          }
        }
      }
    }
    try {
      this.abort.signal.throwIfAborted()
      await refreshShellEnv()
      const existing = await this.detect(preset, { systemOnly, includeIncompatible: !!targetVersion })
      let env = mergeInstallProxyEnv(await getRawShellEnv(this.abort.signal))
      let resolvedRuntime: Awaited<ReturnType<typeof resolveRequiredRuntime>>
      const verificationEnv = (source?: string) => {
        let probeEnv =
          source && source !== 'system' ? mergeBinaryExecutionEnv(env, [application.getPath('cherry.bin')]) : env
        if (resolvedRuntime) {
          const directories = [path.dirname(resolvedRuntime.path)]
          probeEnv =
            resolvedRuntime.source === 'mise'
              ? mergeBinaryExecutionEnv(probeEnv, directories)
              : mergePathPrefixes(probeEnv, directories)
        }
        return probeEnv
      }
      const executableDependencies = [
        ...(preset.requiredRuntime ? [{ executable: preset.requiredRuntime.executable, package: 'bun' }] : []),
        ...(preset.terminalCli?.npmPackage
          ? [{ executable: preset.terminalCli.executable, package: preset.terminalCli.npmPackage }]
          : [])
      ]
      for (const dependency of executableDependencies) {
        const target = { id: presetId, executable: dependency.executable }
        const runtime =
          preset.requiredRuntime?.executable === dependency.executable ? preset.requiredRuntime : undefined
        const detectRunnableDependency = async () => {
          if (runtime) {
            resolvedRuntime = await resolveRequiredRuntime(runtime, env)
            return !!resolvedRuntime
          }
          const detected = await this.detect(target, { systemOnly })
          return (
            detected.source !== 'none' &&
            (await this.isRunnableExecutable(detected.path, verificationEnv(detected.source)))
          )
        }
        if (await detectRunnableDependency()) continue
        const failure = await this.installPackage(
          { manager: 'npm', package: dependency.package, args: ['install', '--global', dependency.package] },
          env
        )
        if (failure) return failure
        await refreshShellEnv()
        env = mergeInstallProxyEnv(await getRawShellEnv(this.abort.signal))
        if (runtime) {
          resolvedRuntime = await resolveRequiredRuntime(runtime, env)
          if (!resolvedRuntime) return { ok: false, reason: 'not_detected' }
        } else {
          const detected = await this.detect(target, { systemOnly })
          if (detected.source === 'none') return { ok: false, reason: 'not_detected' }
          await this.verifyInstalledExecutable(detected.path, verificationEnv(detected.source))
        }
      }
      if (
        existing.source !== 'none' &&
        !targetVersion &&
        (await this.isRunnableExecutable(existing.path, verificationEnv(existing.source)))
      ) {
        const failure = await this.ensureModelDependencies(preset, existing.path, env)
        if (failure) return failure
        application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
        return { ok: true, reused: true, path: existing.path }
      }
      let recipe: Awaited<ReturnType<LocalAgentInstallService['recipe']>>
      try {
        recipe = await this.recipe(preset, targetVersion)
      } catch (error) {
        if (preset.cli) throw error
        return { ok: false, reason: 'registry' }
      }
      if (!recipe && !(targetVersion && cliSelfUpgraders.has(preset.executable)))
        return { ok: false, reason: 'unsupported' }
      if (targetVersion && !preset.cli && existing.source !== 'none') {
        let upgradePlan: UpgradePlan | undefined
        try {
          upgradePlan = await this.resolveUpgradePlan(preset, recipe, existing.path, targetVersion, env)
        } catch (error) {
          if (this.abort.signal.aborted) throw error
          // Ownership could not be established (e.g. a root lookup failed):
          // fail closed as unsupported instead of upgrading blindly.
          return { ok: false, reason: 'unsupported' }
        }
        if (!upgradePlan) return { ok: false, reason: 'unsupported' }
        if (preset.protocol) {
          const deferred = await this.preparePresetForUpgrade(preset.id)
          if (deferred) return deferred
        }
        this.abort.signal.throwIfAborted()
        if (upgradePlan.kind === 'self') {
          try {
            await this.run(upgradePlan.command, upgradePlan.args, env, 15 * 60_000, true)
          } catch (error) {
            if (!upgradePlan.fallbackArgs || this.abort.signal.aborted) throw error
            logger.info('Exact version self-upgrade failed; retrying fallback command', {
              presetId,
              targetVersion
            })
            await this.run(upgradePlan.command, upgradePlan.fallbackArgs, env, 15 * 60_000, true)
          }
          await refreshShellEnv()
          const installed = await this.detect(preset, { systemOnly })
          application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
          if (installed.source === 'none') return { ok: false, reason: 'not_detected' }
          await this.verifyInstalledExecutable(installed.path, verificationEnv(installed.source))
          return { ok: true, reused: false, path: installed.path }
        }
        if (upgradePlan.kind === 'package') {
          const failure = await this.runPackageUpgrade(upgradePlan, env)
          if (failure) return failure
          await refreshShellEnv()
          const detected = await this.detect(preset, { systemOnly })
          application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
          if (detected.source === 'none')
            return {
              ok: false,
              reason: 'not_detected',
              ...(upgradePlan.manager !== 'pnpm' ? { manager: upgradePlan.manager } : {})
            }
          await this.verifyInstalledExecutable(detected.path, verificationEnv(detected.source))
          const dependencyFailure = await this.ensureModelDependencies(preset, detected.path, env)
          if (dependencyFailure) return dependencyFailure
          return { ok: true, reused: false, path: detected.path }
        }
      } else if (targetVersion && preset.protocol) {
        const deferred = await this.preparePresetForUpgrade(preset.id)
        if (deferred) return deferred
      }
      if (!recipe) return { ok: false, reason: 'unsupported' }
      this.abort.signal.throwIfAborted()
      if (recipe.manager === 'binary') {
        const repairablePath =
          !targetVersion && existing.source !== 'none'
            ? (await getBinaryAgentInstallation(preset.executable, existing.path).catch(() => undefined))
              ? existing.path
              : undefined
            : undefined
        const installedPath = await installBinaryAgent(
          preset.executable,
          recipe,
          AbortSignal.any([this.abort.signal, AbortSignal.timeout(10 * 60_000)]),
          targetVersion && existing.source !== 'none' ? existing.path : repairablePath,
          (stagedExecutable) => this.verifyInstalledExecutable(stagedExecutable, verificationEnv())
        )
        application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
        return { ok: true, reused: false, path: installedPath }
      }
      if (recipe.manager === 'script') {
        const command = await findExecutableInEnv(recipe.command, { env })
        if (!command) return { ok: false, reason: 'unsupported' }
        const args = withWindowsPowerShellProxy(recipe.command, recipe.args)
        const output = await this.run(command, args, env, undefined, true)
        await refreshShellEnv()
        const installed = await this.detect(preset, { systemOnly })
        application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
        if (installed.source === 'none') {
          return { ok: false, reason: 'not_detected', detail: formatInstallErrorDetail(output) || undefined }
        }
        try {
          await this.verifyInstalledExecutable(installed.path, verificationEnv(installed.source))
        } catch (error) {
          if (existing.source !== 'none' && installed.path === existing.path) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new Error(
              `Existing executable at ${installed.path} could not be repaired automatically; remove or reinstall it manually and retry. ${detail}`
            )
          }
          throw error
        }
        return { ok: true, reused: false, path: installed.path }
      }
      const failure = await this.installPackage(recipe, env)
      if (failure) return failure
      await refreshShellEnv()
      const detected = await this.detect(preset, { systemOnly })
      application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
      if (detected.source === 'none') return { ok: false, reason: 'not_detected', manager: recipe.manager }
      await this.verifyInstalledExecutable(detected.path, verificationEnv(detected.source))
      const dependencyFailure = await this.ensureModelDependencies(preset, detected.path, env)
      if (dependencyFailure) return dependencyFailure
      return { ok: true, reused: false, path: detected.path }
    } catch (error) {
      if (this.abort.signal.aborted) return { ok: false, reason: 'stopping' }
      const detail = formatInstallErrorDetail(error instanceof Error ? error.message : String(error))
      logger.warn('System agent installation failed', { presetId, detail })
      return { ok: false, reason: classifyInstallFailureReason(detail), detail }
    }
  }

  private async verifyInstalledExecutable(executablePath: string, env: Record<string, string>): Promise<void> {
    try {
      const output = await this.run(executablePath, ['--version'], env, 15_000, true)
      if (!output.trim()) throw new Error('Executable exited without version output')
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Installed executable failed verification (--version): ${detail}`)
    }
  }

  private async isRunnableExecutable(executablePath: string, env: Record<string, string>): Promise<boolean> {
    try {
      await this.verifyInstalledExecutable(executablePath, env)
      return true
    } catch {
      return false
    }
  }

  /**
   * Whether BinaryManager proves a broken managed DSH install exists. Only a
   * `broken` application fact authorizes the managed repair path: first-time
   * installs (`absent`, source `none`) stay on the system installer so `dsh`
   * lands on the user's shell PATH (#19313). Snapshot failures fail closed to
   * the system path.
   */
  private async isBrokenManagedDsh(): Promise<boolean> {
    try {
      const snapshot = (await application.get('BinaryManager').getToolSnapshots(['dsh']))['dsh']
      return snapshot?.application?.status === 'broken'
    } catch {
      return false
    }
  }

  /**
   * Abort-aware preflight for the broken-managed-DSH check. Quitting while
   * the snapshot is still pending must settle Code Install as typed
   * `stopping` without waiting out the 5s service stop budget (#19313).
   * An abort that lands after a `broken` result also settles as `stopping`
   * instead of rejecting outside the delegated handler.
   */
  private async isBrokenManagedDshAbortAware(): Promise<boolean> {
    this.abort.signal.throwIfAborted()
    const pending = this.isBrokenManagedDsh()
    // The snapshot query receives no abort signal and keeps running; avoid
    // an unhandled rejection when the abort race below wins first.
    void pending.catch(() => undefined)
    const abortSignal = this.abort.signal
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          if (abortSignal.aborted) {
            reject(abortSignal.reason ?? new Error('Aborted'))
            return
          }
          onAbort = () => reject(abortSignal.reason ?? new Error('Aborted'))
          abortSignal.addEventListener('abort', onAbort, { once: true })
        })
      ])
      abortSignal.throwIfAborted()
      return await pending
    } finally {
      if (onAbort) abortSignal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Abort-aware managed-DSH version lookup for post-repair verification of a
   * non-semver (`latest`) request. Quitting while the snapshot is pending must
   * settle as typed `stopping` instead of holding `onStop` past the 5s
   * service stop budget (#19313).
   */
  private async getManagedDshVersionAbortAware(): Promise<string | undefined> {
    const abortSignal = this.abort.signal
    abortSignal.throwIfAborted()
    const pending = application.get('BinaryManager').getToolSnapshots(['dsh'])
    // The snapshot query receives no abort signal and keeps running; avoid
    // an unhandled rejection when the abort race below wins first.
    void pending.catch(() => undefined)
    let onAbort: (() => void) | undefined
    try {
      const snapshots = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          if (abortSignal.aborted) {
            reject(abortSignal.reason ?? new Error('Aborted'))
            return
          }
          onAbort = () => reject(abortSignal.reason ?? new Error('Aborted'))
          abortSignal.addEventListener('abort', onAbort, { once: true })
        })
      ])
      abortSignal.throwIfAborted()
      const snapshot = snapshots['dsh']
      return snapshot?.application?.status === 'applied' ? snapshot.application.version : undefined
    } finally {
      if (onAbort) abortSignal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Repair a truncated managed DSH install through BinaryManager. The Code page
   * Install button owns this action only when a broken managed tree exists, so
   * it must execute the managed repair (30-min budget, peer-gated clean
   * reinstall) rather than a system npm install that cannot see the managed
   * tree (#19313). The delegated repair races the service abort so quitting
   * during a 30-min reinstall settles within the 5s stop budget instead of
   * blocking shutdown; the BinaryManager mutation continues in the background
   * but no longer holds this service's stop hook.
   */
  private async performManagedDshInstall(
    preset: InstallTarget,
    targetVersion: string | undefined
  ): Promise<LocalAgentInstallResult> {
    this.abort.signal.throwIfAborted()
    const abortSignal = this.abort.signal
    // Delegate only to BinaryManager's broken-only repair operation — never to
    // its general name-install route: system installs stay on this service's
    // system path, and the repair itself re-verifies the broken fact under
    // BinaryManager's mutation mutex (#19313).
    const installPromise = application.get('BinaryManager').repairBrokenManagedDsh(targetVersion)
    // Avoid an unhandled rejection when the abort race wins but mise later
    // fails in the background.
    void installPromise.catch(() => undefined)
    let onAbort: (() => void) | undefined
    try {
      if (abortSignal.aborted) throw abortSignal.reason ?? new Error('Aborted')
      await Promise.race([
        installPromise,
        new Promise<never>((_, reject) => {
          if (abortSignal.aborted) {
            reject(abortSignal.reason ?? new Error('Aborted'))
            return
          }
          onAbort = () => reject(abortSignal.reason ?? new Error('Aborted'))
          abortSignal.addEventListener('abort', onAbort, { once: true })
        })
      ])
    } catch (error) {
      if (abortSignal.aborted) return { ok: false, reason: 'stopping' }
      const detail = redactSecretText(error instanceof Error ? error.message : String(error)).slice(-2000)
      logger.warn('Managed DSH repair failed', { presetId: preset.id, detail })
      return { ok: false, reason: 'failed', detail }
    } finally {
      if (onAbort) abortSignal.removeEventListener('abort', onAbort)
    }
    abortSignal.throwIfAborted()
    // Post-repair discovery (shell refresh + detection) has no abort signal
    // and can outlive the 5s service stop budget. Race it against the service
    // abort so quitting settles as typed `stopping` instead of a stop timeout.
    const discovery = (async () => {
      await refreshShellEnv()
      return await this.detect(preset, {})
    })()
    void discovery.catch(() => undefined)
    let onPostAbort: (() => void) | undefined
    let detected: Awaited<ReturnType<LocalAgentInstallService['detect']>>
    try {
      detected = await Promise.race([
        discovery,
        new Promise<never>((_, reject) => {
          if (abortSignal.aborted) {
            reject(abortSignal.reason ?? new Error('Aborted'))
            return
          }
          onPostAbort = () => reject(abortSignal.reason ?? new Error('Aborted'))
          abortSignal.addEventListener('abort', onPostAbort, { once: true })
        })
      ])
    } catch (error) {
      if (abortSignal.aborted) return { ok: false, reason: 'stopping' }
      throw error
    } finally {
      if (onPostAbort) abortSignal.removeEventListener('abort', onPostAbort)
    }
    if (abortSignal.aborted) return { ok: false, reason: 'stopping' }
    application.get('IpcApiService').broadcast('binary.availability_changed', undefined)
    if (detected.source === 'none') return { ok: false, reason: 'not_detected', manager: 'npm' }
    if (targetVersion) {
      // A targeted repair must yield the requested version. System PATH
      // shadows a repaired managed copy, so returning `detected` blindly can
      // report success for the unchanged system executable.
      let detectedVersion: string | undefined
      if ('version' in detected && typeof detected.version === 'string') detectedVersion = detected.version
      else {
        try {
          detectedVersion = await readInstalledPackageVersion(detected.path)
        } catch {
          detectedVersion = undefined
        }
      }
      const normalize = (value: string | undefined) => (value ? (valid(value) ?? value) : undefined)
      // A non-semver request (e.g. the `latest` dist-tag from cli_install)
      // cannot be compared literally: BinaryManager resolves it to a concrete
      // version, so compare the selected executable against that managed
      // version instead. A mismatch still means a shadowing system copy won
      // detection, so the shadowing check is preserved (#19313).
      if (valid(targetVersion) === null) {
        let managedVersion: string | undefined
        try {
          managedVersion = await this.getManagedDshVersionAbortAware()
        } catch {
          if (abortSignal.aborted) return { ok: false, reason: 'stopping' }
          managedVersion = undefined
        }
        if (managedVersion !== undefined) {
          if (normalize(detectedVersion) !== normalize(managedVersion)) {
            return { ok: false, reason: 'unsupported' }
          }
        } else {
          // Transient second-query failure: fall back to the discovery source
          // already covered by the post-repair abort race. A managed (`mise`)
          // selection proves the repaired copy won detection; a system or
          // otherwise unverified selection cannot be proven, so fail closed
          // instead of reporting success for a shadowing copy (#19313).
          if (detected.source !== 'mise' || !detectedVersion) {
            return { ok: false, reason: 'unsupported' }
          }
        }
      } else if (normalize(detectedVersion) !== normalize(targetVersion)) {
        return { ok: false, reason: 'unsupported' }
      }
    }
    const env = await getRawShellEnv(abortSignal)
    const dependencyFailure = await this.ensureModelDependencies(preset, detected.path, env)
    if (dependencyFailure) return dependencyFailure
    return { ok: true, reused: false, path: detected.path }
  }

  private async ensureModelDependencies(preset: InstallTarget, executable: string, env: Record<string, string>) {
    const packages = preset.modelDependencies
    if (!packages?.length) return
    const require = createRequire(await resolveInstalledExecutable(executable))
    const installed = async (name: string) =>
      (
        await Promise.all(
          (require.resolve.paths(name) ?? []).map((directory) =>
            access(path.join(directory, name, 'package.json')).then(
              () => true,
              () => false
            )
          )
        )
      ).some(Boolean)
    const available = await Promise.all(packages.map(installed))
    const missing = packages.filter((_, index) => !available[index])
    if (!missing.length) return
    if (await this.isManagedPath(executable)) return { ok: false as const, reason: 'unsupported' as const }
    const failure = await this.installPackage(
      { manager: 'npm', package: missing[0], args: ['install', '--global', ...missing] },
      env
    )
    if (failure) return failure
    for (const name of missing) {
      if (!(await installed(name))) throw new Error(`Missing model dependency after installation: ${name}`)
    }
    return undefined
  }

  private async installPackage(
    recipe: Extract<CliInstallPlan, { manager: 'npm' | 'uv' }>,
    env: Record<string, string>
  ): Promise<LocalAgentInstallResult | undefined> {
    const command = await findExecutableInEnv(recipe.manager, { env })
    if (!command) return { ok: false, reason: 'missing_runtime', manager: recipe.manager }
    if (await this.isManagedPath(command)) return { ok: false, reason: 'managed_runtime', manager: recipe.manager }
    // Refuse redirects into Cherry's managed environment, including package-manager config.
    const target = await this.run(command, recipe.manager === 'npm' ? ['prefix', '--global'] : ['tool', 'dir'], env)
    const binTarget = recipe.manager === 'uv' ? await this.run(command, ['tool', 'dir', '--bin'], env) : target
    if ((await this.isManagedPath(target.trim())) || (await this.isManagedPath(binTarget.trim())))
      return { ok: false, reason: 'managed_runtime', manager: recipe.manager }
    logger.info('Installing local agent in system environment', {
      manager: recipe.manager,
      package: recipe.package
    })
    // DSH resolves ~455 packages (~12 min for resolution alone); a 15-min budget
    // truncates downloads on Windows + AV and drops dsh-scope. The system
    // fallback carries the same 30-min budget as the managed path, with
    // deterministic peer resolution (the isolated HOME already blocks user
    // .npmrc, but an explicit opt-out keeps future npm config from reintroducing
    // legacy peer semantics) (#19313).
    const isDsh = recipe.package.includes('@deepseek-ai/dsh')
    const primaryTimeoutMs = isDsh ? DSH_SYSTEM_INSTALL_TIMEOUT_MS : 15 * 60_000
    const environments = await this.installEnvironments(recipe.manager, command, env)
    for (const [index, installEnv] of environments.entries()) {
      try {
        const dshEnv =
          isDsh && recipe.manager === 'npm'
            ? {
                ...installEnv,
                NPM_CONFIG_LEGACY_PEER_DEPS: 'false',
                NPM_CONFIG_FUND: 'false',
                NPM_CONFIG_AUDIT: 'false'
              }
            : installEnv
        // A slow mirror install can still truncate DSH's ~455-package graph, so
        // the regional-mirror attempt carries the same 30-minute DSH budget as
        // the official-registry attempt; other tools keep the 3-minute mirror
        // budget as a fast failure signal (#19313).
        await this.run(command, recipe.args, dshEnv, installEnv === env || isDsh ? primaryTimeoutMs : 3 * 60_000)
        break
      } catch (error) {
        this.abort.signal.throwIfAborted()
        if (index === environments.length - 1) throw error
        logger.info('Agent package mirror failed; trying next source', {
          package: recipe.package,
          manager: recipe.manager
        })
      }
    }
    return undefined
  }

  private async runPackageUpgrade(
    plan: PackageUpgradePlan,
    env: Record<string, string>
  ): Promise<LocalAgentInstallResult | undefined> {
    if (await this.isManagedPath(plan.command)) {
      return {
        ok: false,
        reason: 'managed_runtime',
        ...(plan.manager !== 'pnpm' ? { manager: plan.manager } : {})
      }
    }
    if (plan.manager === 'npm' || plan.manager === 'uv') {
      const target = await this.run(
        plan.command,
        plan.manager === 'npm' ? ['prefix', '--global'] : ['tool', 'dir'],
        env
      )
      const binTarget = plan.manager === 'uv' ? await this.run(plan.command, ['tool', 'dir', '--bin'], env) : target
      if ((await this.isManagedPath(target.trim())) || (await this.isManagedPath(binTarget.trim())))
        return { ok: false, reason: 'managed_runtime', manager: plan.manager }
    } else if (plan.manager === 'pnpm') {
      const root = (await this.run(plan.command, ['root', '-g'], env)).trim()
      if (await this.isManagedPath(root)) return { ok: false, reason: 'managed_runtime' }
    } else {
      const root = resolveBunGlobalRoot(env, application.getPath('sys.home'))
      if (await this.isManagedPath(root)) return { ok: false, reason: 'managed_runtime', manager: 'bun' }
    }
    logger.info('Upgrading local agent in system environment', {
      manager: plan.manager,
      package: plan.package
    })
    // An npm-owned system DSH upgrade runs the same
    // `npm install --global @deepseek-ai/dsh@<version>` shape as a fresh
    // system install, so it carries the same 30-minute budget on the
    // official-registry and regional-mirror attempts plus deterministic
    // peer resolution; the shared 15/3-minute budgets would truncate the
    // same ~455-package graph and drop dsh-scope (#19313).
    const isDsh = plan.package.includes('@deepseek-ai/dsh')
    const primaryTimeoutMs = isDsh ? DSH_SYSTEM_INSTALL_TIMEOUT_MS : 15 * 60_000
    const environments =
      plan.manager === 'npm' || plan.manager === 'uv'
        ? await this.installEnvironments(plan.manager, plan.command, env)
        : await this.jsMirrorEnvironments(env)
    for (const [index, upgradeEnv] of environments.entries()) {
      try {
        const dshEnv =
          isDsh && plan.manager === 'npm'
            ? {
                ...upgradeEnv,
                NPM_CONFIG_LEGACY_PEER_DEPS: 'false',
                NPM_CONFIG_FUND: 'false',
                NPM_CONFIG_AUDIT: 'false'
              }
            : upgradeEnv
        await this.run(plan.command, plan.args, dshEnv, upgradeEnv === env || isDsh ? primaryTimeoutMs : 3 * 60_000)
        break
      } catch (error) {
        this.abort.signal.throwIfAborted()
        if (index === environments.length - 1) throw error
        logger.info('Agent package mirror failed; trying next source', {
          package: plan.package,
          manager: plan.manager
        })
      }
    }
    return undefined
  }

  private async jsMirrorEnvironments(env: Record<string, string>) {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(3000)])
    const inChina = await regionService.isInChina(signal).catch(() => false)
    this.abort.signal.throwIfAborted()
    if (!inChina || Object.keys(env).some((key) => key.toLowerCase() === 'npm_config_registry')) return [env]
    return [{ ...env, NPM_CONFIG_REGISTRY: CHINA_NPM_REGISTRY }, env]
  }

  private async installEnvironments(manager: 'npm' | 'uv', command: string, env: Record<string, string>) {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(3000)])
    const inChina = await regionService.isInChina(signal).catch(() => false)
    this.abort.signal.throwIfAborted()
    if (!inChina) return [env]
    if (manager === 'npm') {
      if (Object.keys(env).some((key) => key.toLowerCase() === 'npm_config_registry')) return [env]
      const registry = await this.run(command, ['config', 'get', 'registry', '--global'], env, 8000).catch(() => '')
      if (registry.trim().replace(/\/$/, '') !== OFFICIAL_NPM_REGISTRY) return [env]
      return [{ ...env, NPM_CONFIG_REGISTRY: CHINA_NPM_REGISTRY }, env]
    }
    // An existing uv configuration keeps ownership of index and authentication policy.
    if (
      Object.keys(env).some((key) =>
        /^(UV_(INDEX|DEFAULT_INDEX|EXTRA_INDEX|CONFIG|NO_CONFIG|NO_INDEX|OFFLINE|FIND_LINKS)|PIP_|XDG_CONFIG)/i.test(
          key
        )
      )
    )
      return [env]
    if (['APPDATA', 'PROGRAMDATA'].some((key) => env[key] && env[key] !== process.env[key])) return [env]
    const configured = await Promise.all(
      ['external.uv.user_config_file' as const, 'external.uv.system_config_file' as const].map(async (key) =>
        access(application.getPath(key)).then(
          () => true,
          (error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
        )
      )
    )
    if (configured.some(Boolean)) return [env]
    return [...CHINA_PIP_INDEXES.map((index) => ({ ...env, UV_DEFAULT_INDEX: index })), env]
  }

  private async fetchRegistry(): Promise<unknown> {
    const response = await fetch(REGISTRY_URL, {
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)])
    })
    if (!response.ok) throw new Error(`Registry HTTP ${response.status}`)
    return response.json()
  }

  private async isManagedPath(candidate: string): Promise<boolean> {
    if (!path.isAbsolute(candidate)) throw new Error('Package manager returned an invalid system path')
    return isManagedBinaryPath(candidate, [
      application.getPath('cherry.home'),
      application.getPath('feature.binary.data')
    ])
  }

  private run(
    command: string,
    args: string[],
    env: Record<string, string>,
    timeout = 15 * 60_000,
    includeStderr = false
  ): Promise<string> {
    this.abort.signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const child = crossPlatformSpawn(command, args, {
        env,
        cwd: application.getPath('sys.home'),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      })
      this.children.add(child)
      const stdout = createOutputTail(16_384)
      const stderr = createOutputTail(16_384)
      const timer = setTimeout(() => void terminateProcessTree(child, true, 'local agent installation'), timeout)
      child.stdout?.on('data', (data: Buffer) => stdout.append(data))
      child.stderr?.on('data', (data: Buffer) => stderr.append(data))
      child.once('error', reject)
      child.once('close', (code) => {
        clearTimeout(timer)
        this.children.delete(child)
        if (code === 0) resolve(includeStderr ? `${stdout.read()}\n${stderr.read()}` : stdout.read())
        else reject(new Error(stderr.read().trim() || stdout.read().trim() || `Installer exited with code ${code}`))
      })
    })
  }
}
