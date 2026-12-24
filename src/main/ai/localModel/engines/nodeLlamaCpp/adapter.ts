import path from 'node:path'

import type { EngineDefinition, GenerationRequest } from '../types'

export interface LlamaGenerationRequest extends GenerationRequest {
  engine: 'node-llama-cpp'
  backend: false | 'metal' | 'cuda' | 'vulkan'
  binsDir: string
}

export default {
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
      engine: 'node-llama-cpp',
      backend: profile === 'cpu' ? false : profile,
      binsDir: path.dirname(path.dirname(entryPath('node-llama-cpp')))
    }
  }
} satisfies EngineDefinition<LlamaGenerationRequest>
