import { describe, expect, it } from 'vitest'

import { extractCanonicalWrittenPaths } from '@cherrystudio/agent-runtime/tools'

import { projectCodexToolCall } from '../src/tools'

describe('@cherrystudio/agent-runtime-codex/tools', () => {
  it('projects commandExecution actions and shell commands into Tier 1 tools', () => {
    expect(
      projectCodexToolCall('cmd-1', 'commandExecution', {
        command: '/bin/zsh -lc "cat src/index.ts"',
        commandActions: [{ type: 'read', path: 'src/index.ts' }],
        aggregatedOutput: 'export {}',
        status: 'completed'
      })
    ).toMatchObject({ kind: 'read', filePath: 'src/index.ts', status: 'completed' })

    expect(
      projectCodexToolCall('cmd-2', 'commandExecution', {
        command: '/bin/zsh -lc "pnpm test"',
        cwd: '/repo',
        exitCode: 0,
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'shell',
      command: 'pnpm test',
      cwd: '/repo',
      terminal: { id: 'cmd-2', exitCode: 0 }
    })
  })

  it('projects fileChange single edits, adds, and multi-file changes cleanly', () => {
    expect(
      projectCodexToolCall('fc-1', 'fileChange', {
        changes: [{ path: 'a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' }],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: 'a.ts',
      oldString: 'old',
      newString: 'new'
    })

    expect(
      projectCodexToolCall('fc-2', 'fileChange', {
        changes: [
          { path: 'a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' },
          { path: 'c.ts', kind: 'add', diff: 'hello' }
        ],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'generic',
      writtenPaths: ['a.ts', 'c.ts']
    })

    expect(
      projectCodexToolCall('fc-3', 'fileChange', {
        changes: [
          {
            path: 'src/legacy.ts',
            kind: 'delete',
            diff: '--- a/src/legacy.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-line 1\n-line 2'
          }
        ],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'generic',
      category: 'file',
      blocks: [{ type: 'diff', path: 'src/legacy.ts', oldText: 'line 1\nline 2', newText: '' }]
    })
  })

  it('projects mcpToolCall, dynamicToolCall, webSearch, imageView, and collabAgentToolCall', () => {
    expect(
      projectCodexToolCall('mcp-1', 'mcpToolCall', {
        server: 'context7',
        tool: 'query-docs',
        arguments: { topic: 'vitest' },
        status: 'completed',
        result: { snippets: ['ok'] }
      })
    ).toMatchObject({
      kind: 'generic',
      name: 'context7:query-docs',
      title: 'context7 · query-docs',
      status: 'completed'
    })

    expect(
      projectCodexToolCall('ws-1', 'webSearch', {
        query: 'cherry studio acp',
        results: [{ url: 'https://example.test' }]
      })
    ).toMatchObject({ kind: 'web_search', query: 'cherry studio acp' })

    expect(
      projectCodexToolCall('ws-fetch', 'webSearch', {
        query: 'API docs',
        action: { type: 'openPage', url: 'https://docs.example.test/api' }
      })
    ).toMatchObject({
      kind: 'web_fetch',
      url: 'https://docs.example.test/api',
      prompt: 'API docs'
    })

    expect(projectCodexToolCall('img-1', 'imageView', { path: 'docs/diagram.png' })).toMatchObject({
      kind: 'read',
      filePath: 'docs/diagram.png'
    })

    expect(
      projectCodexToolCall('collab-1', 'collabAgentToolCall', {
        tool: 'spawnAgent',
        status: 'completed',
        receiverThreadIds: ['child-thread-1'],
        prompt: 'Inspect layout'
      })
    ).toMatchObject({
      kind: 'subagent',
      prompt: 'Inspect layout',
      sessionId: 'child-thread-1'
    })

    expect(
      projectCodexToolCall('collab-2', 'collabAgentToolCall', {
        tool: 'sendInput',
        status: 'completed',
        receiverThreadIds: ['child-thread-1'],
        prompt: 'Follow up on test failures'
      })
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'message',
      targetIds: ['child-thread-1'],
      message: 'Follow up on test failures'
    })

    expect(
      projectCodexToolCall('collab-3', 'collabAgentToolCall', {
        tool: 'wait',
        status: 'completed',
        receiverThreadIds: ['child-1', 'child-2'],
        agentsStates: {
          'child-1': { status: 'completed', message: 'Done' },
          'child-2': { status: 'running' }
        }
      })
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'wait',
      targetIds: ['child-1', 'child-2'],
      output: {
        'child-1': { status: 'completed', message: 'Done' },
        'child-2': { status: 'running' }
      }
    })

    expect(
      projectCodexToolCall('collab-4', 'collabAgentToolCall', {
        tool: 'closeAgent',
        status: 'completed',
        receiverThreadIds: ['child-1']
      })
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'stop',
      targetIds: ['child-1']
    })

    expect(
      projectCodexToolCall('collab-5', 'collabAgentToolCall', {
        tool: 'listAgents',
        status: 'completed',
        receiverThreadIds: []
      })
    ).toMatchObject({
      kind: 'subagent_control',
      action: 'list'
    })
  })

  it('excludes deleted files from canonical written paths while preserving diff blocks', () => {
    const deleteOnly = projectCodexToolCall('fc-del', 'fileChange', {
      changes: [
        {
          path: 'src/legacy.ts',
          kind: 'delete',
          diff: '--- a/src/legacy.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-line 1\n-line 2'
        }
      ],
      status: 'completed'
    })
    expect(deleteOnly).toMatchObject({
      kind: 'generic',
      writtenPaths: [],
      blocks: [{ type: 'diff', path: 'src/legacy.ts', oldText: 'line 1\nline 2', newText: '', oldStartLine: 1 }]
    })
    expect(extractCanonicalWrittenPaths(deleteOnly!)).toEqual([])

    const mixed = projectCodexToolCall('fc-mixed', 'fileChange', {
      changes: [
        { path: 'src/updated.ts', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' },
        { path: 'src/deleted.ts', kind: 'delete', diff: '@@ -1 +0,0 @@\n-gone' }
      ],
      status: 'completed'
    })
    expect(mixed).toMatchObject({
      kind: 'generic',
      writtenPaths: ['src/updated.ts'],
      blocks: [
        { type: 'diff', path: 'src/updated.ts', oldText: 'a', newText: 'b' },
        { type: 'diff', path: 'src/deleted.ts', oldText: 'gone', newText: '' }
      ]
    })
    expect(extractCanonicalWrittenPaths(mixed!)).toEqual(['src/updated.ts'])
  })

  it('splits multi-@@ fileChange patches into multi_edit or per-hunk diff blocks', () => {
    const multiHunkDiff = [
      '@@ -1,3 +1,4 @@',
      '+/** Doc */',
      ' export function add(a: number, b: number) {',
      '   return a + b',
      ' }',
      '@@ -20,2 +21,5 @@',
      ' export function sub(a: number, b: number) {',
      '   return a - b',
      ' }',
      '+export function mul(a: number, b: number) {',
      '+  return a * b',
      '+}'
    ].join('\n')

    expect(
      projectCodexToolCall('fc-multi-hunk', 'fileChange', {
        changes: [{ path: 'src/math.ts', kind: 'update', diff: multiHunkDiff }],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: 'src/math.ts',
      edits: [
        {
          oldString: 'export function add(a: number, b: number) {\n  return a + b\n}',
          newString: '/** Doc */\nexport function add(a: number, b: number) {\n  return a + b\n}',
          oldStartLine: 1,
          newStartLine: 1
        },
        {
          oldString: 'export function sub(a: number, b: number) {\n  return a - b\n}',
          newString:
            'export function sub(a: number, b: number) {\n  return a - b\n}\nexport function mul(a: number, b: number) {\n  return a * b\n}',
          oldStartLine: 20,
          newStartLine: 21
        }
      ]
    })

    const multiFileWithMultiHunk = projectCodexToolCall('fc-multi-file-hunks', 'fileChange', {
      changes: [
        { path: 'src/math.ts', kind: 'update', diff: multiHunkDiff },
        { path: 'src/ver.ts', kind: 'add', diff: "export const V = '1.0.0'" }
      ],
      status: 'completed'
    })
    expect(multiFileWithMultiHunk).toMatchObject({
      kind: 'generic',
      writtenPaths: ['src/math.ts', 'src/ver.ts']
    })
    expect((multiFileWithMultiHunk as { blocks?: unknown[] }).blocks).toHaveLength(3)
  })

  it('preserves deleted -- and added ++ lines inside fileChange unified diff hunks', () => {
    const updateDiff = [
      '--- a/src/query.sql',
      '+++ b/src/query.sql',
      '@@ -1,3 +1,3 @@',
      ' SELECT 1',
      '--- old comment',
      '+++ count',
      ' FROM dual'
    ].join('\n')

    expect(
      projectCodexToolCall('fc-double-marker-update', 'fileChange', {
        changes: [{ path: 'src/query.sql', kind: 'update', diff: updateDiff }],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: 'src/query.sql',
      oldString: 'SELECT 1\n-- old comment\nFROM dual',
      newString: 'SELECT 1\n++ count\nFROM dual',
      oldStartLine: 1,
      newStartLine: 1
    })

    const multiSectionDiff = [
      'diff --git a/src/first.sql b/src/first.sql',
      'index 1111111..2222222 100644',
      '--- a/src/first.sql',
      '+++ b/src/first.sql',
      '@@ -1,1 +1,1 @@',
      '--- old',
      '+++ new',
      '--- a/src/first.sql',
      '+++ b/src/first.sql',
      '@@ -10,1 +10,1 @@',
      '-tail',
      '+next'
    ].join('\n')

    expect(
      projectCodexToolCall('fc-double-marker-multi', 'fileChange', {
        changes: [{ path: 'src/first.sql', kind: 'update', diff: multiSectionDiff }],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: 'src/first.sql',
      edits: [
        { oldString: '-- old', newString: '++ new', oldStartLine: 1, newStartLine: 1 },
        { oldString: 'tail', newString: 'next', oldStartLine: 10, newStartLine: 10 }
      ]
    })

    expect(
      projectCodexToolCall('fc-double-marker-delete', 'fileChange', {
        changes: [
          {
            path: 'src/old.sql',
            kind: 'delete',
            diff: '--- a/src/old.sql\n+++ /dev/null\n@@ -1,2 +0,0 @@\n--- legacy comment\n-SELECT 1;'
          }
        ],
        status: 'completed'
      })
    ).toMatchObject({
      kind: 'generic',
      blocks: [
        {
          type: 'diff',
          path: 'src/old.sql',
          oldText: '-- legacy comment\nSELECT 1;',
          newText: '',
          oldStartLine: 1
        }
      ]
    })

    const add = projectCodexToolCall('fc-double-marker-add', 'fileChange', {
      changes: [
        {
          path: 'src/new.txt',
          kind: 'add',
          diff: '--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1,2 @@\n+++ header\n+++ body'
        }
      ],
      status: 'completed'
    })
    expect(add).not.toHaveProperty('created')
    expect(add).toMatchObject({
      kind: 'write',

      filePath: 'src/new.txt',
      content: '++ header\n++ body'
    })
  })

  it('truncates a long command title without cutting a surrogate pair', () => {
    const splitTitle = projectCodexToolCall('cmd-emoji-split', 'commandExecution', {
      command: `${'a'.repeat(94)}😀tail`,
      status: 'completed'
    })
    expect(splitTitle).toMatchObject({ kind: 'shell', title: `${'a'.repeat(94)}…` })

    const intactTitle = projectCodexToolCall('cmd-emoji-intact', 'commandExecution', {
      command: `${'a'.repeat(93)}😀tail`,
      status: 'completed'
    })
    expect(intactTitle).toMatchObject({ kind: 'shell', title: `${'a'.repeat(93)}😀…` })
  })
})
