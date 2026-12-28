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

  it('preserves ordinary result arrays instead of treating them as MCP content', () => {
    // `web_search`/`web_fetch` return entity arrays ({ id, title, url, content }),
    // not MCP content blocks — they must render (as JSON), not be discarded.
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          type: 'tool-web_search',
          output: [
            { id: 'c1', title: 'Example Domain', url: 'https://example.com/', content: 'page text one' },
            { id: 'c2', title: 'Example Two', url: 'https://example.org/', content: 'page text two' }
          ]
        })
      ]
    })
    expect(markdown).toContain('Example Domain')
    expect(markdown).toContain('https://example.com/')
    expect(markdown).toContain('page text one')
    expect(markdown).toContain('page text two')
    expect(markdown).not.toContain('Non-text content omitted')
  })

  it('extracts text from ACP content wrappers', () => {
    // ACP completed tool parts carry `[{ type: 'content', content: { type: 'text', text } }]`.
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'read',
          toolCallId: 'tc-acp',
          state: 'output-available',
          input: { path: 'a.txt' },
          output: [{ type: 'content', content: { type: 'text', text: 'file contents' } }]
        } as never
      ]
    })
    expect(markdown).toContain('file contents')
    expect(markdown).not.toContain('Non-text content omitted')
  })

  it('preserves mixed ACP content lists instead of discarding non-text entries', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'edit',
          toolCallId: 'tc-acp-edit',
          state: 'output-available',
          input: { path: 'a.txt' },
          output: [
            { type: 'content', content: { type: 'text', text: 'Updated 1 hunk' } },
            { type: 'diff', path: '/repo/a.txt', oldText: 'one', newText: 'ONE' }
          ]
        } as never
      ]
    })
    expect(markdown).toContain('Updated 1 hunk')
    expect(markdown).toContain('ONE')
    expect(markdown).not.toContain('Non-text content omitted')
  })

  it('resolves ACP terminal references from canonical shell metadata', () => {
    // Completed ACP `execute` calls carry only `[{ type: 'terminal', terminalId }]`
    // as `part.output`; the captured stdout lives in
    // `callProviderMetadata.cherry.canonicalTool.terminal`.
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'execute',
          toolCallId: 'tc-acp-term',
          state: 'output-available',
          input: { command: 'pnpm test' },
          output: [{ type: 'terminal', terminalId: 't1' }],
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'shell',
                command: 'pnpm test',
                terminal: { id: 't1', output: 'all passed\n', truncated: false, exitCode: 0 }
              }
            }
          }
        } as never
      ]
    })
    expect(markdown).toContain('all passed')
    expect(markdown).not.toContain('"terminalId"')
    expect(markdown).not.toContain('Non-text content omitted')
  })

  it('surfaces canonical terminal truncation, signal, and exit code', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'execute',
          toolCallId: 'tc-acp-term-fail',
          state: 'output-available',
          input: { command: 'pnpm test' },
          output: [{ type: 'terminal', terminalId: 't1' }],
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'shell',
                command: 'pnpm test',
                terminal: { id: 't1', output: 'partial out', truncated: true, exitCode: 1, signal: 'SIGTERM' }
              }
            }
          }
        } as never
      ]
    })
    expect(markdown).toContain('partial out')
    expect(markdown).toContain('Terminal output truncated by the tool')
    expect(markdown).toContain('SIGTERM')
    expect(markdown).toContain('exited with code 1')
  })

  it('renders inline terminal block output with its truncation flag', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          output: [{ type: 'terminal', terminalId: 't9', output: 'inline out', truncated: true }]
        })
      ]
    })
    expect(markdown).toContain('inline out')
    expect(markdown).toContain('Terminal output truncated by the tool')
    expect(markdown).not.toContain('"terminalId"')
  })

  it('resolves generic canonical terminal blocks from provider metadata', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'run_tests',
          toolCallId: 'tc-generic-term',
          state: 'output-available',
          input: {},
          output: [{ type: 'terminal', terminalId: 't2' }],
          providerMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'generic',
                title: 'Run tests',
                blocks: [{ type: 'terminal', terminalId: 't2', output: 'generic out', truncated: true }]
              }
            }
          }
        } as never
      ]
    })
    expect(markdown).toContain('generic out')
    expect(markdown).toContain('Terminal output truncated by the tool')
    expect(markdown).not.toContain('"terminalId"')
  })

  it('exports canonical terminal output when the inline output is missing', () => {
    // Failed ACP calls carry no `output`; their `errorText` is the JSON of
    // the terminal reference list. The captured stdout is in canonical
    // metadata and must be exported instead of that reference JSON.
    const failed = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'execute',
          toolCallId: 'tc-acp-failed',
          state: 'output-error',
          input: { command: 'pnpm test' },
          output: undefined,
          errorText: JSON.stringify([{ type: 'terminal', terminalId: 't1' }]),
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'shell',
                command: 'pnpm test',
                terminal: { id: 't1', output: 'segfault happened', truncated: true, exitCode: 139 }
              }
            }
          }
        } as never
      ]
    })
    expect(failed).toContain('**Status:** error')
    expect(failed).toContain('segfault happened')
    expect(failed).toContain('Terminal output truncated by the tool')
    expect(failed).not.toContain('"terminalId"')

    // Legacy normalized parts can be `output-available` with no inline
    // output at all — only the canonical terminal carries the result.
    const legacy = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'Run tests',
          toolCallId: 'tc-legacy-term',
          state: 'output-available',
          input: { command: 'pnpm test' },
          output: undefined,
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'shell',
                command: 'pnpm test',
                terminal: { id: 't1', output: 'legacy passed', exitCode: 0 }
              }
            }
          }
        } as never
      ]
    })
    expect(legacy).toContain('legacy passed')
  })

  it('omits inline media bytes from mixed ACP lists while keeping diffs and terminals', () => {
    const base64 = 'QUJD'.repeat(100)
    const markdown = getToolTranscriptMarkdown({
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'edit',
          toolCallId: 'tc-acp-mixed',
          state: 'output-available',
          input: { path: 'a.txt' },
          output: [
            { type: 'content', content: { type: 'image', data: base64, mimeType: 'image/png' } },
            { type: 'diff', path: '/repo/a.txt', oldText: 'one', newText: 'ONE' },
            { type: 'terminal', terminalId: 't1' }
          ],
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'shell',
                terminal: { id: 't1', output: 'term out' }
              }
            }
          }
        } as never
      ]
    })
    expect(markdown).toContain('ONE')
    expect(markdown).toContain('term out')
    expect(markdown).toContain('Non-text content omitted: image (image/png)')
    expect(markdown).not.toContain(base64)
  })

  it('sanitizes inline media bytes from non-content-list JSON outputs', () => {
    const base64 = 'QUJD'.repeat(100)
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          output: {
            note: 'keep-me',
            items: [
              { type: 'content', content: { type: 'image', data: base64, mimeType: 'image/png' } },
              { plain: 'x' }
            ]
          }
        })
      ]
    })
    expect(markdown).toContain('keep-me')
    expect(markdown).toContain('Non-text content omitted: image (image/png)')
    expect(markdown).toContain('[media data omitted]')
    expect(markdown).not.toContain(base64)
  })

  it('marks kb_read-style self-truncated output instead of presenting it as complete', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          type: 'tool-kb_read',
          output: {
            id: 'k1',
            baseId: 'base-1',
            conceptId: 'doc-1',
            title: 'Long Doc',
            type: 'document',
            totalChars: 25000,
            charStart: 0,
            charEnd: 20000,
            content: 'document slice',
            truncated: true
          }
        })
      ]
    })
    expect(markdown).toContain('document slice')
    expect(markdown).toContain('Output truncated by the tool')
    expect(markdown).toContain('25000')
  })

  it('does not mark complete kb_read-style output as truncated', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          type: 'tool-kb_read',
          output: {
            id: 'k1',
            baseId: 'base-1',
            conceptId: 'doc-1',
            title: 'Short Doc',
            type: 'document',
            totalChars: 14,
            charStart: 0,
            charEnd: 14,
            content: 'document slice',
            truncated: false
          }
        })
      ]
    })
    expect(markdown).toContain('document slice')
    expect(markdown).not.toContain('Output truncated by the tool')
    expect(markdown).not.toContain('Output is a slice')
  })

  it('marks a paged kb_read final slice that reports truncated=false', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          type: 'tool-kb_read',
          output: {
            id: 'k1',
            conceptId: 'doc-1',
            title: 'Long Doc',
            type: 'document',
            totalChars: 30000,
            charStart: 20000,
            charEnd: 30000,
            content: 'final slice',
            truncated: false
          }
        })
      ]
    })
    expect(markdown).toContain('final slice')
    expect(markdown).toContain('Output is a slice — showing characters 20000–30000 of 30000')
  })

  it('marks paged read_file output as a slice, including a final offset page', () => {
    // Paged reads return `{ text, totalChars, nextOffset? }`; the final page
    // has no `nextOffset` yet still omits everything before its offset.
    const firstPage = getToolTranscriptMarkdown({
      parts: [toolPart({ type: 'tool-read_file', output: { text: 'abc', totalChars: 10, nextOffset: 3 } })]
    })
    expect(firstPage).toContain('Output is a slice — showing 3 of 10 characters')

    const finalPage = getToolTranscriptMarkdown({
      parts: [toolPart({ type: 'tool-read_file', output: { text: '789', totalChars: 10 } })]
    })
    expect(finalPage).toContain('Output is a slice — showing 3 of 10 characters')

    const complete = getToolTranscriptMarkdown({
      parts: [toolPart({ type: 'tool-read_file', output: { text: '0123456789', totalChars: 10 } })]
    })
    expect(complete).not.toContain('Output is a slice')
    expect(complete).not.toContain('Output truncated by the tool')
  })

  it('marks capped kb_read grep matches', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          type: 'tool-kb_read',
          output: {
            id: 'k1',
            conceptId: 'doc-1',
            title: 'Long Doc',
            type: 'document',
            totalMatches: 120,
            matches: [{ line: 1, charStart: 0, charEnd: 3, snippet: 'abc' }]
          }
        })
      ]
    })
    expect(markdown).toContain('abc')
    expect(markdown).toContain('showing 1 of 120 matches')
  })

  it('preserves non-envelope sibling fields of MCP content results', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          output: {
            content: [{ type: 'text', text: 'hello' }],
            customField: 'keep-me',
            isError: false
          }
        })
      ]
    })
    expect(markdown).toContain('hello')
    expect(markdown).toContain('keep-me')
  })

  it('exports the persisted head/tail excerpt for single-blob outputs', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          output: {
            $persistedToolOutput: {
              shape: 'text',
              fileEntryId: 'f1',
              vfsFilename: 'vfs_x.txt',
              head: 'head text',
              tail: 'tail text',
              totalChars: 5000,
              totalLines: 10
            }
          }
        })
      ]
    })
    expect(markdown).toContain('head text')
    expect(markdown).toContain('tail text')
    expect(markdown).toContain('Persisted excerpt — showing head and tail of 5000 characters')
    expect(markdown).not.toContain('stored externally (persisted blob)')
  })

  it('exports deferred excerpt and skeleton previews instead of a bare placeholder', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          output: {
            $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'tc-1' },
            excerpt: { head: 'deferred head', tail: 'deferred tail', totalChars: 9000, totalLines: 3 }
          }
        }),
        toolPart({
          toolCallId: 'tc-2',
          output: {
            $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'tc-2' },
            skeleton: { content: 'skeleton text' }
          }
        })
      ]
    })
    expect(markdown).toContain('deferred head')
    expect(markdown).toContain('deferred tail')
    expect(markdown).toContain('Deferred excerpt — showing head and tail of 9000 characters')
    expect(markdown).toContain('skeleton text')
    expect(markdown).toContain('Deferred excerpt — full output stored externally')
  })

  it('exports a metadata-carried deferred excerpt alongside the error text', () => {
    const markdown = getToolTranscriptMarkdown({
      parts: [
        toolPart({
          state: 'output-error',
          output: undefined,
          errorText: 'kaboom',
          resultProviderMetadata: {
            cherry: {
              deferredToolOutput: {
                $deferredToolResult: { topicId: 't1', messageId: 'm1', toolCallId: 'tc-1' },
                excerpt: { head: 'error head', tail: 'error tail', totalChars: 7000, totalLines: 2 }
              }
            }
          }
        })
      ]
    })
    expect(markdown).toContain('**Status:** error')
    expect(markdown).toContain('kaboom')
    expect(markdown).toContain('error head')
    expect(markdown).toContain('Deferred excerpt — showing head and tail of 7000 characters')
  })

  it('renders an empty result array instead of dropping it', () => {
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart({ output: [] })] })
    expect(markdown).toContain('[]')
  })

  it('keeps tool identifiers from breaking out of the title line', () => {
    const markdown = formatToolPartAsMarkdown(toolPart({ toolCallId: 'tc`1\n# injected', output: 'ok' }), 0)
    const lines = (markdown ?? '').split('\n')
    expect(lines[0]).toContain('#### 1.')
    expect(lines.some((line) => line.startsWith('# injected'))).toBe(false)
    expect(markdown).not.toContain('tc`1')
  })

  it('does not split a surrogate pair at the truncation boundary', () => {
    // The emoji straddles the 50,000-character budget: a naive slice keeps
    // only its high surrogate, emitting a lone half into the export file.
    const payload = 'x'.repeat(49_999) + '\u{1F600}' + 'y'.repeat(100)
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart({ output: payload })] })
    expect(markdown).toContain('showing 49999 of')
    expect(markdown).not.toContain('\u{1F600}')
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(markdown)).toBe(false)
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(markdown)).toBe(false)
  })

  it('truncates very large outputs', () => {
    const big = 'x'.repeat(60_000)
    const markdown = getToolTranscriptMarkdown({ parts: [toolPart({ output: big })] })
    expect(markdown).toContain('truncated')
    expect(markdown.length).toBeLessThan(big.length)
  })
})
