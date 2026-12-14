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

  it('parses Cursor edit unified diffString into structured hunks and single-hunk oldString/newString', () => {
    const singleEdit = projectCursorToolCall({
      type: 'edit',
      args: { path: '/repo/a.ts' },
      result: {
        status: 'success',
        value: {
          diffString: '--- a/repo/a.ts\n+++ b/repo/a.ts\n@@ -1,2 +1,2 @@\n const a = 1\n-const b = 2\n+const b = 3'
        }
      }
    })
    expect(singleEdit).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'const a = 1\nconst b = 2',
      newString: 'const a = 1\nconst b = 3',
      hunks: [{ oldString: 'const a = 1\nconst b = 2', newString: 'const a = 1\nconst b = 3' }]
    })

    const multiHunkEdit = projectCursorToolCall({
      type: 'edit',
      args: { path: '/repo/b.ts' },
      result: {
        status: 'success',
        value: {
          diffString: '@@ -1 +1 @@\n-old1\n+new1\n@@ -8 +8 @@\n-old2\n+new2'
        }
      }
    })
    expect(multiHunkEdit).toMatchObject({
      kind: 'edit',
      filePath: '/repo/b.ts',
      hunks: [
        { oldString: 'old1', newString: 'new1' },
        { oldString: 'old2', newString: 'new2' }
      ]
    })
  })

  it('skips malformed nullish todo entries instead of throwing', () => {
    const dirtyTodos = [null, { content: 'Keep me', status: 'inProgress' }, { status: 'pending' }]
    expect(
      projectCursorToolCall({
        type: 'updateTodos',
        args: { todos: dirtyTodos as never }
      })
    ).toMatchObject({
      kind: 'todo_write',
      todos: [{ content: 'Keep me', status: 'in_progress' }]
    })
  })
})
