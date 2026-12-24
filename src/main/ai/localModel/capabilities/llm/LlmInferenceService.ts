import path from 'node:path'

import { application } from '@application'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { t } from '@main/i18n'
import { DEFAULT_IDLE_UNLOAD_MINUTES } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { llamaServerCudaPaths } from '../../acquisition/runtimeStorage'
import { bundleFile } from '../../installation/modelBundles'
import { chatRuntimeDir } from '../../installation/modelResources'
import { runtimeArtifactManager } from '../../installation/RuntimeArtifactManager'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { videoDecoder } from '../../runtime/modelRuntime'
import { getLocalChatSettings } from './chatSettings'
import { planChatRuntime, probeChatHost } from './hardware'
import type {
  LlmContextInfo,
  LlmLoadPlan,
  LlmGenerateEvent,
  LlmGenerateInput,
  LlmGenerateResult,
  LlmGenerationRequest,
  LlmInferenceContract,
  LlmInitData
} from './protocol'

type ObservedRuntime = Omit<LlmContextInfo, 'type'> & {
  modelId: LocalModelBundleId
  engine: LlmGenerationRequest['engine']
  firstTokenMs?: number
  tokensPerSecond?: number
}

export const llmInferenceProcess = defineUtilityProcess<LlmInferenceContract, LlmInitData>({
  id: 'inference.llm',
  entry: 'inference-llm',
  cancellation: 'cooperative',
  // Agent turns pause for tool execution; reloading the weights after each pause costs seconds.
  idleTimeoutMs: DEFAULT_IDLE_UNLOAD_MINUTES * 60_000,
  createInitData: async () => {
    return {
      appPath: application.getPath('app.root'),
      binsDir: path.dirname(path.dirname(runtimeArtifactManager.entryPath('node-llama-cpp')))
    }
  }
})

@Injectable('LlmInferenceService')
@ServicePhase(Phase.WhenReady)
export class LlmInferenceService extends InferenceServiceBase<LlmInferenceContract> {
  private observed?: ObservedRuntime
  private configured?: number
  private allocation?: { releaseId: string; memory: ReturnType<typeof planChatRuntime> }

  constructor() {
    super(llmInferenceProcess, 'llm')
  }

  protected override runtimeProfileId(modelId: LocalModelBundleId) {
    const bundle = this.inferenceBundle(modelId)
    if (bundle.task !== 'llm') throw new Error('Invalid chat model')
    const { contextSize, memoryMode } = getLocalChatSettings(modelId).settings
    return [bundle.releaseId, contextSize, memoryMode].join(':')
  }

  protected override onWorkerStopped(): void {
    this.observed = undefined
    this.allocation = undefined
  }

  getResidentPlan() {
    const active = this.getObservedRuntime()
    if (!active || !this.allocation) return undefined
    return { id: active.modelId, ...this.allocation }
  }

  getObservedRuntime() {
    if (this.observed && !application.get('UtilityProcessManager').isRunning(llmInferenceProcess))
      this.observed = undefined
    return this.observed
  }

