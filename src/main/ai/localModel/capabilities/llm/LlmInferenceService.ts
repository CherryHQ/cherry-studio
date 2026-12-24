import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { t } from '@main/i18n'
import { DEFAULT_IDLE_UNLOAD_MINUTES } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { detectLlamaAcceleration } from '../../acquisition/llamaAcceleration'
import { bundleFile } from '../../installation/modelBundles'
import { chatRuntimeDir } from '../../installation/modelResources'
import { runtimeArtifactManager } from '../../installation/RuntimeArtifactManager'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { videoDecoder } from '../../runtime/modelRuntime'
import { getLocalChatSettings } from './chatSettings'
import type {
  LlmGenerateEvent,
  LlmGenerateInput,
  LlmGenerateResult,
  LlmGenerationRequest,
  LlmInferenceContract,
  LlmInitData
} from './protocol'

const logger = loggerService.withContext('LlmInferenceService')

async function resolveBackend(): Promise<LlmInitData['backend']> {
  if (process.platform === 'darwin') return 'metal'
  const acceleration = await detectLlamaAcceleration()
  return acceleration && runtimeArtifactManager.hasAccelerator('node-llama-cpp', acceleration) ? acceleration : false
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
      binsDir: path.dirname(path.dirname(runtimeArtifactManager.entryPath('node-llama-cpp'))),
      backend: await resolveBackend()
    }
  }
})

@Injectable('LlmInferenceService')
@ServicePhase(Phase.WhenReady)
export class LlmInferenceService extends InferenceServiceBase<LlmInferenceContract> {
  private readonly effectiveContexts = new Map<LocalModelBundleId, { configured: number; effective: number }>()

  constructor() {
    super(llmInferenceProcess, 'llm')
  }

  protected override async runtimeProfileId(modelId: LocalModelBundleId) {
    const { engine } = this.inferenceBundle(modelId).runtime
    if (engine !== 'node-llama-cpp') return engine
    return (await resolveBackend()) || 'cpu'
  }

  protected override onWorkerStopped(): void {
    this.active = undefined
    this.effectiveContexts.clear()
  }

  getEffectiveContextSize(modelId: LocalModelBundleId, configuredContextSize: number): number | undefined {
    const entry = this.effectiveContexts.get(modelId)
    return entry?.configured === configuredContextSize ? entry.effective : undefined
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

  private active: 'loading' | 'running' | 'loaded' | undefined
  private loading?: { id: string; controller: AbortController }

  residency() {
    if (!this.residentModelId || !this.active) return null
    if (this.active === 'loaded' && !application.get('UtilityProcessManager').isProcessReady(llmInferenceProcess.id))
      return null
    return { id: this.residentModelId, state: this.active }
  }

  cancelLoad(id: string) {
    if (this.loading?.id === id) this.loading.controller.abort()
  }

  async load(modelId: LocalModelBundleId) {
    return this.enqueue(modelId, undefined, () => this.loadResident(modelId))
  }

  async replaceRuntime(modelId: LocalModelBundleId, signal: AbortSignal, commit: () => Promise<void>) {
    return this.replaceModelThen(modelId, signal, commit, async () => {
      try {
        await this.loadResident(modelId)
      } catch (error) {
        logger.warn('Runtime installed but model reload failed', error as Error)
      }
    })
  }

  private async loadResident(modelId: LocalModelBundleId) {
    const controller = new AbortController()
    this.loading = { id: modelId, controller }
    this.active = 'loading'
    try {
      const input = this.prepare(modelId, { messages: [], thinking: false })
      await this.request('load', input, { signal: controller.signal })
      controller.signal.throwIfAborted()
      this.active = 'loaded'
    } catch (error) {
      await this.terminate()
      if (!controller.signal.aborted) throw error
    } finally {
      this.loading = undefined
    }
  }

  private prepare(modelId: LocalModelBundleId, input: LlmGenerateInput): LlmGenerationRequest {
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
    const { idleUnloadMinutes, contextSize, maxInputTokens, maxOutputTokens, ...sampling } =
      getLocalChatSettings(modelId).settings
    this.applyIdleTimeout(idleUnloadMinutes)
    const request = {
      ...input,
      maxInputTokens: maxInputTokens || undefined,
      maxOutputTokens:
        maxOutputTokens > 0
          ? Math.min(input.maxOutputTokens ?? maxOutputTokens, maxOutputTokens)
          : input.maxOutputTokens,
      modelPath: path.join(modelDir, bundleFile(bundle, 'weights').relPath),
      runtime: { ...runtime, maxContextSize: contextSize, sampling: { ...runtime.sampling, ...sampling } }
    }
    const { engine, projector } = bundle.runtime
    switch (engine) {
      case 'ryzen-hybrid-bridge': {
        const release = bundle.release
        if (release.engine !== 'ryzen-hybrid-bridge') throw new Error('Invalid Ryzen release')
        return {
          ...request,
          engine,
          runtimePath: path.join(modelDir, bundleFile(bundle, 'runtime').relPath),
          runtimeHash: bundleFile(bundle, 'runtime').sha256,
          xclbin: release.xclbin,
          tempDir: application.getPath('app.temp')
        }
      }
      case 'mlx':
        return { ...request, engine, bindingPath: runtimeArtifactManager.entryPath('mlx-node') }
      case 'llama-server': {
        const decoder = videoDecoder(bundle.runtime)
        return {
          ...request,
          engine,
          executable: runtimeArtifactManager.entryPath(engine),
          ...(projector && { projector: path.join(modelDir, projector) }),
          ...(decoder && { ffmpegDir: path.dirname(runtimeArtifactManager.entryPath(decoder)) })
        }
      }
      case 'node-llama-cpp':
        return { ...request, engine }
    }
  }

  async generate(
    modelId: LocalModelBundleId,
    input: LlmGenerateInput,
    options: { signal?: AbortSignal; onEvent: (event: LlmGenerateEvent) => void }
  ): Promise<LlmGenerateResult> {
    return this.enqueue(modelId, options.signal, async () => {
      const request = this.prepare(modelId, input)
      const configuredContextSize = request.runtime.maxContextSize
      let loaded = this.active === 'loaded'
      this.active = 'running'
      try {
        const result = await this.request('generate', request, {
          ...options,
          onEvent: (event) => {
            if (event.type === 'context_info') {
              loaded = true
              this.effectiveContexts.set(modelId, {
                configured: configuredContextSize,
                effective: event.effectiveContextSize
              })
              return
            }
            options.onEvent(event)
          }
        })
        if (result.effectiveContextSize !== undefined) {
          this.effectiveContexts.set(modelId, {
            configured: configuredContextSize,
            effective: result.effectiveContextSize
          })
        }
        this.active = 'loaded'
        return result
      } catch (error) {
        this.active = loaded && request.engine !== 'ryzen-hybrid-bridge' ? 'loaded' : undefined
        throw error
      }
    })
  }
}
