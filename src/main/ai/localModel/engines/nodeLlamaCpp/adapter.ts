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
  profile: async (artifacts, preview) => {
    if (process.platform === 'darwin') return 'metal'
    const acceleration = preview
      ? preview.accelerator
      : await (await import('../../acquisition/llamaAcceleration')).detectLlamaAcceleration(id)
    if (!acceleration) return 'cpu'
    if (preview && !artifacts.isReady(id)) return acceleration
    return artifacts.hasAccelerator(id, acceleration) ? acceleration : 'cpu'
  },
  target: (_release, profile) => {
    if (profile !== 'cpu' && profile !== 'metal' && profile !== 'cuda' && profile !== 'vulkan')
      throw new Error('Missing llama.cpp backend')
    return { backend: profile }
  },
  prepare: ({ request, target, entryPath }): LlamaGenerationRequest => {
    if (target.backend === 'auto') throw new Error('Missing llama.cpp backend')
    return {
      ...request,
      engine: id,
      backend: target.backend === 'cpu' ? false : target.backend,
      binsDir: path.dirname(path.dirname(entryPath('node-llama-cpp')))
    }
  }
} satisfies EngineDefinition<LlamaGenerationRequest>
