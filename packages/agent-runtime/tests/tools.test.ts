import { describe, expect, it } from 'vitest'

import {
  CanonicalToolCallSchema,
  extractCanonicalWrittenPaths,
  formatShellCommandArgv,
  getCanonicalToolDisplayTitle,
  normalizeToolDiffHunks,
  parseUnifiedDiffHunks,
  patchCanonicalTerminalDelta,
  stripCanonicalToolOutput,
  ToolApprovalPromptSchema
} from '../src/tools'

describe('@cherrystudio/agent-runtime/tools', () => {
  it('validates Tier 1, Tier 2 generic, and Tier 3 custom tool shapes', () => {
    const readTool = CanonicalToolCallSchema.parse({
      kind: 'read',
      filePath: '/repo/src/index.ts',
      offset: 1,
      limit: 50
    })
    expect(readTool.kind).toBe('read')

    const genericTool = CanonicalToolCallSchema.parse({
      kind: 'generic',
      title: 'Inspect database',
      category: 'other',
      blocks: [{ type: 'markdown', text: 'Done' }],
      writtenPaths: ['/repo/out.md']
    })
    expect(genericTool.kind).toBe('generic')

    const customTool = CanonicalToolCallSchema.parse({
      kind: 'custom',
      customType: 'cherry:kb_search',
      payload: { query: 'auth', baseIds: ['kb-1'] },
      fallback: {
        kind: 'generic',
        title: 'Search knowledge base',
        category: 'search',
        args: { query: 'auth' }
      }
    })
    expect(customTool.kind).toBe('custom')
  })

  it('extracts written paths across core, generic, and custom fallback tools', () => {
    expect(
      extractCanonicalWrittenPaths({
        kind: 'edit',
        filePath: '/repo/a.ts',
        oldString: 'a',
        newString: 'b'
      })
    ).toEqual(['/repo/a.ts'])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'generic',
        name: 'commandExecution',
        title: 'Read 2 files',
        category: 'file',
        locations: [{ path: '/repo/read-only-a.ts' }, { path: '/repo/read-only-b.ts' }]
      })
    ).toEqual([])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'generic',
        title: 'Multi patch',
        category: 'file',
        locations: [{ path: '/repo/c.ts' }],
        blocks: [{ type: 'diff', path: '/repo/b.ts', oldText: '1', newText: '2' }]
      })
    ).toEqual(['/repo/b.ts'])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'custom',
        customType: 'claude:notebook_edit',
        payload: { notebook_path: '/repo/nb.ipynb' },
        fallback: {
          kind: 'generic',
          title: 'Edit notebook',
          category: 'file',
          writtenPaths: ['/repo/nb.ipynb']
        }
      })
    ).toEqual(['/repo/nb.ipynb'])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'write',
        filePath: '/repo/failed.ts',
        status: 'failed'
      })
    ).toEqual([])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'generic',
        name: 'fileChange',
        title: 'Edit 2 files',
        category: 'file',
        writtenPaths: ['/repo/updated.ts'],
        blocks: [
          { type: 'diff', path: '/repo/updated.ts', oldText: 'a', newText: 'b' },
          { type: 'diff', path: '/repo/deleted.ts', oldText: 'gone', newText: '' }
        ]
      })
    ).toEqual(['/repo/updated.ts'])

    expect(
      extractCanonicalWrittenPaths({
        kind: 'generic',
        name: 'fileChange',
        title: '/repo/legacy.ts',
        category: 'file',
        writtenPaths: [],
        blocks: [{ type: 'diff', path: '/repo/legacy.ts', oldText: 'line 1', newText: '' }]
      })
    ).toEqual([])
  })

  it('patches terminal deltas for shell and generic terminal blocks', () => {
    const shell = patchCanonicalTerminalDelta(
      {
        kind: 'shell',
        command: 'pnpm test',
        terminal: { id: 'term-1', output: 'hello ', truncated: false }
      },
      { terminalId: 'term-1', drop: 0, append: 'world', truncated: false }
    )
    expect(shell).toMatchObject({
      kind: 'shell',
      terminal: { id: 'term-1', output: 'hello world', truncated: false }
    })

    const generic = patchCanonicalTerminalDelta(
      {
        kind: 'generic',
        title: 'Run task',
        blocks: [{ type: 'terminal', terminalId: 'term-2', output: 'abc', truncated: false }]
      },
      { terminalId: 'term-2', drop: 1, append: 'de', truncated: true }
    )
    expect(generic).toMatchObject({
      kind: 'generic',
      blocks: [{ type: 'terminal', terminalId: 'term-2', output: 'bcde', truncated: true }]
    })
  })

  it('validates unified approval option prompts and display titles', () => {
    const prompt = ToolApprovalPromptSchema.parse({
      options: [
        { optionId: 'accept', decision: 'accept', label: 'allow', name: 'Allow' },
        {
          optionId: 'always',
          decision: 'acceptAlways',
          label: 'allow_always_target',
          labelTarget: 'pnpm test',
          name: 'Always allow pnpm test',
          persistent: true
        }
      ]
    })
    expect(prompt.options).toHaveLength(2)

    expect(
      getCanonicalToolDisplayTitle({
        kind: 'custom',
        customType: 'cherry:kb_search',
        payload: {},
        fallback: { kind: 'generic', title: 'KB Search' }
      })
    ).toBe('KB Search')
  })

  it('strips redundant output from canonical tool calls while preserving derived metadata', () => {
    const strippedRead = stripCanonicalToolOutput({
      kind: 'read',
      filePath: '/repo/a.ts',
      status: 'completed',
      output: 'x'.repeat(1024)
    })
    expect(strippedRead).toEqual({
      kind: 'read',
      filePath: '/repo/a.ts',
      status: 'completed'
    })
    expect('output' in strippedRead).toBe(false)

    const strippedCustom = stripCanonicalToolOutput({
      kind: 'custom',
      customType: 'cherry:kb_search',
      payload: { query: 'auth' },
      output: { huge: true },
      fallback: {
        kind: 'generic',
        title: 'Search',
        writtenPaths: ['/repo/out.md'],
        output: { huge: true }
      }
    })
    expect(strippedCustom).toEqual({
      kind: 'custom',
      customType: 'cherry:kb_search',
      payload: { query: 'auth' },
      fallback: {
        kind: 'generic',
        title: 'Search',
        writtenPaths: ['/repo/out.md']
      }
    })
  })

  it('formats shell command argv while preserving spaces, empty args, and metacharacters', () => {
    expect(formatShellCommandArgv('git', ['status'])).toBe('git status')
    expect(formatShellCommandArgv('/My Apps/tool', ['--flag', 'two words'])).toBe("'/My Apps/tool' --flag 'two words'")
    expect(formatShellCommandArgv('git', ['commit', '-m', 'hello world', ''])).toBe("git commit -m 'hello world' ''")
    expect(formatShellCommandArgv('sh', ['-c', "echo $HOME 'hi' && rm -rf /tmp/x"])).toBe(
      "sh -c 'echo $HOME '\\''hi'\\'' && rm -rf /tmp/x'"
    )
  })

  it('parses single and multi-@@ unified diff hunks and normalizes raw hunks cleanly', () => {
    expect(parseUnifiedDiffHunks('plain text without diff headers')).toBeNull()

    const single = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = true',
      '-const x = 1',
      '+const x = 2',
      '\\ No newline at end of file'
    ].join('\n')
    expect(parseUnifiedDiffHunks(single)).toEqual([
      {
        oldString: 'const keep = true\nconst x = 1',
        newString: 'const keep = true\nconst x = 2',
        oldStartLine: 1,
        newStartLine: 1
      }
    ])

    const addedFile = ['@@ -0,0 +1,2 @@', '+line 1', '+line 2'].join('\n')
    expect(parseUnifiedDiffHunks(addedFile)).toEqual([
      {
        oldString: '',
        newString: 'line 1\nline 2',
        newStartLine: 1
      }
    ])

    const multi = [
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,4 @@',
      '+/** Adds two numbers. */',
      ' export function add(a: number, b: number) {',
      '   return a + b',
      ' }',
      '@@ -20,2 +21,5 @@',
      ' export function subtract(a: number, b: number) {',
      '   return a - b',
      ' }',
      '+export function multiply(a: number, b: number) {',
      '+  return a * b',
      '+}'
    ].join('\n')

    expect(normalizeToolDiffHunks({ newString: multi })).toEqual([
      {
        oldString: 'export function add(a: number, b: number) {\n  return a + b\n}',
        newString: '/** Adds two numbers. */\nexport function add(a: number, b: number) {\n  return a + b\n}',
        oldStartLine: 1,
        newStartLine: 1
      },
      {
        oldString: 'export function subtract(a: number, b: number) {\n  return a - b\n}',
        newString:
          'export function subtract(a: number, b: number) {\n  return a - b\n}\nexport function multiply(a: number, b: number) {\n  return a * b\n}',
        oldStartLine: 20,
        newStartLine: 21
      }
    ])

    expect(normalizeToolDiffHunks({ oldString: 'raw old', newString: '@@ -1 +1 @@\n-a\n+b' })).toEqual([
      { oldString: 'raw old', newString: '@@ -1 +1 @@\n-a\n+b' }
    ])
  })
})
