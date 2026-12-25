import type { LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from '@ai-sdk/provider'

import { application } from '@application'
import { loggerService } from '@logger'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { t } from '@main/i18n'
import { DEFAULT_IDLE_UNLOAD_MINUTES } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import type { LocalSessionInfo } from '@shared/ipc/schemas/localModel'
import type { OutputFor } from '@shared/ipc/types'

import { engineDefinitions } from '../../engines/registry'
import type { LocalCallOptions } from '../../engines/types'
import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile } from '../../installation/modelBundles'
import { resolveChatDependencies } from '../../installation/modelResources'
import { runtimeArtifactManager } from '../../installation/RuntimeArtifactManager'
import { resolveExecutionPlan } from '../../runtime/executionPlan'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { getLocalChatSettings } from './chatSettings'
import type { LlmGenerationRequest, LlmInferenceContract, LlmInitData } from './protocol'

const logger = loggerService.withContext('LlmInferenceService')

export const llmInferenceProcess = defineUtilityProcess<LlmInferenceContract, LlmInitData>({
  id: 'inference.llm',
  entry: 'inference-llm',
  cancellation: 'cooperative',
  // Agent turns pause for tool execution; reloading the weights after each pause costs seconds.
  idleTimeoutMs: DEFAULT_IDLE_UNLOAD_MINUTES * 60_000,
  createInitData: () => ({ appPath: application.getPath('app.root') })
})

@Injectable('LlmInferenceService')
@ServicePhase(Phase.WhenReady)
export class LlmInferenceService extends InferenceServiceBase<LlmInferenceContract> {
  private observation?: { configured: number; session: LocalSessionInfo }

  constructor() {
    super(llmInferenceProcess, 'llm')
  }

  protected override async runtimeProfileId(modelId: LocalModelBundleId) {
    const { engine } = this.inferenceBundle(modelId).runtime
    return engineDefinitions[engine].profile?.(runtimeArtifactManager) ?? engine
  }

  protected override onWorkerStopped(): void {
    this.active = undefined
    this.observation = undefined
  }

  getEffectiveContextSize(modelId: LocalModelBundleId, configuredContextSize: number): number | undefined {
    const current = this.residency()
    return current?.id === modelId && this.observation?.configured === configuredContextSize
      ? current.session?.effectiveContextSize
      : undefined
  }

