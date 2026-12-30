import { describe, expect, it } from 'vitest'

import { projectMessagePartForRenderer } from '@main/utils/messageOutputProjection'
import { webSearchOutputSchema } from '@shared/ai/builtinTools'
import { PI_TOOL_CALL_TOOL_NAME } from '@shared/ai/piBuiltinTools'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import { PI_TRANSPORT, PiMessageMetadata } from './PiMessageMetadata'

function output(toolName: string, value: unknown, input: unknown = {}) {
  const message: CherryUIMessage = {
    id: 'native',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Before', state: 'done' },
      {
        type: 'dynamic-tool',
        toolName,
        toolCallId: 'native-call',
        state: 'output-available',
        input,
        output: value,
        preliminary: true
      },
      { type: 'text', text: 'After', state: 'done' }
    ]
  }
  const decorated = new PiMessageMetadata().decorate(message)
  expect(decorated.parts[0]).toEqual(message.parts[0])
  expect(decorated.parts[2]).toEqual(message.parts[2])
  const part = decorated.parts[1]
  if (part.type !== 'dynamic-tool' || part.state !== 'output-available') throw new Error('Missing tool output')
  expect(part.toolCallId).toBe('native-call')
  expect(part.preliminary).toBe(true)
  return part
}

describe('Pi message display metadata', () => {
  it('decorates MCP identity without replacing its native identity or progress state', () => {
    expect(output('mcp__exa__search', { content: [{ type: 'text', text: 'results' }] })).toMatchObject({
      output: 'results',
      providerExecuted: true,
      callProviderMetadata: {
        cherry: { transport: PI_TRANSPORT, tool: { type: 'mcp', name: 'search', serverName: 'exa' } }
      }
    })
  })

  it('preserves code-mode results, artifact inputs and rich automation content', () => {
    const details = { result: { total: 1 }, logs: ['searched'] }
    expect(output('tool_exec', { content: [{ type: 'text', text: '{"total":1}' }], details }).output).toEqual(details)
    const input = { artifacts: [{ path: 'dist/report.md', description: 'Final report' }], summary: 'Created report' }
    expect(output('mcp__cherry-tools__report_artifacts', 'Recorded 1 artifact(s).', input).input).toEqual(input)
    const mcp = {
      content: [
        { type: 'text', text: '649' },
        { type: 'text', text: 'REPL_CONTEXT {}', annotations: { audience: ['assistant'] } }
      ],
      structuredContent: { replContext: { cell: 'c1' } }
    }
    expect(
      output('mcp__automation__js', {
        content: [{ type: 'text', text: '649\nREPL_CONTEXT {}' }],
        structuredContent: mcp
      }).output
    ).toEqual(mcp)
  })

  it('keeps search results readable by the citation resolver and retains non-text content', () => {
    const results = [{ id: '19ff9dcd-1', title: 'First', url: 'https://a.com', content: 'x' }]
    const search = output(PI_TOOL_CALL_TOOL_NAME, {
      content: [{ type: 'text', text: JSON.stringify(results) }],
      details: null
    }).output
    expect(search).toEqual(results)
    expect(webSearchOutputSchema.safeParse(search).success).toBe(true)
    expect(output(PI_TOOL_CALL_TOOL_NAME, { content: [{ type: 'text', text: 'plain results' }] }).output).toBe(
      'plain results'
    )
    const rich = [
      { type: 'text', text: 'shot' },
      { type: 'image', data: 'aGk=', mimeType: 'image/png' }
    ]
    expect(output(PI_TOOL_CALL_TOOL_NAME, { content: rich }).output).toEqual(rich)
  })

  it('keeps a single recorded body and leaves counts in history when the output is archived', () => {
    for (const size of [40, 12000]) {
      const marker = 'recorded-only-' + 'x'.repeat(size)
      const patch = ['@@ -2,2 +2,2 @@', ' ' + 'c'.repeat(size), '-before', '+' + marker].join('\n')
      const part = output(
        'edit',
        { content: [], details: { patch } },
        { path: 'a.ts', edits: [{ oldText: 'before', newText: 'after' }] }
      )
      expect(JSON.stringify(part).split(marker)).toHaveLength(2)
      const history = projectMessagePartForRenderer(part, 'agent-session:test', 'message')
      expect(history).toMatchObject({
        callProviderMetadata: {
          cherry: { canonicalTool: { filePath: 'a.ts', editStats: { additions: 1, deletions: 1 } } }
        }
      })
      if (size === 12000) {
        expect(JSON.stringify(history)).not.toContain(marker)
        expect(history).toMatchObject({ output: { $deferredToolResult: { toolCallId: 'native-call' } } })
        expect(part.output).toMatchObject({ recordedEdits: [{ oldStartLine: 2, newStartLine: 2 }] })
      }
    }
  })

  it('keeps both metadata copies and renderer output compact for a truncated edit', () => {
    const details = {
      diffTruncated: true,
      diffSummary: 'Diff omitted',
      originalBytes: 17000000,
      firstChangedLine: 4,
      patch: '@@ -4 +4 @@\n-partial old line\n+partial new line'
    }
    const part = output(
      'edit',
      { content: [], details },
      { path: 'sample.html', edits: [{ oldText: 'target', newText: 'done' }] }
    )
    const metadata = {
      cherry: {
        canonicalTool: { kind: 'multi_edit', partial: true, edits: [{ oldString: 'target', newString: 'done' }] }
      }
    }
    expect(part.callProviderMetadata).toMatchObject(metadata)
    expect(part.resultProviderMetadata).toMatchObject(metadata)
    expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(2048)
    const projected = projectMessagePartForRenderer(part, 'agent-session:test', 'message')
    expect(projected).toMatchObject({ output: { details } })
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(2048)
  })

  it('omits oversized edit arguments from both metadata copies while retaining a partial marker', () => {
    const big = 'x'.repeat(1024 * 1024)
    const part = output(
      'edit',
      { content: [], details: { diffTruncated: true } },
      {
        path: 'sample.html',
        edits: [{ oldText: big, newText: big + '!' }]
      }
    )
    for (const metadata of [part.callProviderMetadata, part.resultProviderMetadata]) {
      expect(Buffer.byteLength(JSON.stringify(metadata))).toBeLessThan(2048)
      expect(metadata).toMatchObject({ cherry: { canonicalTool: { kind: 'multi_edit', partial: true, edits: [] } } })
    }
  })

  it('does not copy a legacy long line into call metadata when renderer output is deferred', () => {
    const line = '“'.repeat(20000)
    const patch = `@@ -4 +4 @@\n-${line}target\n+${line}done`
    const part = output(
      'edit',
      { content: [], details: { patch } },
      { path: 'sample.html', oldText: 'target', newText: 'done' }
    )
    const projected = projectMessagePartForRenderer(part, 'agent-session:test', 'message')
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(2048)
    expect(projected).toMatchObject({
      output: { $deferredToolResult: { toolCallId: 'native-call' } },
      callProviderMetadata: { cherry: { canonicalTool: { kind: 'edit', oldString: 'target', newString: 'done' } } }
    })
  })

  it('retains tool failures and the native error payload', () => {
    const message: CherryUIMessage = {
      id: 'native',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolCallId: 'error',
          toolName: 'edit',
          input: {},
          state: 'output-error',
          errorText: 'boom',
          resultProviderMetadata: { pi: { result: { details: 'failure context' } } }
        }
      ]
    }
    expect(new PiMessageMetadata().decorate(message).parts[0]).toMatchObject({
      state: 'output-error',
      errorText: 'boom',
      resultProviderMetadata: { pi: { result: { details: 'failure context' } } },
      callProviderMetadata: { cherry: { transport: PI_TRANSPORT } }
    })
  })
})

