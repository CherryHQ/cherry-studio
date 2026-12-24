import type { RuntimeCommand } from '@cherrystudio/agent-runtime'

import { goalCommandDescriptor } from './behavior/core/goal/goalCommand'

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