  protected onReady(): void {
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.local_model.chat_settings', () => {
        if (this.residentModelId)
          this.applyIdleTimeout(getLocalChatSettings(this.residentModelId).settings.idleUnloadMinutes)
      })
    )
  }

  private applyIdleTimeout(minutes: number): void {
    this.client.setIdleTimeoutMs(minutes === 0 ? undefined : minutes * 60_000)
  }

  readonly recent: OutputFor<'local_model.get_monitor'>['recent'] = []
  private active: 'loading' | 'running' | 'loaded' | undefined
  private loading?: { id: string; controller: AbortController }

  residency() {
    if (!this.residentModelId || !this.active) return null
    if (this.active === 'loaded' && !application.get('UtilityProcessManager').isProcessReady(llmInferenceProcess.id))
      return null
    return { id: this.residentModelId, state: this.active, session: this.observation?.session }
  }

  cancelLoad(id: string) {
    if (this.loading?.id === id) this.loading.controller.abort()
  }

  async load(modelId: LocalModelBundleId) {
    return this.enqueue(modelId, undefined, () => this.loadResident(modelId))
  }

  async replaceRuntime(
    modelId: LocalModelBundleId,
    signal: AbortSignal,
    commit: () => Promise<void>,
    rollback?: () => Promise<void>
  ) {
    return this.replaceModelThen(modelId, signal, commit, async () => {
      try {
        await this.loadResident(modelId)
      } catch (error) {
        if (!rollback) throw error
        await rollback()
        await this.loadResident(modelId).catch((cause) => logger.warn('Previous runtime reload failed', cause as Error))
        throw error
      }
    })
  }

  private async loadResident(modelId: LocalModelBundleId) {
    const controller = new AbortController()
    this.residentModelId = modelId
    this.observation = undefined
    this.loading = { id: modelId, controller }
    this.active = 'loading'
    try {
      const input = this.prepare(modelId, { prompt: [] })
      const session = await this.request('load', input, { signal: controller.signal })
      this.observation = { configured: input.runtime.maxContextSize, session }
      controller.signal.throwIfAborted()
      this.active = 'loaded'
    } catch (error) {
      await this.terminate()
      if (!controller.signal.aborted) throw error
    } finally {
      this.loading = undefined
    }
  }

  private prepare(modelId: LocalModelBundleId, input: LocalCallOptions, stream = false): LlmGenerationRequest {
    const bundle = this.inferenceBundle(modelId)
    if (bundle.task !== 'llm') throw new Error(`${modelId} is not a local chat model`)
    const media = input.prompt.flatMap((message) =>
      message.role === 'user' ? message.content.filter((part) => part.type === 'file') : []
    )
    const dependencies = resolveChatDependencies(
      bundle,
      media.some((part) => part.mediaType.startsWith('video/'))
    )
    if (dependencies.status !== 'ready')
      throw new Error(t('local_model.errors.chat_not_downloaded'), { cause: dependencies })
    const modelDir = dependencies.dir
    const settings = getLocalChatSettings(modelId).settings
    const plan = resolveExecutionPlan({
      stream,
      profile: this.launchedProfileId,
      bundle,
      modelDir,
      settings,
      input,
      modelPath: localModelStorageService.bundleFilePath(bundle, bundleFile(bundle, 'weights'), modelDir),
      entryPath: (id) => runtimeArtifactManager.entryPath(id),
      archive: () => {
        const file = bundleFile(bundle, 'runtime')
        return {
          runtimePath: localModelStorageService.bundleFilePath(bundle, file),
          runtimeHash: file.sha256,
          tempDir: application.getPath('app.temp')
        }
      }
    })
    this.applyIdleTimeout(settings.idleUnloadMinutes)
    return plan
  }

  async generate(
    modelId: LocalModelBundleId,
    input: LocalCallOptions,
    options: { signal?: AbortSignal; onEvent?: (event: LanguageModelV3StreamPart) => void }
  ): Promise<LanguageModelV3GenerateResult> {
    return this.enqueue(modelId, options.signal, async () => {
      const request = this.prepare(modelId, input, !!options.onEvent)
      const configuredContextSize = request.runtime.maxContextSize
      let loaded = false
      this.observation = undefined
      this.active = 'running'
      const start = performance.now()
      let timeFirstTokenMs: number | null = null
      let contextSize = configuredContextSize
      try {
        const result = await this.request('generate', request, {
          ...options,
          onEvent: (event) => {
            if (event.type === 'session_lost') {
              loaded = false
              this.observation = undefined
              return
            }
            if (event.type === 'session_info') {
              loaded = true
              contextSize = event.session.effectiveContextSize ?? configuredContextSize
              this.observation = { configured: configuredContextSize, session: event.session }
              return
            }
            if (
              timeFirstTokenMs === null &&
              (event.type === 'text-delta' || event.type === 'reasoning-delta' || event.type === 'tool-input-delta') &&
              event.delta
            ) {
              timeFirstTokenMs = performance.now() - start
            }
            options.onEvent?.(event)
          }
        })
        this.active = 'loaded'
        this.recent.push({
          id: modelId,
          contextSize,
          timeFirstTokenMs,
          timeCompletionMs: performance.now() - start,
          inputTokens: result.usage?.inputTokens?.total,
          outputTokens: result.usage?.outputTokens?.total ?? null
        })
        if (this.recent.length > 30) this.recent.shift()
        return result
      } catch (error) {
        this.active =
          loaded && !(options.signal?.aborted && engineDefinitions[request.engine].abortDisposesSession)
            ? 'loaded'
            : undefined
        if (!this.active) this.observation = undefined
        throw error
      }
    })
  }
}
