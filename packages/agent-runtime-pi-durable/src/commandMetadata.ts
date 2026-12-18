import { goalCommandDescriptor } from '@cherrystudio/agent-behavior'
import type { RuntimeCommand } from '@cherrystudio/agent-runtime'

export const piBuiltinCommands = [
  {
    name: 'clear',
    description: 'Start a new conversation with empty context',
    argumentHint: '',
    builtin: true,
    requiresIdle: true
  },
  {
    name: 'compact',
    description: 'Compact conversation with optional focus instructions',
    argumentHint: '',
    builtin: true
  },
  goalCommandDescriptor
] as const satisfies readonly RuntimeCommand[]
