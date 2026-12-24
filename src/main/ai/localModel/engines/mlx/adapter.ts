import type { EngineDefinition } from '../types'

export default {
  artifacts: () => ['mlx-node'],
  prepare: ({ request, entryPath }) => ({ ...request, engine: 'mlx', bindingPath: entryPath('mlx-node') })
} satisfies EngineDefinition
