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
    // Production `output-error` parts carry no `output` (`output?: never` in
    // the AI SDK types) — the diagnostic lives in `errorText` alone.
    const markdown = getToolTranscriptMarkdown({
      parts: [toolPart({ state: 'output-error', output: undefined, errorText: 'boom' })]
    })
    expect(markdown).toContain('**Status:** error')
    expect(markdown).toContain('**Error:**')
    expect(markdown).toContain('boom')
  })

  it('uses the original tool name for imported historical tools', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'historical_tool',
          toolCallId: 'history:m1:0',
          state: 'output-available',
          input: { path: 'a.txt' },
          output: 'contents',
          callProviderMetadata: {
            cherry: { tool: { type: 'mcp', name: 'read_file', serverId: 'history-import', serverName: 'opencode' } }
          }
        } as never,
        {
          type: 'dynamic-tool',
          toolName: 'historical_tool',
          toolCallId: 'history:m1:1',
          state: 'output-available',
          input: { command: 'ls' },
          output: 'a.txt',
          callProviderMetadata: {
            cherry: { tool: { type: 'mcp', name: 'bash_exec', serverId: 'history-import', serverName: 'opencode' } }
          }
        } as never
      ]
    })
    expect(markdown).toContain('`read_file`')
    expect(markdown).toContain('`bash_exec`')
    expect(markdown).not.toContain('`historical_tool`')
    expect(markdown).toContain('opencode')
  })

  it('labels preliminary output as running, not success', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [toolPart({ preliminary: true, output: 'partial output' })]
    })
    expect(markdown).toContain('**Status:** running')
    expect(markdown).not.toContain('**Status:** success')
    expect(markdown).toContain('partial output')
    expect(markdown).toContain('Preliminary output')
  })

  it('omits non-text MCP content with an explicit marker instead of dumping it', () => {
    const base64 = 'QUJD'.repeat(100)
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'browser_screenshot',
          toolCallId: 'tc-shot',
          state: 'output-available',
          input: {},
          output: {
            content: [
              { type: 'text', text: '{"width": 800}' },
              { type: 'image', data: base64, mimeType: 'image/png' },
              { type: 'image', data: base64, mimeType: 'image/png' }
            ],
            isError: false
          }
        } as never
      ]
    })
    expect(markdown).toContain('{"width": 800}')
    expect(markdown).toContain('Non-text content omitted: image (image/png) ×2')
    expect(markdown).not.toContain(base64)
  })

  it('marks image-only MCP output instead of returning empty success output', () => {
    const base64 = 'QUJD'.repeat(100)
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'browser_screenshot',
          toolCallId: 'tc-shot-only',
          state: 'output-available',
          input: {},
          output: { content: [{ type: 'image', data: base64, mimeType: 'image/png' }], isError: false }
        } as never
      ]
    })
    expect(markdown).toContain('Non-text content omitted: image (image/png)')
    expect(markdown).not.toContain(base64)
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
    const payload = 'before\n```js\ncode\n```\nafter'
    const markdown = formatToolPartAsMarkdown(toolPart({ output: payload }), 0) ?? ''
    const lines = markdown.split('\n')
    const openIndex = lines.findIndex((line) => /^`{3,}text$/.test(line))
    expect(openIndex).toBeGreaterThan(-1)
    const fence = lines[openIndex].slice(0, -'text'.length)
    // The payload stays contained: the opener outlasts every run in it and
    // the closing fence is the last line, matching the opener.
    const longestRun = Math.max(...(payload.match(/`+/g) ?? ['']).map((run) => run.length))
    expect(fence.length).toBeGreaterThan(longestRun)
    expect(lines[lines.length - 1]).toBe(fence)
    expect(markdown).toContain(payload)
  })

  it('keeps a standalone five-plus-backtick payload line inside the fence', () => {
    const payload = 'before\n`````\nafter'
    const markdown = formatToolPartAsMarkdown(toolPart({ output: payload }), 0) ?? ''
    const lines = markdown.split('\n')
    const openIndex = lines.findIndex((line) => /^`{3,}text$/.test(line))
    expect(openIndex).toBeGreaterThan(-1)
    const fence = lines[openIndex].slice(0, -'text'.length)
    expect(fence.length).toBeGreaterThan(5)
    expect(lines[lines.length - 1]).toBe(fence)
    // The five-backtick payload line appears verbatim between the fences.
    expect(lines[openIndex + 1]).toBe('before')
    expect(lines[openIndex + 2]).toBe('`````')
    expect(lines[openIndex + 3]).toBe('after')
  })

  it('truncates very large outputs', () => {
    const big = 'x'.repeat(60_000)
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart({ output: big })] })
    expect(markdown).toContain('truncated')
    expect(markdown.length).toBeLessThan(big.length)
  })
})