it.each([false, true])('recovers successful nested declarations even if the outer script failed (%s)', (failed) => {
  const input = { artifacts: [{ path: '/workspace/report.html', description: 'Report' }] }
  const result = {
    content: [{ type: 'text', text: 'Script output' }],
    nestedCalls: {
      complete: false,
      calls: [
        { id: 'script/1', name: 'mcp__cherry_tools__report_artifacts', status: 'ok', arguments: input },
        { id: 'script/2', name: 'mcp__cherry_tools__report_artifacts', status: 'error', arguments: input },
        { id: 'script/3', name: 'mcp__cherry_tools__report_artifacts', status: 'unfinished', arguments: input },
        { id: 'script/4', name: 'mcp__cherry_tools__report_artifacts', status: 'ok', argumentsBytes: 90000 },
        { id: 'script/5', name: 'mcp__other__report_artifacts', status: 'ok', arguments: input },
        { id: 'script/6', name: 'mcp__cherry_tools__report_artifacts', status: 'ok', arguments: { artifacts: [] } }
      ]
    }
  }
  const message: CherryUIMessage = {
    id: 'reply',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'codemode',
        toolCallId: 'script',
        input: { code: 'fixture' },
        ...(failed
          ? { state: 'output-error', errorText: 'Later script failure', resultProviderMetadata: { pi: { result } } }
          : { state: 'output-available', output: result })
      }
    ]
  }
  const metadata = new PiMessageMetadata()
  const decorated = metadata.decorate(message)
  expect(decorated.parts).toHaveLength(2)
  expect(decorated.parts[1]).toMatchObject({
    type: 'dynamic-tool',
    toolName: 'mcp__cherry_tools__report_artifacts',
    toolCallId: 'script/1',
    state: 'output-available',
    input,
    callProviderMetadata: { cherry: { tool: { type: 'mcp', name: 'report_artifacts', serverName: 'cherry-tools' } } }
  })
  expect(metadata.decorate(decorated).parts).toHaveLength(2)
})

