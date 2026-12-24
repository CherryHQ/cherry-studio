import type { LanguageModelV3CallOptions, LanguageModelV3FunctionTool } from '@ai-sdk/provider'

import type { LocalModelRelease } from '@cherrystudio/provider-registry'
import type { LocalLlmModel } from '@shared/data/presets/localLlm'

import type { ChatBundle } from '../installation/modelBundles'
import type { runtimeArtifactManager } from '../installation/RuntimeArtifactManager'
import type { ChatModelRuntime } from '../runtime/modelRuntime'

export type LocalCallOptions = Omit<LanguageModelV3CallOptions, 'abortSignal' | 'headers' | 'tools'> & {
  tools?: LanguageModelV3FunctionTool[]
}

export interface GenerationRequest extends LocalCallOptions {
  stream: boolean
  releaseId: string
  modelPath: string
  runtime: ChatModelRuntime
  maxInputTokens?: number
}

export type ChatArtifact = 'node-llama-cpp' | 'llama-server' | 'ffmpeg' | 'mlx-node'
export type EngineContext = {
  bundle: ChatBundle
  profile: string | null
  modelDir: string
  request: GenerationRequest
  entryPath: (id: ChatArtifact) => string
  archive: () => { runtimePath: string; runtimeHash: string; tempDir: string }
}

export interface EngineDefinition<T extends GenerationRequest & { engine: LocalModelRelease['engine'] }> {
  id: T['engine']
  previousRelease?: (release: LocalModelRelease, original: object) => unknown
  releaseOptions?: (release: LocalModelRelease) => unknown
  abortDisposesSession?: boolean
  artifacts: (projector?: string, video?: boolean) => readonly ChatArtifact[]
  capabilities?: (release: LocalModelRelease) => Partial<LocalLlmModel>
  profile?: (artifacts: Pick<typeof runtimeArtifactManager, 'hasAccelerator'>) => Promise<string>
  prepare: (context: EngineContext) => T
}
