import { describe, expect, it } from 'vitest'

import { buildCodexExternalTool } from '../codexToolPresentation'

describe('buildCodexExternalTool', () => {
  it('passes through Cherry browser automation MCP tools untouched', () => {
    expect(buildCodexExternalTool('mcp__automation__js', { code: '1+1' })).toBeUndefined()
  })

  it('normalizes commandExecution read/listFiles/search/shell actions and streams live output', () => {
    const readTool = buildCodexExternalTool(
      'commandExecution',
      {
        id: 'cmd-read',
        type: 'commandExecution',
        command: '/bin/zsh -lc "cat src/index.ts"',
        cwd: '/repo',
        commandActions: [{ type: 'read', command: 'cat src/index.ts', name: 'cat', path: 'src/index.ts' }],
        status: 'completed',
        aggregatedOutput: 'export const x = 1',
        exitCode: 0,
        durationMs: 12
      },
      { complete: true }
    )
    expect(readTool).toMatchObject({
      title: 'src/index.ts',
      name: 'commandExecution',
      kind: 'read',
      status: 'completed',
      locations: [{ path: 'src/index.ts' }],
      rawOutput: { exitCode: 0, durationMs: 12 },
      content: [{ type: 'content', content: { type: 'text', text: 'export const x = 1' } }]
    })

    const shellStreaming = buildCodexExternalTool(
      'commandExecution',
      {
        id: 'cmd-sh',
        type: 'commandExecution',
        command: '/bin/zsh -lc "pnpm test"',
        cwd: '/repo',
        commandActions: [{ type: 'unknown', command: 'pnpm test' }],
        status: 'inProgress'
      },
      { liveOutput: 'running tests...\n' }
    )
    expect(shellStreaming).toMatchObject({
      title: 'pnpm test',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: '/bin/zsh -lc "pnpm test"', cwd: '/repo' },
      content: [{ type: 'content', content: { type: 'text', text: 'running tests...' } }]
    })
  })

  it('normalizes fileChange diffs and preserves diffPaths while skipping deleted files', () => {
    const fileTool = buildCodexExternalTool(
      'fileChange',
      {
        id: 'fc-1',
        type: 'fileChange',
        changes: [
          { path: 'src/created.ts', kind: { type: 'add' }, diff: '+export const a = 1' },
          { path: 'src/removed.ts', kind: { type: 'delete' }, diff: '-old' },
          { path: 'src/updated.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new' }
        ],
        status: 'completed'
      },
      { complete: true }
    )
    expect(fileTool).toMatchObject({
      title: 'Edit 3 files',
      name: 'fileChange',
      kind: 'edit',
      status: 'completed',
      diffPaths: ['src/created.ts', 'src/updated.ts'],
      locations: [{ path: 'src/created.ts' }, { path: 'src/removed.ts' }, { path: 'src/updated.ts' }]
    })
    expect(fileTool?.content).toEqual([
      { type: 'diff', path: 'src/created.ts', newText: '+export const a = 1' },
      { type: 'diff', path: 'src/removed.ts', oldText: '-old', newText: '' },
      { type: 'diff', path: 'src/updated.ts', oldText: 'old', newText: 'new' }
    ])

    const deleteUnifiedTool = buildCodexExternalTool(
      'fileChange',
      {
        id: 'fc-del',
        type: 'fileChange',
        changes: [
          {
            path: 'src/legacy.ts',
            kind: 'delete',
            diff: '--- a/src/legacy.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-line 1\n-line 2'
          }
        ],
        status: 'completed'
      },
      { complete: true }
    )
    expect(deleteUnifiedTool).toMatchObject({
      kind: 'delete',
      content: [{ type: 'diff', path: 'src/legacy.ts', oldText: 'line 1\nline 2', newText: '' }]
    })

    const literalPrefixDiffTool = buildCodexExternalTool(
      'fileChange',
      {
        id: 'fc-literal-prefixes',
        type: 'fileChange',
        changes: [
          {
            path: 'notes.sql',
            kind: 'update',
            diff: '--- a/notes.sql\n+++ b/notes.sql\n@@ -1,2 +1,2 @@\n--- old note\n+++ new note\n keep'
          }
        ],
        status: 'completed'
      },
      { complete: true }
    )
    expect(literalPrefixDiffTool).toMatchObject({
      kind: 'edit',
      content: [{ type: 'diff', path: 'notes.sql', oldText: '-- old note\nkeep', newText: '++ new note\nkeep' }]
    })
  })

  it('normalizes mcpToolCall, dynamicToolCall, webSearch, imageView, and collabAgentToolCall', () => {
    expect(
      buildCodexExternalTool(
        'subAgentActivity',
        {
          id: 'call_spawn_arch',
          type: 'subAgentActivity',
          kind: 'started',
          agentThreadId: 'child-arch-1',
          agentPath: '/root/architecture',
          model: 'gpt-6.2-sol'
        },
        { complete: true }
      )
    ).toMatchObject({
      title: 'architecture',
      name: 'subAgentActivity',
      kind: 'other',
      status: 'completed',
      content: [{ type: 'session', sessionId: 'child-arch-1' }],
      rawOutput: { agentThreadId: 'child-arch-1', agentPath: '/root/architecture', model: 'gpt-6.2-sol' }
    })

    expect(
      buildCodexExternalTool(
        'mcpToolCall',
        {
          server: 'context7',
          tool: 'query-docs',
          arguments: { topic: 'vitest' },
          status: 'completed',
          result: { snippets: ['ok'] }
        },
        { complete: true }
      )
    ).toMatchObject({
      title: 'context7 · query-docs',
      name: 'context7:query-docs',
      kind: 'other',
      status: 'completed',
      rawOutput: { snippets: ['ok'] }
    })

    expect(
      buildCodexExternalTool(
        'dynamicToolCall',
        {
          namespace: 'workspace',
          tool: 'search',
          arguments: { q: 'auth' },
          success: false,
          status: 'failed',
          contentItems: [{ type: 'inputText', text: 'boom' }]
        },
        { complete: true, failed: true }
      )
    ).toMatchObject({
      title: 'workspace · search',
      name: 'workspace:search',
      status: 'failed'
    })

    expect(
      buildCodexExternalTool(
        'webSearch',
        {
          query: 'cherry studio acp',
          results: [{ url: 'https://example.test' }]
        },
        { complete: true }
      )
    ).toMatchObject({
      title: 'cherry studio acp',
      kind: 'fetch',
      status: 'completed'
    })

    expect(buildCodexExternalTool('imageView', { path: 'docs/diagram.png' }, { complete: true })).toMatchObject({
      title: 'docs/diagram.png',
      kind: 'read',
      locations: [{ path: 'docs/diagram.png' }]
    })

    expect(
      buildCodexExternalTool(
        'collabAgentToolCall',
        {
          id: 'collab-1',
          tool: 'spawnAgent',
          status: 'completed',
          receiverThreadIds: ['child-thread-1'],
          prompt: 'Inspect the main process layout',
          model: 'gpt-5-codex',
          agentsStates: { 'child-thread-1': { status: 'running', message: null } }
        },
        { complete: true }
      )
    ).toMatchObject({
      title: 'Inspect the main process layout',
      name: 'spawnAgent',
      kind: 'other',
      status: 'completed',
      content: [{ type: 'session', sessionId: 'child-thread-1' }]
    })

    expect(
      buildCodexExternalTool(
        'commandExecution',
        {
          command: ['/bin/zsh', '-lc', 'ls src/main'],
          cwd: '/repo',
          status: 'completed',
          aggregatedOutput: 'ai/',
          exitCode: 0
        },
        { complete: true }
      )
    ).toMatchObject({
      title: 'ls src/main',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: '/bin/zsh -lc ls src/main', cwd: '/repo' }
    })
  })
})
