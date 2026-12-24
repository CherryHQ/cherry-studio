import type { EngineDefinition } from '../types'

export default {
  artifacts: () => ['node-llama-cpp'],
  profile: async (backend) => (await backend()) || 'cpu',
  prepare: ({ request }) => ({ ...request, engine: 'node-llama-cpp' })
} satisfies EngineDefinition
