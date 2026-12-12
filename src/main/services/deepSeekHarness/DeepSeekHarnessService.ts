import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isWin } from '@main/core/platform'
import { getGatewayModelCatalog } from '@main/features/apiGateway/utils/models'
import { t } from '@main/i18n'
import {
  CommandFailedError,
  createOutputTail,
  crossPlatformSpawn,
  executeCommand,
  terminateProcessTree,
  waitForProcessExit
} from '@main/utils/processRunner'
import { getRawShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import { parseUniqueModelId, type Model, type UniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type {
  DeepSeekHarnessPluginInventory,
  DeepSeekHarnessPluginSyncResult
} from '@shared/ipc/schemas/deepSeekHarness'
import type { BinaryAvailability } from '@shared/types/binary'
import {
  CLI_API_GATEWAY_PROVIDER_ID,
  CodeCli,
  DEEPSEEK_HARNESS_GATEWAY_ROUTE,
  isApiGatewayProviderId,
  normalizeDeepSeekHarnessSettings,
  type DeepSeekHarnessPermissionMode,
  type DeepSeekHarnessSettings
} from '@shared/types/codeCli'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { ManagedToolStatus, ManagedToolStatusState } from '@shared/types/managedTool'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { isNonChatModel } from '@shared/utils/model'
import { isLoginBasedProvider } from '@shared/utils/provider'
import { redactLiteral, redactSecretText } from '@shared/utils/redaction'

import {
  createDeepSeekHarnessDirectIdentity,
  type DeepSeekHarnessConfigReceipt,
  type DeepSeekHarnessMode,
  type DeepSeekHarnessProjection,
  renderDeepSeekHarnessGatewayPatch,
  resolveDeepSeekHarnessEndpoint,
  rollbackDeepSeekHarnessConfig,
  withDeepSeekHarnessConfigLock,
  writeDeepSeekHarnessAgentPreset,
  writeDeepSeekHarnessConfig
} from './config'
import {
  CODE_MATE_PROFILE,
  readDeepSeekHarnessPluginInventory,
  readDeepSeekHarnessPluginSources,
  toPluginInstallSpec
} from './plugins'

const logger = loggerService.withContext('DeepSeekHarnessService')

const START_TIMEOUT_MS = 30_000
const GRACEFUL_STOP_TIMEOUT_MS = 3000
const FORCE_STOP_TIMEOUT_MS = 1000
const OUTPUT_CAPTURE_LIMIT = 32 * 1024
const DIAGNOSTIC_LIMIT = 2000
const NO_KEY_PLACEHOLDER = 'no-key-required'
const CONFIGS_KEY = 'feature.code_cli.configs'
const LAUNCH_GATEWAY_CREDENTIAL_REF = 'CHERRY_DSH_GATEWAY_API_KEY'
const GATEWAY_CREDENTIAL_REF = 'CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY'
const MANAGED_CREDENTIAL_ENV = /^CHERRY_STUDIO_CODEMATE_(?:[A-F0-9]{12}|GATEWAY)_API_KEY$/i
const PLUGIN_INSTALL_TIMEOUT_MS = 5 * 60_000

interface DeepSeekHarnessStartInput extends DeepSeekHarnessSettings {
  mode: DeepSeekHarnessMode
  uniqueModelId: UniqueModelId
}

interface DeepSeekHarnessRuntime {
  path: string
  env: NodeJS.ProcessEnv
}

interface GatewayLaunch {
  patchPath: string
  apiKey: string
  env: NodeJS.ProcessEnv
  dispose: () => Promise<void>
  setModel: (modelId: string) => boolean
}

interface GatewayTarget {
  model: Model
  modelId: string
}

interface PreparedAgentGateway {
  patchPath: string
  env: NodeJS.ProcessEnv
  dispose: () => Promise<void>
  contextWindow?: number
  modelSwitch?: {
    contextWindow?: number
    pending(): { id: string; contextWindow?: number; authorize(): boolean } | undefined
  }
}

export type DeepSeekHarnessModelOverride =
  | { kind: 'native'; modelId: string }
  | { kind: 'cherry'; modelId: UniqueModelId }

@Injectable('DeepSeekHarnessService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ApiGatewayService'])
export class DeepSeekHarnessService extends BaseService {
  private readonly operationMutex = new Mutex()
  private readonly pluginMutex = new Mutex()
  private status: ManagedToolStatus = 'stopped'
  private url: string | undefined
  private child: ChildProcess | null = null
  private stoppingChild: ChildProcess | null = null
  private runningPermissionMode: DeepSeekHarnessPermissionMode | undefined
  /** The gateway selection and credential the running WebUI was launched with. */
  private runningGateway: { selection: string; dispose: () => Promise<void> } | undefined
  private readonly startupAbortControllers = new Set<AbortController>()
  // Bumped by every status publication; request paths use it to detect no-op completions.
  private statusTransitionId = 0

  protected onInit(): void {
    application.get('CacheService').setShared('feature.deepseek_harness.status', this.getStatus())
  }

  protected async onStop(): Promise<void> {
    await this.stop()
  }

  getStatus(): ManagedToolStatusState {
    return { status: this.status, ...(this.url ? { url: this.url } : {}) }
  }

  /** Lists Code Mate's DSH plugins and the plugins other profiles of the managed DSH home could contribute. */
  listPlugins(): Promise<DeepSeekHarnessPluginInventory> {
    return readDeepSeekHarnessPluginInventory(application.getPath('external.deepseek_harness.config'))
  }

  /**
   * Installs plugins that another profile already has into Code Mate's `acp` profile, one at a time.
   * Only names found available on disk are installed, so the renderer can never choose what gets installed.
   */
  async syncPlugins(names: readonly string[]): Promise<DeepSeekHarnessPluginSyncResult[]> {
    return this.pluginMutex.runExclusive(async () => {
      const dshHome = application.getPath('external.deepseek_harness.config')
      const { available } = await readDeepSeekHarnessPluginSources(dshHome)
      let runtime: DeepSeekHarnessRuntime | undefined
      const results: DeepSeekHarnessPluginSyncResult[] = []
      for (const name of new Set(names)) {
        const plugin = available.find((candidate) => candidate.name === name)
        if (!plugin) {
          results.push({ name, success: false, message: t('deepseek_harness.plugin_not_available', { name }) })
          continue
        }
        try {
          runtime ??= await this.resolveRuntime()
          await runPluginInstall(
            runtime.path,
            ['plugin', '--profile', CODE_MATE_PROFILE, 'add', '--save-exact', await toPluginInstallSpec(plugin)],
            stripManagedCredentialEnv({ ...runtime.env, DSH_HOME: dshHome })
          )
          results.push({ name, success: true })
        } catch (error) {
          logger.warn('Failed to sync DeepSeek Harness plugin', { name, error })
          results.push({ name, success: false, message: pluginFailureMessage(error) })
        }
      }
      return results
    })
  }

  async writeConfigFiles<T>(write: () => Promise<T>): Promise<T> {
    return this.operationMutex.runExclusive(async () => {
      this.assertConfigEditable()
      return withDeepSeekHarnessConfigLock(application.getPath('external.deepseek_harness.config'), write)
    })
  }

  private assertConfigEditable(): void {
    if (this.child || this.stoppingChild || this.status === 'starting' || this.status === 'running') {
      throw new Error(t('code_cli.config.service_running', { tool: 'DeepSeek Harness' }))
    }
  }

  async applyModel(input: DeepSeekHarnessStartInput): Promise<void> {
    await this.operationMutex.runExclusive(async () => {
      if (input.mode === 'gateway') await this.applyGatewaySelection(input)
      else await this.syncConfig({ ...input, mode: 'direct' })
    })
  }

  async selectGatewayModel(uniqueModelId: UniqueModelId): Promise<void> {
    const preferences = application.get('PreferenceService')
    const providerId = CLI_API_GATEWAY_PROVIDER_ID
    await this.operationMutex.runExclusive(async () => {
      this.assertConfigEditable()
      const previous = preferences.get(CONFIGS_KEY)[CodeCli.DEEPSEEK_HARNESS]?.providers[providerId]
      await this.applyGatewaySelection({ uniqueModelId, ...normalizeDeepSeekHarnessSettings(previous?.config) })
      const configs = preferences.get(CONFIGS_KEY)
      const state = configs[CodeCli.DEEPSEEK_HARNESS]
      await preferences.set(CONFIGS_KEY, {
        ...configs,
        [CodeCli.DEEPSEEK_HARNESS]: {
          ...state,
          current: providerId,
          providers: {
            ...state?.providers,
            [providerId]: { ...state?.providers[providerId], modelId: uniqueModelId }
          }
        }
      })
    })
  }

  async prepareAgent(
    sessionId?: string,
    overrideSelection?: DeepSeekHarnessModelOverride
  ): Promise<{ nativeModel: string; gateway?: PreparedAgentGateway } | undefined> {
    return this.operationMutex.runExclusive(async () => {
      if (overrideSelection?.kind === 'native') return undefined
      const preferences = application.get('PreferenceService')
      const state = preferences.get(CONFIGS_KEY)[CodeCli.DEEPSEEK_HARNESS]
      if (overrideSelection?.kind === 'cherry') {
        // Only the shipped ACP profile has the `acp` entry the gateway patch selects the model through.
        if (!sessionId) throw new Error(t('deepseek_harness.gateway_requires_default_profile'))
        const settings = normalizeDeepSeekHarnessSettings(state?.providers[CLI_API_GATEWAY_PROVIDER_ID]?.config)
        const target = this.resolveGatewayTarget(overrideSelection.modelId)
        const { patchPath, env, dispose } = await this.prepareGatewayLaunch(target, settings, 'acp', sessionId, {
          includeCatalog: false
        })
        return {
          nativeModel: JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, target.modelId]),
          gateway: {
            patchPath,
            env,
            dispose,
            contextWindow: target.model.contextWindow
          }
        }
      }
      if (!state?.current) return
      const selected = state.providers[state.current]
      const uniqueModelId = selected?.modelId
      if (!uniqueModelId) return
      const settings = normalizeDeepSeekHarnessSettings(selected.config)
      if (!isApiGatewayProviderId(state.current)) {
        const { projection } = await this.syncConfig({ uniqueModelId, mode: 'direct', ...settings })
        return { nativeModel: JSON.stringify([projection.route, projection.modelId]) }
      }
      // Only the shipped ACP profile has the `acp` entry the gateway patch selects the model through.
      if (!sessionId) throw new Error(t('deepseek_harness.gateway_requires_default_profile'))
      const target = await this.applyGatewaySelection({ uniqueModelId, ...settings })
      const { patchPath, env, dispose, setModel } = await this.prepareGatewayLaunch(target, settings, 'acp', sessionId)
      let authorizedModel = uniqueModelId
      return {
        nativeModel: JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, target.modelId]),
        gateway: {
          patchPath,
          env,
          dispose,
          modelSwitch: {
            contextWindow: target.model.contextWindow,
            pending: () => {
              const selection = preferences.get(CONFIGS_KEY)[CodeCli.DEEPSEEK_HARNESS]
              const modelId = selection?.providers[CLI_API_GATEWAY_PROVIDER_ID]?.modelId
              if (selection?.current !== CLI_API_GATEWAY_PROVIDER_ID || !modelId || modelId === authorizedModel) return
              const next = this.resolveGatewayTarget(modelId)
              return {
                id: JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, next.modelId]),
                contextWindow: next.model.contextWindow,
                authorize: () => {
                  if (!setModel(next.modelId)) return false
                  authorizedModel = modelId
                  return true
                }
              }
            }
          }
        }
      }
    })
  }

  /** Validates a gateway selection and records only the user's chosen agent preset in the DSH home. */
  private async applyGatewaySelection(input: Pick<DeepSeekHarnessStartInput, 'uniqueModelId' | 'agentPreset'>) {
    const target = this.resolveGatewayTarget(input.uniqueModelId)
    await writeDeepSeekHarnessAgentPreset(
      AbsoluteFilePathSchema.parse(application.getPath('external.deepseek_harness.config')),
      input.agentPreset
    )
    return target
  }

  /** A credential scoped to one DSH process and a `--patch` overlay routing it to the gateway. */
  private async prepareGatewayLaunch(
    target: GatewayTarget,
    settings: DeepSeekHarnessSettings,
    plugin: 'acp' | 'agent-default-model',
    sessionId?: string,
    options?: { includeCatalog?: boolean }
  ): Promise<GatewayLaunch> {
    const dir = await mkdtemp(application.getPath('app.temp', 'dsh-gateway-'))
    const cleanup = () =>
      rm(dir, { recursive: true, force: true }).catch((error) => {
        logger.warn('Failed to remove DeepSeek Harness gateway patch', { error })
      })
    try {
      const lease = await application.get('ApiGatewayService').createScopedCredential({
        paths: ['/v1/chat/completions'],
        model: target.modelId,
        ...(sessionId && { agentSessionId: sessionId })
      })
      try {
        const patch = await renderDeepSeekHarnessGatewayPatch(
          AbsoluteFilePathSchema.parse(application.getPath('external.deepseek_harness.config')),
          {
            route: DEEPSEEK_HARNESS_GATEWAY_ROUTE,
            credentialRef: GATEWAY_CREDENTIAL_REF,
            credentialValue: lease.apiKey,
            displayName: 'Cherry Studio Unified Gateway',
            protocol: 'openai-completions',
            baseUrl: `${lease.baseUrl}/v1`,
            model: target.model,
            modelId: target.modelId,
            agentPreset: settings.agentPreset
          },
          plugin,
          LAUNCH_GATEWAY_CREDENTIAL_REF,
          (options?.includeCatalog ?? plugin === 'acp') ? await getGatewayModelCatalog() : undefined,
          { replaceRouteModels: options?.includeCatalog === false }
        )
        const patchPath = path.join(dir, 'gateway.patch.yml')
        await writeFile(patchPath, patch, { mode: 0o600 })
        return {
          patchPath,
          apiKey: lease.apiKey,
          env: { [LAUNCH_GATEWAY_CREDENTIAL_REF]: lease.apiKey },
          setModel: lease.setModel,
          dispose: () => {
            lease.dispose()
            return cleanup()
          }
        }
      } catch (error) {
        lease.dispose()
        throw error
      }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  /** Single status-transition point for the main-owned shared snapshot. */
  private setStatus(status: ManagedToolStatus, options?: { force?: boolean }): void {
    if (!options?.force && this.status === status) return
    this.status = status
    this.statusTransitionId++
    application.get('CacheService').setShared('feature.deepseek_harness.status', this.getStatus())
  }

  async start(
    input: DeepSeekHarnessStartInput
  ): Promise<{ success: true; url: string } | { success: false; message: string }> {
    const startupAbortController = new AbortController()
    this.startupAbortControllers.add(startupAbortController)
    try {
      return await this.operationMutex.runExclusive(async () => {
        if (startupAbortController.signal.aborted) {
          return { success: false, message: 'DeepSeek Harness startup was cancelled' }
        }
        const selection =
          input.mode === 'gateway' ? JSON.stringify([input.uniqueModelId, input.agentPreset]) : undefined
        if (
          this.child &&
          this.status === 'running' &&
          this.url &&
          this.runningPermissionMode === input.permissionMode &&
          this.runningGateway?.selection === selection
        ) {
          if (selection) {
            this.setStatus('running', { force: true })
            return { success: true, url: this.url }
          }
          const runningChild = this.child
          const transitionBefore = this.statusTransitionId
          try {
            const { receipt } = await this.syncConfig({ ...input, mode: 'direct' })
            if (
              startupAbortController.signal.aborted ||
              this.child !== runningChild ||
              this.status !== 'running' ||
              !this.url
            ) {
              await this.rollbackConfig(receipt)
              throw new Error(
                startupAbortController.signal.aborted
                  ? 'DeepSeek Harness startup was cancelled'
                  : 'DeepSeek Harness exited while updating its configuration'
              )
            }
            // Idempotent success publishes nothing on its own — republish so a
            // renderer that missed an earlier update is corrected by this request.
            if (this.statusTransitionId === transitionBefore) this.setStatus('running', { force: true })
            return { success: true, url: this.url }
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to update DeepSeek Harness configuration'
            return { success: false, message: sanitizeDiagnostic(message) }
          }
        }
        if (this.child) await this.stopOwnedProcessLocked()
        if (startupAbortController.signal.aborted) {
          return { success: false, message: 'DeepSeek Harness startup was cancelled' }
        }

        let receipt: DeepSeekHarnessConfigReceipt | undefined
        let runtime: DeepSeekHarnessRuntime | undefined
        let gateway: GatewayLaunch | undefined
        try {
          this.url = undefined
          this.setStatus('starting')
          runtime = await this.resolveRuntime()
          if (startupAbortController.signal.aborted) {
            throw new Error('DeepSeek Harness startup was cancelled')
          }
          let secret: string
          if (input.mode === 'gateway') {
            const target = await this.applyGatewaySelection(input)
            gateway = await this.prepareGatewayLaunch(target, input, 'agent-default-model')
            secret = gateway.apiKey
          } else {
            const synced = await this.syncConfig({ ...input, mode: 'direct' })
            receipt = synced.receipt
            secret = synced.projection.credentialValue
          }
          if (startupAbortController.signal.aborted) {
            throw new Error('DeepSeek Harness startup was cancelled')
          }
          const url = await this.spawnAndWaitForReady(
            runtime,
            secret,
            input.permissionMode,
            startupAbortController.signal,
            gateway
          )
          if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) {
            throw new Error('DeepSeek Harness exited immediately after becoming ready')
          }
          this.url = url
          this.setStatus('running')
          this.runningPermissionMode = input.permissionMode
          if (gateway && selection) this.runningGateway = { selection, dispose: gateway.dispose }
          return { success: true, url }
        } catch (error) {
          // Terminal state first: the cleanup-driven termination handler must not
          // publish 'stopped' for a failed launch on its way to 'error'.
          this.url = undefined
          this.setStatus('error')
          // No storage-content gate by design (#20395): archive-only homes are valid to the
          // runtime, so only its own startup verdict fails launch; record its version for reports.
          const aborted = startupAbortController.signal.aborted
          const dshVersion = !aborted && runtime ? await readDshVersion(runtime.path) : undefined
          if (!aborted) logger.warn('DeepSeek Harness failed to start', { ...(dshVersion ? { dshVersion } : {}) })
          await this.stopOwnedProcessLocked().catch((stopError) => {
            logger.warn('Failed to stop DeepSeek Harness after launch failure', stopError as Error)
          })
          if (receipt) await this.rollbackConfig(receipt)
          await gateway?.dispose()
          const message = error instanceof Error ? error.message : 'Failed to start DeepSeek Harness'
          return { success: false, message: sanitizeDiagnostic(message) }
        }
      })
    } finally {
      this.startupAbortControllers.delete(startupAbortController)
    }
  }

  async stop(): Promise<void> {
    for (const startup of this.startupAbortControllers) startup.abort()
    await this.operationMutex.runExclusive(async () => {
      const transitionBefore = this.statusTransitionId
      await this.stopOwnedProcessLocked()
      this.url = undefined
      this.runningPermissionMode = undefined
      this.setStatus('stopped')
      // A no-op stop (already stopped) still confirms the terminal state to the renderer.
      if (this.statusTransitionId === transitionBefore) this.setStatus('stopped', { force: true })
    })
  }

  private async rollbackConfig(receipt: DeepSeekHarnessConfigReceipt): Promise<void> {
    try {
      const rolledBack = await rollbackDeepSeekHarnessConfig(receipt)
      if (!rolledBack) logger.warn('Skipped DeepSeek Harness config rollback because the files changed concurrently')
    } catch (error) {
      logger.warn('Failed to roll back DeepSeek Harness config', error as Error)
    }
  }

  private async findBinary(): Promise<Exclude<BinaryAvailability, { source: 'none' }> | null> {
    const snapshot = (await application.get('BinaryManager').getToolSnapshots(['dsh'])).dsh
    return snapshot.availability.source === 'none' ? null : snapshot.availability
  }

  private async resolveRuntime(): Promise<DeepSeekHarnessRuntime> {
    const binary = await this.findBinary()
    if (!binary) throw new Error('DeepSeek Harness is not installed')
    const env = binary.source === 'system' ? await getRawShellEnv() : await refreshShellEnv()
    return { path: AbsoluteFilePathSchema.parse(binary.path), env }
  }

  private async syncConfig(input: DeepSeekHarnessStartInput & { mode: 'direct' }): Promise<{
    projection: DeepSeekHarnessProjection
    receipt: DeepSeekHarnessConfigReceipt
  }> {
    const projection = await this.resolveProjection(input)
    const receipt = await writeDeepSeekHarnessConfig(
      AbsoluteFilePathSchema.parse(application.getPath('external.deepseek_harness.config')),
      projection
    )
    return { projection, receipt }
  }

  private resolveModel(uniqueModelId: UniqueModelId) {
    const { providerId, modelId } = parseUniqueModelId(UniqueModelIdSchema.parse(uniqueModelId))
    const provider = providerService.getByProviderId(providerId)
    let model: Model
    try {
      model = modelService.getByKey(providerId, modelId)
    } catch (error) {
      if (error instanceof DataApiError && error.code === ErrorCode.NOT_FOUND) {
        throw new Error(t('deepseek_harness.model_unavailable'))
      }
      throw error
    }
    if (!provider.isEnabled || !model.isEnabled) throw new Error('The selected DeepSeek Harness model is disabled')
    if (isNonChatModel(model)) throw new Error('The selected DeepSeek Harness model must support chat')
    return { providerId, modelId, provider, model }
  }

  private resolveGatewayTarget(uniqueModelId: UniqueModelId): GatewayTarget {
    const { providerId, modelId, model } = this.resolveModel(uniqueModelId)
    return { model, modelId: formatGatewayModelId(providerId, model.apiModelId ?? modelId) }
  }

  private async resolveProjection(input: DeepSeekHarnessStartInput): Promise<DeepSeekHarnessProjection> {
    const { modelId, provider, model } = this.resolveModel(input.uniqueModelId)

    if (isLoginBasedProvider(provider)) {
      throw new Error('This provider must be used through the Unified Gateway')
    }
    const { protocol, baseUrl } = resolveDeepSeekHarnessEndpoint(provider, model)
    const { route, credentialRef } = createDeepSeekHarnessDirectIdentity(provider.id, protocol)
    const apiKey = providerService.getApiKeys(provider.id, { enabled: true })[0]?.key
    if (!apiKey && !provider.authOptional) throw new Error(`Provider ${provider.id} has no enabled API key`)

    return {
      route,
      credentialRef,
      credentialValue: apiKey ?? NO_KEY_PLACEHOLDER,
      displayName: `Cherry Studio: ${provider.name}`,
      protocol,
      baseUrl,
      model,
      modelId: model.apiModelId ?? modelId,
      agentPreset: input.agentPreset
    }
  }

  private async spawnAndWaitForReady(
    runtime: DeepSeekHarnessRuntime,
    secret: string,
    permissionMode: DeepSeekHarnessPermissionMode,
    signal: AbortSignal,
    gateway?: GatewayLaunch
  ): Promise<string> {
    const env = stripManagedCredentialEnv({
      ...runtime.env,
      DSH_HOME: application.getPath('external.deepseek_harness.config'),
      DSH_PERMISSION_MODE: permissionMode,
      ...gateway?.env
    })
    const patch = gateway ? ['--patch', gateway.patchPath] : []

    const child = crossPlatformSpawn(
      runtime.path,
      ['web', ...patch, '--host', '127.0.0.1', '--port', '0', '--no-open'],
      {
        cwd: application.getPath('feature.deepseek_harness.workspace'),
        env,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
    this.child = child
    const handleTermination = (code: number | null, signal: NodeJS.Signals | null) =>
      this.handleChildTermination(child, code, signal)
    child.once('exit', handleTermination)
    child.once('close', handleTermination)
    child.on('error', (error) => {
      if (this.child === child && this.status === 'running') this.setStatus('error')
      logger.warn('Managed DeepSeek Harness process error', { message: sanitizeDiagnostic(error.message) })
    })

    try {
      return await waitForReady(child, secret, signal)
    } catch (error) {
      throw error instanceof Error ? error : new Error('DeepSeek Harness failed during startup')
    }
  }

  private handleChildTermination(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return
    this.child = null
    this.url = undefined
    this.runningPermissionMode = undefined
    void this.runningGateway?.dispose()
    this.runningGateway = undefined
    if (this.stoppingChild === child) {
      this.stoppingChild = null
      // A teardown that began after the state already left starting/running (failed-launch
      // cleanup sets 'error' first) must not revive 'stopped'.
      if (this.status === 'starting' || this.status === 'running') this.setStatus('stopped')
      return
    }
    if (this.status === 'starting' || this.status === 'running') {
      this.setStatus('error')
      logger.warn('Managed DeepSeek Harness process exited unexpectedly', { code, signal })
    }
  }

  private async stopOwnedProcessLocked(): Promise<void> {
    const child = this.child
    if (!child) return
    this.stoppingChild = child
    if (process.platform === 'win32') {
      // Headless Windows console trees ignore non-forced taskkill /T, avoiding a 3s stall on stop.
      await terminateProcessTree(child, true, 'DeepSeek Harness')
      if (!(await waitForProcessExit(child, GRACEFUL_STOP_TIMEOUT_MS))) {
        throw new Error('DeepSeek Harness did not exit after forced termination')
      }
      return
    }
    await terminateProcessTree(child, false, 'DeepSeek Harness')
    if (await waitForProcessExit(child, GRACEFUL_STOP_TIMEOUT_MS)) return

    await terminateProcessTree(child, true, 'DeepSeek Harness')
    if (!(await waitForProcessExit(child, FORCE_STOP_TIMEOUT_MS))) {
      throw new Error('DeepSeek Harness did not exit after forced termination')
    }
  }
}

function sanitizeDiagnostic(value: string, secret?: string): string {
  return redactSecretText(redactLiteral(value, secret)).slice(0, DIAGNOSTIC_LIMIT)
}

/**
 * Runs one `dsh plugin` install in its own process group. DSH's CLI mode runs pnpm inside that group, so a
 * timeout stops the whole tree before returning and a retry can never overlap a still-writing install.
 */
async function runPluginInstall(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const child = crossPlatformSpawn(command, args, { env, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout = createOutputTail(DIAGNOSTIC_LIMIT)
  const stderr = createOutputTail(DIAGNOSTIC_LIMIT)
  child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code))
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PLUGIN_INSTALL_TIMEOUT_MS)
  })
  try {
    const outcome = await Promise.race([exited, timedOut])
    if (outcome === 'timeout') {
      await terminateProcessTree(child, false, 'DeepSeek Harness plugin install')
      await waitForProcessExit(child, GRACEFUL_STOP_TIMEOUT_MS)
      // Kill the group even when DSH exited, so no pnpm straggler keeps writing the profile.
      await terminateProcessTree(child, true, 'DeepSeek Harness plugin install')
      await waitForProcessExit(child, FORCE_STOP_TIMEOUT_MS)
      throw new Error(t('deepseek_harness.plugin_install_timeout', { minutes: PLUGIN_INSTALL_TIMEOUT_MS / 60_000 }))
    }
    if (outcome !== 0) throw new CommandFailedError(outcome ?? -1, stdout.read(), stderr.read())
  } finally {
    clearTimeout(timer)
  }
}

