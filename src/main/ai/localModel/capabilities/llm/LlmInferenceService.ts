import path from 'node:path'

import { application } from '@application'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { t } from '@main/i18n'
import { DEFAULT_IDLE_UNLOAD_MINUTES } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { detectLlamaAcceleration } from '../../acquisition/llamaAcceleration'
import { artifactPlatformFiles, platformFilesInstalled } from '../../acquisition/tarballArtifact'
import { bundleFile, getModelBundle, getSharedArtifact } from '../../catalog/catalog'
import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { getLocalChatSettings } from './chatSettings'
import type {
  LlmGenerateEvent,
  LlmGenerateInput,
  LlmGenerateResult,
  LlmInferenceContract,
  LlmInitData
} from './protocol'

export const llmInferenceProcess = defineUtilityProcess<LlmInferenceContract, LlmInitData>({
  id: 'inference.llm',
  entry: 'inference-llm',
  cancellation: 'cooperative',
  // Agent turns pause for tool execution; reloading the weights after each pause costs seconds.
  idleTimeoutMs: DEFAULT_IDLE_UNLOAD_MINUTES * 60_000,
  createInitData: async () => {
    const artifact = getSharedArtifact('node-llama-cpp')
    const acceleration = await detectLlamaAcceleration()
    const archives = acceleration ? artifactPlatformFiles(artifact)?.accelerators?.[acceleration] : undefined
    const gpu =
      archives?.length && archives.every((item) => platformFilesInstalled(artifact, item)) ? acceleration : undefined
    return {
      appPath: application.getPath('app.root'),
      binsDir: path.dirname(path.dirname(localModelStorageService.artifactPath('node-llama-cpp'))),
      backend: process.platform === 'darwin' ? 'metal' : (gpu ?? false)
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

  protected override onWorkerStopped(): void {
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

  async generate(
    modelId: LocalModelBundleId,
    input: LlmGenerateInput,
    options: { signal?: AbortSignal; onEvent: (event: LlmGenerateEvent) => void }
  ): Promise<LlmGenerateResult> {
    let configuredContextSize = 0
    const result = await this.run(
      modelId,
      'generate',
      () => {
        const bundle = getModelBundle(modelId)
        const runtime = bundle.runtime?.chat
        if (bundle.capability !== 'llm' || !runtime) throw new Error(`${modelId} is not a local chat model`)
        const media = input.messages.flatMap((message) =>
          message.role === 'user' ? (message.parts ?? []).filter((part) => part.type === 'file') : []
        )
        const installedDir = localModelStorageService.chatRuntimeDir(
          bundle,
          media.some((part) => part.mediaType.startsWith('video/'))
        )
        const modelDir = installedDir ?? (!media.length && localModelStorageService.legacyChatDir(bundle))
        if (!modelDir) throw new Error(t('local_model.errors.chat_not_downloaded'))
        const { idleUnloadMinutes, contextSize, maxInputTokens, maxOutputTokens, ...sampling } =
          getLocalChatSettings(modelId).settings
        configuredContextSize = contextSize
        this.applyIdleTimeout(idleUnloadMinutes)
        const usesLlamaServer = Boolean(installedDir && bundle.requires.includes('llama-server'))
        const projector = usesLlamaServer ? bundle.files.find((file) => file.key === 'projector') : undefined
        const hasFfmpeg = usesLlamaServer && bundle.requires.includes('ffmpeg')
        return {
          ...input,
          ...(usesLlamaServer && {
            multimodal: {
              executable: localModelStorageService.artifactPath('llama-server'),
              ...(projector && { projector: path.join(modelDir, projector.relPath) }),
              ...(hasFfmpeg && { ffmpegDir: path.dirname(localModelStorageService.artifactPath('ffmpeg')) })
            }
          }),
          maxInputTokens: maxInputTokens || undefined,
          maxOutputTokens:
            maxOutputTokens > 0
              ? Math.min(input.maxOutputTokens ?? maxOutputTokens, maxOutputTokens)
              : input.maxOutputTokens,
          modelPath: path.join(modelDir, bundleFile(bundle, 'weights').relPath),
          runtime: { ...runtime, maxContextSize: contextSize, sampling: { ...runtime.sampling, ...sampling } }
        }
      },
      {
        ...options,
        onEvent: (event) => {
          if (event.type === 'context_info') {
            this.effectiveContexts.set(modelId, {
              configured: configuredContextSize,
              effective: event.effectiveContextSize
            })
            return
          }
          options.onEvent(event)
        }
      }
    )
    if (result.effectiveContextSize !== undefined) {
      this.effectiveContexts.set(modelId, { configured: configuredContextSize, effective: result.effectiveContextSize })
    }
    return result
  }
}
