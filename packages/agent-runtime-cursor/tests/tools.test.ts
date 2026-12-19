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

  it('normalizes Cursor edit diffString into edit or multi_edit canonical calls', () => {
    const singleDiff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = true',
      '-const retries = 1',
      '+const retries = 3',
      ' export { keep, retries }'
    ].join('\n')

    expect(
      projectCursorToolCall({
        type: 'edit',
        args: { path: '/repo/src/a.ts' },
        result: { status: 'success', value: { diffString: singleDiff } } as never
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/src/a.ts',
      oldString: 'const keep = true\nconst retries = 1\nexport { keep, retries }',
      newString: 'const keep = true\nconst retries = 3\nexport { keep, retries }',
      oldStartLine: 1,
      newStartLine: 1,
      status: 'completed'
    })

    const multiDiff = [
      '@@ -1,2 +1,2 @@',
      '-const a = 1',
      '+const a = 2',
      ' export { a }',
      '@@ -10,2 +10,2 @@',
      '-const b = 1',
      '+const b = 2',
      ' export { b }'
    ].join('\n')

    expect(
      projectCursorToolCall({
        type: 'edit',
        args: { path: '/repo/src/a.ts' },
        result: { status: 'success', value: { diffString: multiDiff } } as never
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/src/a.ts',
      edits: [
        {
          oldString: 'const a = 1\nexport { a }',
          newString: 'const a = 2\nexport { a }',
          oldStartLine: 1,
          newStartLine: 1
        },
        {
          oldString: 'const b = 1\nexport { b }',
          newString: 'const b = 2\nexport { b }',
          oldStartLine: 10,
          newStartLine: 10
        }
      ]
    })

    expect(
      projectCursorToolCall({
        type: 'edit',
        args: { path: '/repo/src/a.ts' }
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/src/a.ts'
    })
  })

  it('preserves deleted -- and added ++ lines inside Cursor diffString hunks', () => {
    const diffWithMarkers = [
      '--- a/src/query.sql',
      '+++ b/src/query.sql',
      '@@ -1,4 +1,4 @@',
      ' SELECT 1',
      '--- old comment',
      '+++ count',
      ' FROM items',
      '@@ -10,1 +10,1 @@',
      '--- tail',
      '+++ next',
      '--- a/src/query.sql',
      '+++ b/src/query.sql',
      '@@ -20,1 +20,1 @@',
      '-x',
      '+y'
    ].join('\n')

    expect(
      projectCursorToolCall({
        type: 'edit',
        args: { path: '/repo/src/query.sql' },
        result: { status: 'success', value: { diffString: diffWithMarkers } } as never
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/src/query.sql',
      edits: [
        {
          oldString: 'SELECT 1\n-- old comment\nFROM items',
          newString: 'SELECT 1\n++ count\nFROM items',
          oldStartLine: 1,
          newStartLine: 1
        },
        {
          oldString: '-- tail',
          newString: '++ next',
          oldStartLine: 10,
          newStartLine: 10
        },
        {
          oldString: 'x',
          newString: 'y',
          oldStartLine: 20,
          newStartLine: 20
        }
      ]
    })
  })
})