it('preserves native nested metadata without duplicating an already projected artifact', () => {
  const input = { artifacts: [{ path: '/workspace/report.html' }] }
  const message: CherryUIMessage = {
    id: 'nested-reply',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'codemode',
        toolCallId: 'script',
        state: 'output-available',
        input: {},
        output: {
          content: [],
          nestedCalls: {
            calls: [{ id: 'script/1', name: 'mcp__cherry_tools__report_artifacts', status: 'ok', arguments: input }]
          }
        }
      },
      {
        type: 'dynamic-tool',
        toolName: 'mcp__cherry_tools__report_artifacts',
        toolCallId: 'script/1',
        state: 'output-available',
        input,
        output: { content: [{ type: 'text', text: 'Recorded' }] },
        callProviderMetadata: { pi: { parentToolCallId: 'script', nested: true, resultOmitted: false } }
      }
    ]
  }
  const decorated = new PiMessageMetadata().decorate(message)
  expect(decorated.parts).toHaveLength(2)
  expect(decorated.parts[1]).toMatchObject({
    toolCallId: 'script/1',
    input,
    callProviderMetadata: {
      pi: { parentToolCallId: 'script', nested: true, resultOmitted: false },
      cherry: { tool: { type: 'mcp', serverName: 'cherry-tools', name: 'report_artifacts' } }
    }
  })
})