function pluginFailureMessage(error: unknown): string {
  const output =
    error instanceof CommandFailedError
      ? error.stderr.trim() || error.stdout.trim() || error.message
      : error instanceof Error
        ? error.message
        : String(error)
  return redactSecretText(output).slice(-DIAGNOSTIC_LIMIT)
}

function stripManagedCredentialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of Object.keys(env)) {
    if (MANAGED_CREDENTIAL_ENV.test(name)) delete env[name]
  }
  return env
}

async function readDshVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const stdout = await executeCommand(binaryPath, ['--version'], {
      timeout: 3000,
      maxOutputBytes: 4096,
      env: stripManagedCredentialEnv({ ...process.env })
    })
    return stdout.split('\n', 1)[0]?.trim().slice(0, 80) || undefined
  } catch {
    return undefined
  }
}

function parseReadyUrl(output: string): string | undefined {
  for (const match of output.matchAll(/^dsh web: (\S+)\r?\n/gm)) {
    const candidate = match[1]
    const address = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})/.exec(candidate)
    if (!address) continue
    const port = Number(address[1])
    if (port > 65535) continue

    try {
      const url = new URL(candidate)
      if (
        url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.hash
      ) {
        continue
      }

      const baseUrl = `http://127.0.0.1:${address[1]}`
      if (!url.search) {
        if (candidate !== baseUrl && candidate !== `${baseUrl}/`) continue
        return baseUrl
      }

      const params = [...url.searchParams]
      const token = params.length === 1 && params[0][0] === 'token' ? params[0][1] : undefined
      if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token) || candidate !== `${baseUrl}/?token=${token}`) continue
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

