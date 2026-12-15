import { describe, expect, it } from 'vitest'

import { formatToolPartAsMarkdown, getToolTranscriptMarkdown } from '../toolExport'

function toolPart(overrides: Record<string, unknown> = {}) {
  return {
    type: 'tool-bash',
    toolCallId: 'tc-1',
    state: 'output-available',
    input: { command: 'ls -la' },
    output: 'total 0',
    ...overrides
  } as never
}

describe('toolExport', () => {
  it('returns empty when there are no tool parts', () => {
    expect(getToolTranscriptMarkdown({ parts: [{ type: 'text', text: 'hi' } as never] })).toBe('')
    expect(getToolTranscriptMarkdown({ parts: [] })).toBe('')
  })

  it('formats a bash tool call with input and output', () => {
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart()] })
    expect(markdown).toContain('🔧 Tool calls (1)')
    expect(markdown).toContain('`bash`')
    expect(markdown).toContain('tc-1')
    expect(markdown).toContain('ls -la')
    expect(markdown).toContain('total 0')
    expect(markdown).toContain('**Status:** success')
  })

  it('marks error outputs', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [toolPart({ state: 'output-error', output: 'boom', errorText: 'boom' })]
    })
    expect(markdown).toContain('**Status:** error')
    expect(markdown).toContain('boom')
  })

  it('handles dynamic-tool MCP parts', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'mcp__server__read',
          toolCallId: 'tc-2',
          state: 'output-available',
          input: { path: 'a.txt' },
          output: { content: [{ type: 'text', text: 'file contents' }] }
        } as never
      ]
    })
    expect(markdown).toContain('mcp__server__read')
    expect(markdown).toContain('file contents')
  })

  it('escapes fenced code in output', () => {
    const markdown = formatToolPartAsMarkdown(toolPart({ output: '```js\ncode\n```' }), 0)
    expect(markdown).toContain('````')
  })

  it('truncates very large outputs', () => {
    const big = 'x'.repeat(60_000)
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart({ output: big })] })
    expect(markdown).toContain('truncated')
    expect(markdown.length).toBeLessThan(big.length)
  })
})
