import type { GenerationRequest } from '../../capabilities/llm/protocol'
import type { EngineDefinition } from '../types'

export interface MlxGenerationRequest extends GenerationRequest {
  engine: 'mlx'
  bindingPath: string
}

export default {
  artifacts: () => ['mlx-node'],
  prepare: ({ request, entryPath }): MlxGenerationRequest => ({
    ...request,
    engine: 'mlx',
    bindingPath: entryPath('mlx-node')
  })
} satisfies EngineDefinition<MlxGenerationRequest>
