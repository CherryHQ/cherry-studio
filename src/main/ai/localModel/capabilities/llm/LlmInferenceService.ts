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

import { llamaServerCudaPaths } from '../../acquisition/runtimeStorage'
import { engineDefinitions } from '../../engines/registry'
import type { LocalCallOptions } from '../../engines/types'
import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile } from '../../installation/modelBundles'
import { resolveChatDependencies } from '../../installation/modelResources'
import { runtimeArtifactManager } from '../../installation/RuntimeArtifactManager'
import { resolveExecutionPlan } from '../../runtime/executionPlan'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { getLocalChatSettings } from './chatSettings'
import { planChatRuntime, probeChatHost } from './hardware'
import {
  LLM_INCOMPATIBLE_RUNTIME,
  type LlmLoadPlan,
  type LlmGenerationRequest,
  type LlmInferenceContract,
  type LlmInitData
} from './protocol'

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
  private observation?: {
    configured: number
    session: LocalSessionInfo
    firstTokenMs?: number
    tokensPerSecond?: number
  }
  private allocation?: { releaseId: string; memory: ReturnType<typeof planChatRuntime> }
  private running = 0

  constructor() {
    super(llmInferenceProcess, 'llm')
  }

  protected override runtimeConfigId(modelId: LocalModelBundleId) {
    const bundle = this.inferenceBundle(modelId)
    if (bundle.task !== 'llm') throw new Error('Invalid chat model')
    const { contextSize, memoryMode } = getLocalChatSettings(modelId).settings
    return [bundle.releaseId, contextSize, memoryMode].join(':')
  }

  protected override onWorkerStopped(): void {
    this.allocation = undefined
    this.active = undefined
    this.observation = undefined
  }

  getResidentPlan() {
    const current = this.residency()
    if (!current?.session || !this.allocation) return undefined
    return { id: current.id, ...this.allocation }
  }

  getObservedRuntime() {
    const current = this.residency()
    if (!current?.session?.backend) return undefined
    const { engine, backend, slots, effectiveContextSize, gpuLayers } = current.session
    return {
      modelId: current.id,
      engine,
      backend,
      slots: slots ?? 1,
      effectiveContextSize,
      gpuLayers,
      firstTokenMs: this.observation?.firstTokenMs,
      tokensPerSecond: this.observation?.tokensPerSecond
    }
  }

  getEffectiveContextSize(modelId: LocalModelBundleId, configuredContextSize: number): number | undefined {
    const current = this.residency()
    return current?.id === modelId && this.observation?.configured === configuredContextSize
      ? current.session?.effectiveContextSize
      : undefined
  }

  protected onReady(): void {
    const syncIdleTimeout = () => {
      if (this.residentModelId)
        this.applyIdleTimeout(getLocalChatSettings(this.residentModelId).settings.idleUnloadMinutes)
    }
    const preferences = application.get('PreferenceService')
    this.registerDisposable(preferences.subscribeChange('feature.local_model.chat_settings', syncIdleTimeout))
    this.registerDisposable(preferences.subscribeChange('feature.local_model.idle_unload_minutes', syncIdleTimeout))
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
      const session = await this.request('load', input, {
        signal: controller.signal,
        onHostCall: this.loadPlanner(modelId)
      })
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
    if (dependencies.status !== 'ready') {
      if (dependencies.status === 'incompatible') {
        const message = dependencies.detail
          ? t('local_model.errors.incompatible_runtime_detail', { detail: dependencies.detail })
          : t('local_model.errors.incompatible_runtime')
        throw Object.assign(new Error(message, { cause: dependencies }), {
          code: LLM_INCOMPATIBLE_RUNTIME,
          ...(dependencies.detail && { detail: dependencies.detail })
        })
      }
      throw new Error(t('local_model.errors.chat_not_downloaded'), { cause: dependencies })
    }
    const modelDir = dependencies.dir
    const settings = getLocalChatSettings(modelId).settings
    const plan = resolveExecutionPlan({
      stream,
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

  // The worker requests a fresh budget only when it actually allocates, including after an idle exit.
  private loadPlanner(modelId: LocalModelBundleId) {
    const bundle = this.inferenceBundle(modelId)
    if (bundle.task !== 'llm') throw new Error('Invalid chat model')
    const { settings } = getLocalChatSettings(modelId)
    return async (method: string, _input: unknown, signal: AbortSignal): Promise<LlmLoadPlan> => {
      if (method !== 'prepareLoad') throw new Error('Unsupported local inference operation')
      this.observation = undefined
      this.allocation = undefined
      const host = await probeChatHost()
      signal.throwIfAborted()
      const plan = planChatRuntime(bundle, host, settings)
      const { backend, slots } = plan
      const engine = bundle.runtime.engine
      if (plan.fit === 'not_recommended') throw new Error(t('local_model.errors.budget'))
      if (plan.budgetBytes === undefined) throw new Error(t('local_model.errors.unknown_memory'))
      const cuda = engine === 'llama-server' && backend === 'cuda' ? llamaServerCudaPaths() : undefined
      if (engine === 'llama-server' && backend === 'cuda' && !cuda) throw new Error(t('local_model.errors.accelerator'))
      this.allocation = { releaseId: bundle.releaseId, memory: plan }
      return {
        backend,
        slots,
        ...(cuda && { cuda }),
        ...(plan.fitTargetMiB !== undefined && { fitTargetMiB: plan.fitTargetMiB })
      }
    }
  }

  async generate(
    modelId: LocalModelBundleId,
    input: LocalCallOptions,
    options: {
      signal?: AbortSignal
      onProgress?: (percent: number) => void
      onEvent?: (event: LanguageModelV3StreamPart) => void
    }
  ): Promise<LanguageModelV3GenerateResult> {
    const parallel = this.inferenceBundle(modelId).runtime.engine === 'llama-server'
    return this.dispatch(
      modelId,
      options.signal,
      async () => {
        const request = this.prepare(modelId, input, !!options.onEvent)
        const configured = request.runtime.maxContextSize
        const started = performance.now()
        let firstToken: number | undefined
        let observed: LlmInferenceService['observation']
        let contextSize = configured
        this.running++
        this.active = 'running'
        try {
          const result = await this.request('generate', request, {
            signal: options.signal,
            onHostCall: this.loadPlanner(modelId),
            onEvent: (event) => {
              if (event.type === 'session_lost') {
                this.observation = undefined
                return
              }
              if (event.type === 'session_info') {
                observed = { configured, session: event.session }
                contextSize = event.session.effectiveContextSize ?? configured
                if (!input.utilityTask || !this.observation) this.observation = observed
                return
              }
              if (event.type === 'prefill') {
                options.onProgress?.(event.percent)
                return
              }
              if (
                firstToken === undefined &&
                (event.type === 'text-delta' ||
                  event.type === 'reasoning-delta' ||
                  event.type === 'tool-input-delta') &&
                event.delta
              ) {
                firstToken = performance.now()
                if (observed) observed.firstTokenMs = Math.round(firstToken - started)
              }
              options.onEvent?.(event)
            }
          })
          const tokens = result.usage?.outputTokens?.total
          if (observed && firstToken !== undefined && tokens !== undefined && tokens > 1) {
            const elapsed = performance.now() - firstToken
            if (elapsed > 0) observed.tokensPerSecond = Math.round(((tokens - 1) * 10000) / elapsed) / 10
          }
          if (!input.utilityTask) {
            this.recent.push({
              id: modelId,
              contextSize,
              timeFirstTokenMs: firstToken !== undefined ? firstToken - started : null,
              timeCompletionMs: performance.now() - started,
              inputTokens: result.usage?.inputTokens?.total,
              outputTokens: tokens ?? null
            })
            if (this.recent.length > 30) this.recent.shift()
          }
          return result
        } finally {
          if (options.signal?.aborted && engineDefinitions[request.engine].abortDisposesSession)
            this.observation = undefined
          if (--this.running === 0) this.active = this.observation ? 'loaded' : undefined
        }
      },
      parallel,
      input.utilityTask ? -1 : 0
    )
  }
}
