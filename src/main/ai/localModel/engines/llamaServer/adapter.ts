import path from 'node:path'

import type { GenerationRequest } from '../../capabilities/llm/protocol'
import type { EngineDefinition } from '../types'

export interface LlamaServerGenerationRequest extends GenerationRequest {
  engine: 'llama-server'
  executable: string
  projector?: string
  ffmpegDir?: string
}

export default {
  artifacts: (projector, video) => (projector && video ? ['llama-server', 'ffmpeg'] : ['llama-server']),
  prepare: ({ bundle, modelDir, request, entryPath }): LlamaServerGenerationRequest => {
    const { projector } = bundle.runtime
    return {
      ...request,
      engine: 'llama-server',
      executable: entryPath('llama-server'),
      ...(projector && { projector: path.join(modelDir, projector), ffmpegDir: path.dirname(entryPath('ffmpeg')) })
    }
  }
} satisfies EngineDefinition<LlamaServerGenerationRequest>
