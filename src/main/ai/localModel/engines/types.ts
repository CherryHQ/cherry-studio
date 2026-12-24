import type { LocalModelRelease } from '@cherrystudio/provider-registry'
import type { LocalLlmModel } from '@shared/data/presets/localLlm'

import type { GenerationRequest } from '../capabilities/llm/protocol'
import type { ChatBundle } from '../installation/modelBundles'
import type { runtimeArtifactManager } from '../installation/RuntimeArtifactManager'

export type ChatArtifact = 'node-llama-cpp' | 'llama-server' | 'ffmpeg' | 'mlx-node'
export type EngineContext = {
  bundle: ChatBundle
  profile: string | null
  modelDir: string
  request: GenerationRequest
  entryPath: (id: ChatArtifact) => string
  archive: () => { runtimePath: string; runtimeHash: string; tempDir: string }
}

export interface EngineDefinition<T extends GenerationRequest> {
  releaseOptions?: (release: LocalModelRelease) => unknown
  abortDisposesSession?: boolean
  artifacts: (projector?: string, video?: boolean) => readonly ChatArtifact[]
  capabilities?: (release: LocalModelRelease) => Partial<LocalLlmModel>
  profile?: (artifacts: Pick<typeof runtimeArtifactManager, 'hasAccelerator'>) => Promise<string>
  prepare: (context: EngineContext) => T
}
