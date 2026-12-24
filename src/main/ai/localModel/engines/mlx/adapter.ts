import type { EngineDefinition, GenerationRequest } from '../types'

const id = 'mlx'

declare module '../registry' {
  interface RequestByEngine {
    [id]: MlxGenerationRequest
  }
}

export interface MlxGenerationRequest extends GenerationRequest {
  engine: typeof id
  bindingPath: string
}

export default {
  id,
  artifacts: () => ['mlx-node'],
  prepare: ({ request, entryPath }): MlxGenerationRequest => ({
    ...request,
    engine: id,
    bindingPath: entryPath('mlx-node')
  })
} satisfies EngineDefinition<MlxGenerationRequest>
