import { describe, expect, it } from 'vitest'

import { extractCanonicalWrittenPaths } from '@cherrystudio/agent-runtime/tools'

import {
  extractAcpAskUserQuestion,
  isAskUserQuestionAcpToolName,
  normalizeAcpTodoItems,
  projectAcpToolCall,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '../src/tools'

describe('@cherrystudio/agent-runtime-acp/tools', () => {
  it('only anchors a completed, unambiguous replacement in the matching file', () => {
    const path = '/repo/a.ts'
    const edit = { kind: 'edit' as const, filePath: path, oldString: 'old', newString: 'new' }
    const diff = { type: 'diff' as const, path: 'a.ts', oldText: 'keep\nold', newText: 'keep\nnew' }
    const tool = { title: 'Edit', status: 'completed' as const, rawInput: { path: 'a.ts' }, content: [diff] }
    expect(projectAcpToolCall(tool, undefined, edit)).toMatchObject({ oldStartLine: 2, newStartLine: 2 })
    expect(projectAcpToolCall({ ...tool, locations: [{ path, line: 12 }] }, undefined, edit)).toEqual(edit)
    for (const content of [
      [],
      [diff, diff],
      [{ ...diff, path: 'other.ts' }],
      [{ ...diff, oldText: 'old\nold', newText: 'old\nnew' }],
      [{ ...diff, newText: 'formatted\nnew' }]
    ]) {
      expect(projectAcpToolCall({ ...tool, content }, undefined, edit)).toEqual(edit)
    }
    for (const status of ['failed', 'in_progress'] as const) {
      expect(projectAcpToolCall({ ...tool, status }, undefined, edit)).toEqual(edit)
    }
    for (const metadata of [{ partial: true }, { oldStartLine: 9 }, { newStartLine: 7 }, { replaceAll: true }]) {
      const native = { ...edit, ...metadata }
      expect(projectAcpToolCall(tool, undefined, native)).toEqual(native)
    }
  })

  it('projects strict ACP v1 spec execute, edit, and read calls into Tier 1 canonical tools', () => {
    expect(
      projectAcpToolCall({
        title: 'Run tests',
        name: 'Terminal',
        kind: 'execute',
        rawInput: { command: 'pnpm test', cwd: '/repo' },
        content: [{ type: 'terminal', terminalId: 'term-1' }],
        terminals: { 'term-1': 'ok' },
        terminalDetails: { 'term-1': { truncated: false, exitCode: 0 } }
      })
    ).toMatchObject({
      kind: 'shell',
      command: 'pnpm test',
      cwd: '/repo',
      terminal: { id: 'term-1', output: 'ok', exitCode: 0 }
    })

    expect(
      projectAcpToolCall({
        title: 'Edit file',
        name: 'Edit',
        kind: 'edit',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' }]
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'old',
      newString: 'new'
    })

    expect(
      projectAcpToolCall({
        title: 'Read file',
        name: 'Read',
        kind: 'read',
        locations: [{ path: '/repo/b.ts' }]
      })
    ).toMatchObject({
      kind: 'read',
      filePath: '/repo/b.ts'
    })
  })

  it('does not guess harness-specific rawInput keys inside generic ACP fallback', () => {
    const projected = projectAcpToolCall({
      title: 'Inspect TargetFile',
      rawInput: { TargetFile: '/repo/a.ts', CommandLine: 'echo hi' }
    })
    expect(projected).toMatchObject({
      kind: 'generic',
      category: 'other',
      title: 'Inspect TargetFile',
      args: { TargetFile: '/repo/a.ts', CommandLine: 'echo hi' }
    })
  })

  it('extracts AskUserQuestion and answers for ACP question tools', () => {
    const projected = projectAcpToolCall({
      name: 'AskUserQuestion',
      title: 'Ask User',
      status: 'completed',
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Pick one',
            header: 'Choice',
            options: ['A', 'B']
          }
        ]
      },
      rawOutput: { answers: { q1: 'A' } }
    })
    expect(projected).toMatchObject({
      kind: 'ask_user_question',
      answers: { q1: 'A' }
    })
    expect(
      extractAcpAskUserQuestion({
        name: 'read_file',
        title: 'Read',
        rawInput: { path: '/repo/a.ts' }
      })
    ).toBeUndefined()
  })

  it('recognizes MCP-prefixed AskUserQuestion tool names with underscored server names', () => {
    for (const name of [
      'mcp__gen_ui__ask_user_question',
      'mcp__my_server__AskUserQuestion',
      'mcp__web_search__askuser'
    ]) {
      expect(isAskUserQuestionAcpToolName(name)).toBe(true)
    }
    expect(isAskUserQuestionAcpToolName('mcp__my_server__read_file')).toBe(false)

    const tool = {
      name: 'mcp__my_server__ask_user_question',
      title: 'Ask User',
      status: 'completed' as const,
      rawInput: { questions: [{ id: 'q1', question: 'Pick one' }] }
    }
    expect(extractAcpAskUserQuestion(tool)).toMatchObject({
      questions: [{ id: 'q1', question: 'Pick one', header: 'Pick one', options: [], multiSelect: false }]
    })
    expect(projectAcpToolCall(tool)).toMatchObject({
      kind: 'ask_user_question',
      questions: [{ id: 'q1', question: 'Pick one' }]
    })
  })

  it('preserves explicit recommended flags on AskUserQuestion options across camelCase and snake_case', () => {
    const extracted = extractAcpAskUserQuestion({
      name: 'AskUserQuestion',
      title: 'AskUserQuestion',
      status: 'in_progress',
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Choose runtime',
            header: 'Runtime',
            options: [
              { label: 'Node', recommended: true },
              { label: 'Bun', isRecommended: true },
              { label: 'Deno', is_recommended: true },
              { label: 'Other', recommended: false }
            ]
          }
        ]
      }
    })

    expect(extracted?.questions[0]?.options).toEqual([
      { label: 'Node', recommended: true },
      { label: 'Bun', recommended: true },
      { label: 'Deno', recommended: true },
      { label: 'Other' }
    ])
  })

  it('projects session-linked ACP tools directly into subagent and preserves linkedSessionIds & initialTitle', () => {
    const state = {
      title: 'Explore architecture',
      initialTitle: 'Agent',
      kind: 'other' as const,
      linkedSessionIds: ['child-1'],
      rawInput: { target: 'docs' }
    }
    expect(resolveAcpToolName(state)).toBe('Agent')
    expect(resolveAcpSubagentSessionId(state)).toBe('child-1')
    expect(projectAcpToolCall(state)).toMatchObject({
      kind: 'subagent',
      title: 'Explore architecture',
      sessionId: 'child-1'
    })
  })

  it('excludes diff blocks on delete tools from canonical written paths', () => {
    const projected = projectAcpToolCall({
      title: 'Delete file',
      name: 'Delete',
      kind: 'delete',
      status: 'completed',
      locations: [{ path: '/repo/old.ts' }],
      content: [{ type: 'diff', path: '/repo/old.ts', oldText: 'gone', newText: '' }]
    })
    expect(projected).toMatchObject({
      kind: 'generic',
      writtenPaths: [],
      blocks: [{ type: 'diff', path: '/repo/old.ts', oldText: 'gone', newText: '' }]
    })
    expect(extractCanonicalWrittenPaths(projected)).toEqual([])
  })

  it('normalizes ACP todo items using title/subject fallbacks and done status', () => {
    expect(
      normalizeAcpTodoItems([
        { title: 'Read package.json', status: 'done' },
        { subject: 'Read README', status: 'in_progress' },
        { content: 'Summarize', status: 'completed', priority: 'high' },
        { status: 'pending' }
      ])
    ).toEqual([
      { content: 'Read package.json', status: 'completed' },
      { content: 'Read README', status: 'in_progress' },
      { content: 'Summarize', status: 'completed', priority: 'high' }
    ])
  })

  it('preserves new-file ACP diff blocks verbatim as writes without regex-splitting @@ headers, and combines multiple same-file diffs into multi_edit', () => {
    const literalFileContentWithDiffText = [
      '@@ -1,2 +1,2 @@',
      '-const a = 1',
      '+const a = 2',
      ' export { a }',
      '@@ -12,2 +12,2 @@',
      '-const b = 1',
      '+const b = 2',
      ' export { b }'
    ].join('\n')

    expect(
      projectAcpToolCall({
        title: 'Create diff fixture',
        name: 'Edit',
        kind: 'edit',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: null, newText: literalFileContentWithDiffText }]
      })
    ).toMatchObject({
      kind: 'write',
      created: true,
      filePath: '/repo/a.ts',
      content: literalFileContentWithDiffText
    })

    expect(
      projectAcpToolCall({
        title: 'Edit file',
        name: 'Edit',
        kind: 'edit',
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'one', newText: 'ONE' },
          { type: 'diff', path: '/repo/a.ts', oldText: 'two', newText: 'TWO' }
        ]
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/a.ts',
      edits: [
        { oldString: 'one', newString: 'ONE' },
        { oldString: 'two', newString: 'TWO' }
      ]
    })
  })

  it('projects ACP read with text content/rawInput path, edit with text/multi-diff/rawInput, and fetch urls', () => {
    expect(
      projectAcpToolCall({
        title: 'Read file',
        kind: 'read',
        rawInput: { file_path: '/repo/from-input.ts' },
        content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }]
      })
    ).toMatchObject({
      kind: 'read',
      filePath: '/repo/from-input.ts'
    })

    expect(
      projectAcpToolCall({
        title: 'Edit file',
        kind: 'edit',
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' },
          { type: 'content', content: { type: 'text', text: 'Updated 1 hunk' } }
        ]
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/a.ts',
      oldString: 'old',
      newString: 'new'
    })

    expect(
      projectAcpToolCall({
        title: 'Multi edit file',
        kind: 'edit',
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'a', newText: 'b' },
          { type: 'diff', path: '/repo/a.ts', oldText: 'c', newText: 'd' }
        ]
      })
    ).toMatchObject({
      kind: 'multi_edit',
      filePath: '/repo/a.ts',
      edits: [
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: 'd' }
      ]
    })

    expect(
      projectAcpToolCall({
        title: 'Raw edit',
        kind: 'edit',
        rawInput: { path: '/repo/raw.ts', old_string: 'x', new_string: 'y' }
      })
    ).toMatchObject({
      kind: 'edit',
      filePath: '/repo/raw.ts',
      oldString: 'x',
      newString: 'y'
    })

    expect(
      projectAcpToolCall({
        title: 'Fetch page',
        kind: 'fetch',
        rawInput: { url: 'https://example.test', prompt: 'Summarize' }
      })
    ).toMatchObject({
      kind: 'web_fetch',
      url: 'https://example.test',
      prompt: 'Summarize'
    })
  })
})

