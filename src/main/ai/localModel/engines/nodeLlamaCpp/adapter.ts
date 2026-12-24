import path from 'node:path'

import type { EngineDefinition, GenerationRequest } from '../types'

const id = 'node-llama-cpp'

declare module '../registry' {
  interface RequestByEngine {
    [id]: LlamaGenerationRequest
  }
}

export interface LlamaGenerationRequest extends GenerationRequest {
  engine: typeof id
  backend: false | 'metal' | 'cuda' | 'vulkan'
  binsDir: string
}

export default {
  id,
  artifacts: () => ['node-llama-cpp'],
  profile: async (artifacts) => {
    if (process.platform === 'darwin') return 'metal'
    const { detectLlamaAcceleration } = await import('../../acquisition/llamaAcceleration')
    const acceleration = await detectLlamaAcceleration()
    return acceleration && artifacts.hasAccelerator('node-llama-cpp', acceleration) ? acceleration : 'cpu'
  },
  prepare: ({ request, profile, entryPath }): LlamaGenerationRequest => {
    if (profile !== 'cpu' && profile !== 'metal' && profile !== 'cuda' && profile !== 'vulkan')
      throw new Error('Missing llama.cpp backend')
    return {
      ...request,
      engine: id,
      backend: profile === 'cpu' ? false : profile,
      binsDir: path.dirname(path.dirname(entryPath('node-llama-cpp')))
    }
  }
} satisfies EngineDefinition<LlamaGenerationRequest>
