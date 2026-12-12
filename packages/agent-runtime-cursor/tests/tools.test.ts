import { describe, expect, it } from 'vitest'

import { projectCursorToolCall } from '../src/tools'

describe('@cherrystudio/agent-runtime-cursor/tools', () => {
  it('projects @cursor/sdk typed ToolCall variants cleanly', () => {
    expect(
      projectCursorToolCall({
        type: 'write',
        args: { path: '/repo/a.ts', fileText: 'export const a = 1\n' }
      })
    ).toMatchObject({
      kind: 'write',
      filePath: '/repo/a.ts',
      content: 'export const a = 1\n'
    })

    expect(
      projectCursorToolCall({
        type: 'shell',
        args: { command: 'pnpm test', workingDirectory: '/repo' },
        result: {
          status: 'success',
          value: { exitCode: 0, signal: '', stdout: 'ok', stderr: '', executionTime: 12 }
        }
      })
    ).toMatchObject({
      kind: 'shell',
      command: 'pnpm test',
      cwd: '/repo',
      status: 'completed'
    })

    expect(
      projectCursorToolCall({
        type: 'updateTodos',
        args: { todos: [{ content: 'Verify build', status: 'inProgress' }] }
      })
    ).toMatchObject({
      kind: 'todo_write',
      todos: [{ content: 'Verify build', status: 'in_progress' }]
    })

    expect(
      projectCursorToolCall({
        type: 'task',
        args: { description: 'Audit runtime', prompt: 'Inspect files' },
        result: {
          status: 'success',
          value: { agentId: 'sub-1', isBackground: false, backgroundReason: 'unspecified' }
        }
      })
    ).toMatchObject({
      kind: 'subagent',
      description: 'Audit runtime',
      sessionId: 'sub-1',
      status: 'completed'
    })
  })
})