  getEffectiveContextSize(modelId: LocalModelBundleId, configuredContextSize: number): number | undefined {
    const active = this.getObservedRuntime()
    return active?.modelId === modelId && this.configured === configuredContextSize
      ? active.effectiveContextSize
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

  async generate(
    modelId: LocalModelBundleId,
    input: LlmGenerateInput,
    options: {
      signal?: AbortSignal
      onProgress?: (percent: number) => void
      onEvent: (event: LlmGenerateEvent) => void
    }
  ): Promise<LlmGenerateResult> {
    const installed = this.inferenceBundle(modelId)
    if (installed.task !== 'llm') throw new Error('Invalid chat model')
    const engine = installed.runtime.engine
    let observed: ObservedRuntime | undefined
    let prepareLoad: () => Promise<LlmLoadPlan>
    let started = 0
    let firstToken: number | undefined
    const result = await this.run(
      modelId,
      'generate',
      (): LlmGenerationRequest => {
        const bundle = this.inferenceBundle(modelId)
        if (bundle.task !== 'llm') throw new Error(`${modelId} is not a local chat model`)
        const runtime = bundle.runtime.config
        const media = input.messages.flatMap((message) =>
          message.role === 'user' ? (message.parts ?? []).filter((part) => part.type === 'file') : []
        )
        const modelDir = chatRuntimeDir(
          bundle,
          media.some((part) => part.mediaType.startsWith('video/'))
        )
        if (!modelDir) throw new Error(t('local_model.errors.chat_not_downloaded'))
        const { settings } = getLocalChatSettings(modelId)
        const { idleUnloadMinutes, contextSize, maxInputTokens, maxOutputTokens, temperature, topK, topP } = settings
        started = performance.now()
        this.configured = contextSize
        // The worker asks just before an allocation, including after an idle exit or server crash.
        prepareLoad = async () => {
          this.observed = undefined
          const plan = planChatRuntime(bundle, await probeChatHost(), settings)
          if (plan.fit === 'not_recommended') throw new Error(t('local_model.errors.budget'))
          if (plan.budgetBytes === undefined) throw new Error(t('local_model.errors.unknown_memory'))
          if (
            bundle.runtime.engine === 'node-llama-cpp' &&
            (plan.backend === 'cuda' || plan.backend === 'vulkan') &&
            !runtimeArtifactManager.hasAccelerator('node-llama-cpp', plan.backend)
          ) {
            throw new Error(t('local_model.errors.accelerator'))
          }
          this.allocation = { releaseId: bundle.releaseId, memory: plan }
          const { backend, slots } = plan
          if (bundle.runtime.engine === 'llama-server' && backend === 'cuda') {
            const cuda = llamaServerCudaPaths()
            if (!cuda) throw new Error(t('local_model.errors.accelerator'))
            return { backend, slots, cuda }
          }
          return { backend, slots }
        }
        this.applyIdleTimeout(idleUnloadMinutes)
        const request = {
          ...input,
          maxInputTokens: maxInputTokens || undefined,
          maxOutputTokens:
            maxOutputTokens > 0
              ? Math.min(input.maxOutputTokens ?? maxOutputTokens, maxOutputTokens)
              : input.maxOutputTokens,
          modelPath: path.join(modelDir, bundleFile(bundle, 'weights').relPath),
          runtime: {
            ...runtime,
            maxContextSize: contextSize,
            sampling: { ...runtime.sampling, temperature, topK, topP }
          }
        }
        const { engine, projector } = bundle.runtime
        switch (engine) {
          case 'mlx':
            return { ...request, engine, bindingPath: runtimeArtifactManager.entryPath('mlx-node') }
          case 'llama-server': {
            const decoder = videoDecoder(bundle.runtime)
            return {
              ...request,
              engine,
              executable: runtimeArtifactManager.entryPath(engine),
              ...(projector && { projector: path.join(modelDir, projector) }),
              // Small screenshots lose letters and digits at Qwen's native patch count.
              ...(projector && /^qwen3-[56]-/.test(bundle.release.modelId) && { imageMinTokens: 512 }),
              ...(decoder && { ffmpegDir: path.dirname(runtimeArtifactManager.entryPath(decoder)) })
            }
          }
          case 'node-llama-cpp':
            return { ...request, engine }
        }
      },
      {
        ...options,
        parallel: engine === 'llama-server',
        priority: input.utilityTask ? -1 : 0,
        onHostCall: async (method) => {
          if (method !== 'prepareLoad') throw new Error('Unsupported local inference operation')
          return prepareLoad()
        },
        onEvent: (event) => {
          if (event.type === 'prefill') {
            options.onProgress?.(event.percent)
            return
          }
          if (event.type === 'context_info') {
            observed = {
              modelId,
              engine,
              backend: event.backend,
              slots: event.slots,
              effectiveContextSize: event.effectiveContextSize,
              gpuLayers: event.gpuLayers
            }
            if (!input.utilityTask || !this.observed) this.observed = observed
            return
          }
          if (firstToken === undefined && event.delta) {
            firstToken = performance.now()
            if (observed) observed.firstTokenMs = Math.round(firstToken - started)
          }
          options.onEvent(event)
        }
      }
    )
    if (observed && firstToken !== undefined && result.usage?.outputTokens > 1) {
      const elapsed = performance.now() - firstToken
      if (elapsed > 0) observed.tokensPerSecond = Math.round(((result.usage.outputTokens - 1) * 10000) / elapsed) / 10
    }
    return result
  }
}
