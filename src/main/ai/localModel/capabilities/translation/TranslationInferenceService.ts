import { application } from '@application'
import { Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { isUtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { LOCAL_TRANSLATION_MODELS, type TranslationDirection, translationLanguage } from '@shared/ai/localTranslation'
import { VoiceModelSupport } from '@shared/ai/localVoice'
import { checkTranslationModel, type TranslationSuitability } from '@shared/ai/modelSuitability'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { getRuntimeRelease, getSharedArtifact, isArtifactSupported } from '../../acquisition/runtimeArtifacts'
import { llamaServerCudaPaths } from '../../acquisition/runtimeStorage'
import { messageText } from '../../engines/sdk'
import type { LocalCallOptions } from '../../engines/types'
import { localModelStorageService } from '../../installation/LocalModelStorageService'
import { bundleFile, getBuiltinBundle } from '../../installation/modelBundles'
import { runtimeReady } from '../../installation/modelResources'
import { runtimeArtifactManager } from '../../installation/RuntimeArtifactManager'
import { InferenceServiceBase } from '../../runtime/InferenceServiceBase'
import { probeChatHost } from '../llm/hardware'
import { planChatMemory } from '../llm/memoryFit'
import {
  LLM_CONTEXT_OVERFLOW,
  type LlmGenerationRequest,
  type LlmInferenceContract,
  type LlmInitData,
  type LlmLoadPlan
} from '../llm/protocol'
import { translationPrompt } from './prompts'

/** Room for one stretch of speech and its translation. More context only costs memory. */
const CONTEXT_TOKENS = 2048
/** Ends a translation that repeats itself. */
const MAX_OUTPUT_TOKENS = 512

export type TranslationErrorReason =
  | 'unsupported'
  | 'not_installed'
  /** Another session is open. */
  | 'busy'
  | 'insufficient_memory'
  | 'unknown_memory'
  | 'session_closed'
  | 'text_too_long'

export class TranslationError extends Error {
  constructor(readonly reason: TranslationErrorReason) {
    super(`Local translation failed: ${reason}`)
    this.name = 'TranslationError'
  }
}

export interface TranslationRequest extends TranslationDirection {
  readonly text: string
  /** Stops this translation only. */
  readonly signal?: AbortSignal
}

/** Keeps the model in memory until it is closed, however long nobody speaks. */
export interface TranslationSession {
  /** Translations run one after another in the order they were asked for. */
  translate(request: TranslationRequest): Promise<string>
  /** Stops running translations. Resolves when the memory is free. */
  close(): Promise<void>
}

export const translationInferenceProcess = defineUtilityProcess<LlmInferenceContract, LlmInitData>({
  id: 'inference.translation',
  entry: 'inference-translation',
  cancellation: 'cooperative',
  // The session decides when the model leaves memory.
  idleTimeoutMs: undefined,
  createInitData: () => ({ appPath: application.getPath('app.root') })
})

function runtimeSupport(): VoiceModelSupport {
  const artifact = getSharedArtifact('llama-server')
  if (isArtifactSupported(artifact)) return VoiceModelSupport.Supported
  if (getRuntimeRelease(artifact)) return VoiceModelSupport.UnsupportedVersion
  return Object.keys(artifact.platforms).some((key) => key.startsWith(`${process.platform}-`))
    ? VoiceModelSupport.UnsupportedArchitecture
    : VoiceModelSupport.UnsupportedPlatform
}

function translationModel(modelId: LocalModelBundleId) {
  return LOCAL_TRANSLATION_MODELS.find((model) => model.id === modelId)
}

/** Falls back to the CPU when the chat model has filled the graphics card. */
async function planLoad(weightBytes: number, signal: AbortSignal): Promise<LlmLoadPlan> {
  const host = await probeChatHost()
  signal.throwIfAborted()
  const cuda = host.backend === 'cuda' ? llamaServerCudaPaths() : undefined
  let known = false
  for (const backend of new Set([host.backend, 'cpu' as const])) {
    if (backend === 'cuda' && !cuda) continue
    const gpuMemory = backend === host.backend ? host.gpuMemory : undefined
    const plan = planChatMemory(undefined, { ...host, backend, gpuMemory, engineVersion: '' }, weightBytes, {
      contextSize: CONTEXT_TOKENS
    })
    if (plan.budgetBytes === undefined) continue
    known = true
    if (plan.fit !== 'not_recommended') return { backend, slots: plan.slots, ...(backend === 'cuda' && { cuda }) }
  }
  throw new TranslationError(known ? 'insufficient_memory' : 'unknown_memory')
}

/** Holds one translation model in a process of its own, beside the chat model. */
@Injectable('TranslationInferenceService')
@ServicePhase(Phase.WhenReady)
export class TranslationInferenceService extends InferenceServiceBase<LlmInferenceContract> {
  private session?: Pick<TranslationSession, 'close'> & { readonly modelId: LocalModelBundleId }

  constructor() {
    super(translationInferenceProcess, 'translation')
  }

  protected override async onStop(): Promise<void> {
    const closed = this.session?.close()
    await super.onStop()
    await closed
  }

  /** An open session uses its model through silence. */
  override isInUse(modelId: LocalModelBundleId): boolean {
    return this.session?.modelId === modelId || super.isInUse(modelId)
  }

  hasOpenSession(): boolean {
    return this.session !== undefined
  }

  /** Says whether a model can translate in this direction on this computer, but not whether it is installed. */
  checkModel(modelId: LocalModelBundleId, direction: TranslationDirection): TranslationSuitability {
    return checkTranslationModel({ support: runtimeSupport(), model: translationModel(modelId) ?? null }, direction)
  }

  /** Resolves when the model is loaded. Aborting `signal` closes the session, at any time. */
  async openSession(modelId: LocalModelBundleId, signal?: AbortSignal): Promise<TranslationSession> {
    signal?.throwIfAborted()
    const model = translationModel(modelId)
    if (!model || runtimeSupport() !== VoiceModelSupport.Supported) throw new TranslationError('unsupported')
    if (this.session) throw new TranslationError('busy')
    const controller = new AbortController()
    let closed: Promise<void> | undefined
    const close = () =>
      (closed ??= (() => {
        signal?.removeEventListener('abort', close)
        controller.abort(new TranslationError('session_closed'))
        this.session = undefined
        // The queue keeps the order: a session opened from now on loads after this one is gone.
        return this.unload(modelId)
      })())
    const translate = async ({ text, from, to, signal: own }: TranslationRequest) => {
      controller.signal.throwIfAborted()
      const [source, target] = [translationLanguage(model, from), translationLanguage(model, to)]
      if (!source || !target || source === target) throw new TranslationError('unsupported')
      if (!text.trim()) return ''
      const content = [{ type: 'text' as const, text: translationPrompt(model, { text, from: source, to: target }) }]
      const result = await this.call(
        modelId,
        'generate',
        { prompt: [{ role: 'user', content }] },
        own ? AbortSignal.any([controller.signal, own]) : controller.signal
      )
      if (result.finishReason.unified === 'length') throw new TranslationError('text_too_long')
      return messageText({ role: 'assistant', content: result.content.filter((part) => part.type === 'text') }).trim()
    }
    this.session = { modelId, close }
    signal?.addEventListener('abort', close, { once: true })
    try {
      await this.call(modelId, 'load', { prompt: [] }, controller.signal)
    } catch (error) {
      await close()
      signal?.throwIfAborted()
      throw error
    }
    return { translate, close }
  }

  private async call<M extends keyof LlmInferenceContract['methods']>(
    modelId: LocalModelBundleId,
    method: M,
    input: LocalCallOptions,
    signal: AbortSignal
  ): Promise<LlmInferenceContract['methods'][M]['output']> {
    // An error loses its class on the way through the worker.
    let refusal: unknown
    try {
      return await this.run(modelId, method, () => this.prepare(modelId, input), {
        signal,
        onHostCall: async (operation, _, callSignal) => {
          if (operation !== 'prepareLoad') throw new Error('Unsupported local inference operation')
          const { sizeBytes = 0 } = bundleFile(getBuiltinBundle(modelId), 'weights')
          return planLoad(sizeBytes, callSignal).catch((error) => {
            refusal = error
            throw error
          })
        }
      })
    } catch (error) {
      signal.throwIfAborted()
      if (refusal instanceof TranslationError) throw refusal
      // The model is being deleted.
      if (isUtilityProcessError(error, 'PROCESS_BLOCKED')) throw new TranslationError('not_installed')
      if (error instanceof Error && 'code' in error && error.code === LLM_CONTEXT_OVERFLOW)
        throw new TranslationError('text_too_long')
      throw error
    }
  }

  private prepare(modelId: LocalModelBundleId, input: LocalCallOptions): LlmGenerationRequest {
    const bundle = getBuiltinBundle(modelId)
    const modelDir = localModelStorageService.resolveInstalledDir(bundle)
    if (!modelDir || !runtimeReady(bundle)) throw new TranslationError('not_installed')
    return {
      ...input,
      engine: 'llama-server',
      executable: runtimeArtifactManager.entryPath('llama-server'),
      modelPath: localModelStorageService.bundleFilePath(bundle, bundleFile(bundle, 'weights'), modelDir),
      releaseId: bundle.id,
      stream: false,
      // Turns off thinking.
      utilityTask: true,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      runtime: {
        maxContextSize: CONTEXT_TOKENS,
        // The same text always gives the same translation.
        sampling: { temperature: 0, topP: 1, topK: 0, presencePenalty: 0 }
      }
    }
  }
}
