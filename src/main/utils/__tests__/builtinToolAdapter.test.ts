import { describe, expect, it } from 'vitest'

import { projectBuiltinToolCall, projectPiCanonicalToolCall } from '../builtinToolAdapter'

const HOST_SHELL_TOOLS = [
  'terminal_open',
  'terminal_send',
  'terminal_list',
  'terminal_signal',
  'terminal_read',
  'terminal_close',
  'shell_task_list',
  'shell_task_read',
  'shell_task_stop'
]

describe('builtinToolAdapter', () => {
  it.each(HOST_SHELL_TOOLS)('projects app shell tool %s as a shell-category generic', (name) => {
    const expected = {
      kind: 'generic',
      name,
      title: name,
      category: 'shell',
      args: { execution_id: 'exec-1' },
      output: 'done'
    }
    expect(projectBuiltinToolCall(name, { execution_id: 'exec-1' }, 'done')).toMatchObject(expected)
    expect(projectPiCanonicalToolCall(name, { execution_id: 'exec-1' }, 'done')).toMatchObject(expected)
  })

  it('leaves Pi runtime shell tools and unknown tools to the runtime fallback', () => {
    expect(projectBuiltinToolCall('bash', {})).toBeUndefined()
    expect(projectBuiltinToolCall('powershell', {})).toBeUndefined()
    expect(projectBuiltinToolCall('custom_tool', {})).toBeUndefined()
    expect(projectPiCanonicalToolCall('custom_tool', {})).toMatchObject({ kind: 'generic', category: 'other' })
  })
})