it('only recovers matching snapshots after completion replaces the approval preview', () => {
  const path = '/repo/a.ts'
  const previousDiff = { type: 'diff' as const, path, oldText: 'before', newText: 'after' }
  const tool = {
    title: 'Write',
    kind: 'edit' as const,
    status: 'completed' as const,
    rawInput: { path, content: 'after' },
    rawOutput: 'saved',
    previousDiff
  }
  expect(projectAcpToolCall(tool)).toMatchObject({
    kind: 'write',
    hunks: [{ oldString: 'before', newString: 'after' }]
  })
  for (const diff of [
    { ...previousDiff, path: '/other' },
    { ...previousDiff, newText: 'changed' },
    { ...previousDiff, oldText: null }
  ]) {
    const write = projectAcpToolCall({ ...tool, previousDiff: diff })
    expect(write).not.toHaveProperty('created')
    expect(write).not.toHaveProperty('hunks')
  }
  expect(projectAcpToolCall({ ...tool, status: 'failed' })).not.toHaveProperty('hunks')
})

it('requires a completed creation receipt for the exact target before counting a text-only write', () => {
  const path = '/repo/a.ts'
  const tool = {
    title: 'Write',
    kind: 'edit' as const,
    status: 'completed' as const,
    rawInput: { path, content: 'one\ntwo' },
    rawOutput: 'File created successfully at: ' + path
  }
  expect(projectAcpToolCall(tool)).toMatchObject({ kind: 'write', created: true })
  expect(projectAcpToolCall({ ...tool, status: 'failed' })).not.toHaveProperty('created')
  expect(projectAcpToolCall({ ...tool, rawOutput: tool.rawOutput + '.bak' })).not.toHaveProperty('created')
})
