import { describe, expect, it } from 'vitest'

import {
  CanonicalToolCallSchema,
  extractCanonicalWrittenPaths,
  formatShellCommandArgv,
  getCanonicalToolDisplayTitle,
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

  it('validates optional positive integer hunk line offsets on edit, multi_edit, and diff blocks', () => {
    expect(
      CanonicalToolCallSchema.parse({
        kind: 'edit',
        filePath: '/repo/a.ts',
        oldString: 'const x = 1',
        newString: 'const x = 2',
        oldStartLine: 10,
        newStartLine: 12
      })
    ).toMatchObject({ kind: 'edit', oldStartLine: 10, newStartLine: 12 })

    expect(
      CanonicalToolCallSchema.parse({
        kind: 'multi_edit',
        filePath: '/repo/a.ts',
        edits: [{ oldString: 'a', newString: 'b', oldStartLine: 3, newStartLine: 4 }]
      })
    ).toMatchObject({
      kind: 'multi_edit',
      edits: [{ oldString: 'a', newString: 'b', oldStartLine: 3, newStartLine: 4 }]
    })

    expect(
      CanonicalToolCallSchema.parse({
        kind: 'generic',
        title: 'Patch',
        blocks: [{ type: 'diff', path: '/repo/a.ts', oldText: 'a', newText: 'b', oldStartLine: 5, newStartLine: 6 }]
      })
    ).toMatchObject({
      kind: 'generic',
      blocks: [{ type: 'diff', path: '/repo/a.ts', oldStartLine: 5, newStartLine: 6 }]
    })

    expect(() =>
      CanonicalToolCallSchema.parse({
        kind: 'edit',
        filePath: '/repo/a.ts',
        oldString: 'a',
        newString: 'b',
        oldStartLine: 0
      })
    ).toThrow()

    expect(() =>
      CanonicalToolCallSchema.parse({
        kind: 'multi_edit',
        filePath: '/repo/a.ts',
        edits: [{ oldString: 'a', newString: 'b', newStartLine: -1 }]
      })
    ).toThrow()
  })
})