it('does not duplicate 64 KiB Read output inside canonicalTool metadata across decoration and renderer projection', () => {
  const payload = { content: [{ type: 'text', text: 'p'.repeat(64 * 1024) }] }
  const rawPart: Extract<CherryMessagePart, { type: 'dynamic-tool' }> = {
    type: 'dynamic-tool',
    toolCallId: 'pi-read-64k',
    toolName: 'read',
    state: 'output-available',
    input: { path: '/repo/large.log' },
    output: payload
  }
  const decorated = new PiMessageMetadata().decorateTool(rawPart)

  const callCanonical = (decorated.callProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
    ?.cherry?.canonicalTool
  const resultCanonical = (decorated.resultProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
    ?.cherry?.canonicalTool
  expect(callCanonical).toMatchObject({ kind: 'read', filePath: '/repo/large.log' })
  expect(callCanonical).not.toHaveProperty('output')
  expect(resultCanonical).not.toHaveProperty('output')

  const projected = projectMessagePartForRenderer(decorated, 'agent-session:sess-1', 'msg-1', undefined, 'part-1')
  expect(JSON.stringify(projected).length).toBeLessThan(2048)
})

it('projects codemode/tool_exec to pi:codemode without cherry:meta shadowing while preserving tool_search and cherry_tools search', () => {
  const codemodeCall = output('codemode', { content: [{ type: 'text', text: 'done' }] }, { code: 'return 1' })
  expect(
    (codemodeCall.callProviderMetadata as { cherry?: { canonicalTool?: unknown } }).cherry?.canonicalTool
  ).toMatchObject({
    kind: 'custom',
    customType: 'pi:codemode',
    fallback: { blocks: [{ type: 'code', code: 'return 1', language: 'typescript' }] }
  })

  const toolExecCall = output('tool_exec', { content: [{ type: 'text', text: 'done' }] }, { code: 'return 2' })
  expect(
    (toolExecCall.callProviderMetadata as { cherry?: { canonicalTool?: unknown } }).cherry?.canonicalTool
  ).toMatchObject({
    kind: 'custom',
    customType: 'pi:codemode'
  })

  const toolSearchCall = output('tool_search', { content: [] }, { query: 'notes' })
  expect(
    (toolSearchCall.callProviderMetadata as { cherry?: { canonicalTool?: unknown } }).cherry?.canonicalTool
  ).toMatchObject({
    kind: 'custom',
    customType: 'cherry:meta'
  })

  const webSearchCall = output('mcp__cherry_tools__web_search', { content: [] }, { query: 'vitest' })
  expect(
    (webSearchCall.callProviderMetadata as { cherry?: { canonicalTool?: unknown } }).cherry?.canonicalTool
  ).toMatchObject({
    kind: 'web_search',
    query: 'vitest'
  })
})

it.each(['mcp__image_generation__generate_image', 'mcp__cherry_tools__generate_image'])(
  'projects compact nested %s details to GenerateImageOutput across renderer reload projection',
  (toolName) => {
    const images = [{ id: 'f1', name: 'red.png' }]
    const message: CherryUIMessage = {
      id: 'nested-image',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolName,
          toolCallId: 'script-1/1',
          state: 'output-available',
          input: { prompt: 'a red square' },
          output: {
            content: [{ type: 'text', text: 'Generated 1 image(s): red.png (f1)' }],
            details: { generatedImages: images }
          },
          callProviderMetadata: { pi: { parentToolCallId: 'script-1', nested: true, resultOmitted: false } }
        }
      ]
    }
    const decorated = new PiMessageMetadata().decorate(message).parts[0]
    expect(decorated).toMatchObject({
      type: 'dynamic-tool',
      state: 'output-available',
      output: images,
      callProviderMetadata: { pi: { parentToolCallId: 'script-1', nested: true, resultOmitted: false } }
    })
    expect(
      (decorated as { callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } } })
        .callProviderMetadata?.cherry?.canonicalTool
    ).not.toHaveProperty('output')
    expect(projectMessagePartForRenderer(decorated, 'agent-session:test', 'msg-1')).toMatchObject({
      type: 'dynamic-tool',
      state: 'output-available',
      output: images
    })
  }
)

it('falls back to unwrapped text when nested generate_image has no valid generatedImages details', () => {
  expect(
    output('mcp__image_generation__generate_image', {
      content: [{ type: 'text', text: 'No painting model is configured.' }]
    }).output
  ).toBe('No painting model is configured.')
  expect(
    output('mcp__cherry_tools__generate_image', {
      content: [{ type: 'text', text: 'Image generation failed' }],
      details: { generatedImages: [] }
    }).output
  ).toBe('Image generation failed')
})
