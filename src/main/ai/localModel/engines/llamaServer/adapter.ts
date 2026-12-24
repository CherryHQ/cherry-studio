import path from 'node:path'

import type { EngineDefinition, GenerationRequest } from '../types'

const id = 'llama-server'

declare module '../registry' {
  interface RequestByEngine {
    [id]: LlamaServerGenerationRequest
  }
}

export interface LlamaServerGenerationRequest extends GenerationRequest {
  engine: typeof id
  executable: string
  projector?: string
  ffmpegDir?: string
}

export default {
  id,
  target: () => ({ backend: 'auto' }),
  artifacts: (projector, video) => (projector && video ? ['llama-server', 'ffmpeg'] : ['llama-server']),
  prepare: ({ bundle, modelDir, request, entryPath }): LlamaServerGenerationRequest => {
    const { projector } = bundle.runtime
    return {
      ...request,
      engine: id,
      executable: entryPath('llama-server'),
      ...(projector && { projector: path.join(modelDir, projector), ffmpegDir: path.dirname(entryPath('ffmpeg')) })
    }
  }
} satisfies EngineDefinition<LlamaServerGenerationRequest>
