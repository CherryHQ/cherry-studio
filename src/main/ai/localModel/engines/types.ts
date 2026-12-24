import type { LocalModelRelease } from '@cherrystudio/provider-registry'
import type { LocalLlmModel } from '@shared/data/presets/localLlm'

import type { GenerationRequest, LlmGenerationRequest } from '../capabilities/llm/protocol'
import type { ChatBundle } from '../installation/modelBundles'

export type ChatArtifact = 'node-llama-cpp' | 'llama-server' | 'ffmpeg' | 'mlx-node'
export type EngineContext = {
  bundle: ChatBundle
  modelDir: string
  request: GenerationRequest
  entryPath: (id: ChatArtifact) => string
  archive: () => { runtimePath: string; runtimeHash: string; tempDir: string }
}

export interface EngineDefinition {
  releaseOptions?: (release: LocalModelRelease) => unknown
  abortDisposesSession?: boolean
  artifacts: (projector?: string, video?: boolean) => readonly ChatArtifact[]
  capabilities?: (release: LocalModelRelease) => Partial<LocalLlmModel>
  profile?: (backend: () => Promise<string | false>) => Promise<string>
  prepare: (context: EngineContext) => LlmGenerationRequest
}