async function assertWebReady(url: string): Promise<void> {
  const readyUrl = new URL(url)
  const response = await fetch(readyUrl.toString(), { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  await response.body?.cancel()
  // RFC 9110 section 10.2.2 allows a relative Location reference; dsh >= 0.1.7-rc.2 emits "./"
  // for the root request. Resolve the header instead of comparing it verbatim (#21132).
  const exchangedToken =
    readyUrl.searchParams.has('token') &&
    response.status === 303 &&
    resolvesTo(response.headers.get('location'), readyUrl, '/')
  if (response.status !== 200 && !exchangedToken) {
    throw new Error(`DeepSeek Harness Web UI returned HTTP ${response.status}`)
  }
}

function resolvesTo(location: string | null, baseUrl: URL, target: string): boolean {
  if (!location) return false
  try {
    return new URL(location, baseUrl).href === new URL(target, baseUrl).href
  } catch {
    return false
  }
}

function waitForReady(child: ChildProcess, secret: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout = createOutputTail(OUTPUT_CAPTURE_LIMIT)
    const stderr = createOutputTail(OUTPUT_CAPTURE_LIMIT)
    let checkingUrl = false
    let settled = false

    const cleanup = () => {
      clearTimeout(timeout)
      child.stdout?.off('data', onStdout)
      child.stderr?.off('data', onStderr)
      child.off('error', onError)
      child.off('exit', onClose)
      child.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
      child.stdout?.resume()
      child.stderr?.resume()
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      const diagnostic = sanitizeDiagnostic(
        [error.message, stderr.read(), stdout.read()].filter(Boolean).join('\n'),
        secret
      )
      reject(new Error(diagnostic || 'DeepSeek Harness failed during startup'))
    }
    const onStdout = (chunk: Buffer) => {
      stdout.append(chunk)
      const url = parseReadyUrl(stdout.read())
      if (!url || checkingUrl) return
      checkingUrl = true
      void assertWebReady(url)
        .then(() => {
          if (settled) return
          settled = true
          cleanup()
          resolve(url)
        })
        .catch((error) => fail(error instanceof Error ? error : new Error('DeepSeek Harness Web UI is unavailable')))
    }
    const onStderr = (chunk: Buffer) => stderr.append(chunk)
    const onError = (error: Error) => fail(error)
    const onAbort = () => fail(new Error('DeepSeek Harness startup was cancelled'))
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      fail(new Error(`DeepSeek Harness exited before it was ready (code ${String(code)}, signal ${String(signal)})`))
    const timeout = setTimeout(() => fail(new Error('DeepSeek Harness startup timed out')), START_TIMEOUT_MS)

    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('error', onError)
    child.once('exit', onClose)
    child.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}
