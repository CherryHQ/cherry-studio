import path from 'node:path'

import type { LlmLoadPlan } from '../../capabilities/llm/protocol'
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
  imageMinTokens?: number
  loadPlan?: LlmLoadPlan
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
      // Small screenshots lose letters and digits at Qwen's original patch count.
      ...(projector && /^qwen3-[56]-/.test(bundle.release.modelId) && { imageMinTokens: 512 }),
      ...(projector && { projector: path.join(modelDir, projector), ffmpegDir: path.dirname(entryPath('ffmpeg')) })
    }
  }
} satisfies EngineDefinition<LlamaServerGenerationRequest>
