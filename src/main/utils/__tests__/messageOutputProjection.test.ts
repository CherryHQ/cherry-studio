import { CallToolResultSchema } from '@modelcontextprotocol/core'
import type { UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import { MessageProjection } from '@main/ai/messages/MessageProjection'
import { CITATION_SNIPPET_MAX_CHARS } from '@shared/ai/builtinTools'
import { applyMessageProjectionUpdate, type TopicProjectionState } from '@shared/ai/messageProjection'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  DEFER_TOOL_OUTPUT_BYTES,
  projectAgentNonTextPart,
  projectMessagePartForRenderer,
  projectMessagePartForStorageOffload,
  projectStreamChunkForRenderer
} from '../messageOutputProjection'

const TOPIC_ID = 'agent-session:session-1'
const MESSAGE_ID = 'message-1'
const TOOL_CALL_ID = 'call-1'

const small = { content: 'x'.repeat(16) }
const large = { content: 'x'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1) }
it('publishes and invalidates the same archive address for an already-deferred result', () => {
  const { patch, ref } = projectAgentNonTextPart(TOPIC_ID, {
    type: 'part-put',
    archiveMessageId: MESSAGE_ID,
    partId: 'part',
    part: {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'read',
      toolCallId: TOOL_CALL_ID,
      input: {},
      output: {
        $deferredToolResult: { topicId: 'old-topic', toolCallId: 'old-call', messageId: MESSAGE_ID, partId: 'part' }
      }
    }
  })
  expect(ref).toEqual({ topicId: TOPIC_ID, toolCallId: TOOL_CALL_ID, messageId: MESSAGE_ID, partId: 'part' })
  expect(patch.part).toMatchObject({ output: { $deferredToolResult: ref } })
})

const largeAgentWebSearch = {
  content: [
    {
      id: '70536f0b-1',
      webProviderId: 'tavily',
      title: 'Entertainment news',
      url: 'https://example.com/news',
      content: 'x'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1)
    }
  ],
  metadata: {
    type: 'mcp',
    name: 'web_search',
    serverName: 'cherry-tools',
    serverId: 'cherry-tools'
  }
}
const manyAgentWebSearch = {
  ...largeAgentWebSearch,
  content: Array.from({ length: 80 }, (_, index) => ({
    id: `many-${index + 1}`,
    title: `Result ${index + 1}`,
    url: `https://example.com/${index + 1}`,
    content: '测'.repeat(1000)
  }))
}

function partWith(output: unknown): CherryMessagePart {
  return {
    type: 'tool-Read',
    toolCallId: TOOL_CALL_ID,
    state: 'output-available',
    input: {},
    output
  } as unknown as CherryMessagePart
}

function chunkWith(output: unknown): UIMessageChunk {
  return { type: 'tool-output-available', toolCallId: TOOL_CALL_ID, output }
}

const blob = (key: string, n: number) => ({
  key,
  fileEntryId: `entry-${n}`,
  vfsFilename: `vfs_${n}.txt`,
  head: `head-${n}`,
  tail: `tail-${n}`,
  totalChars: 1000 * n,
  totalLines: 10 * n
})

describe('message tool-output projection', () => {
  it('retains the App affordance without sending the full input or result for deferred tool output', () => {
    const text = 'result'.repeat(10_000)
    const metadata = {
      type: 'mcp',
      app: { serverId: 'server', serverKey: 'key', toolName: 'tool', resourceUri: 'ui://example/view' },
      appInput: { privateInput: 'do not project this' }
    }
    const outputs = [
      { metadata, content: [{ type: 'text', text }] },
      {
        $persistedToolOutput: {
          fileEntryId: 'entry-1',
          vfsFilename: 'vfs_1234.txt',
          head: text.slice(0, 10),
          tail: text.slice(-10),
          totalChars: text.length,
          totalLines: 1,
          shape: 'mcp-content',
          metadata
        }
      }
    ]
    for (const output of outputs) {
      const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID)
      if (!('output' in projected) || !isDeferredToolOutput(projected.output))
        throw new Error('Expected deferred output')
      expect(projected.output.hasMcpApp).toBe(true)
      const bytes = JSON.stringify(projected.output)
      expect(bytes).not.toContain(metadata.appInput.privateInput)
      expect(Buffer.byteLength(bytes)).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)
    }
  })

  it('keeps latest-value references stable and invalidates details on replacement', () => {
    const parts = (value: string) => [projectMessagePartForRenderer(partWith(value), TOPIC_ID, MESSAGE_ID)]
    const first = { id: MESSAGE_ID, role: 'assistant' as const, parts: parts('a'.repeat(64 * 1024)) }
    const state: TopicProjectionState = { kind: 'topic', topicId: TOPIC_ID, executions: [] }
    const projection = new MessageProjection({ ...state, messages: [first] })
    let view = projection.snapshot()
    projection.subscribe((update) => {
      if (update.type === 'parts') throw new Error('Expected a structural update')
      view = applyMessageProjectionUpdate(view, update)!
    })
    const replacement = { ...first, parts: parts('b'.repeat(64 * 1024)) }
    const revision = view.revision
    projection.updateAccepted({ ...state, messages: [replacement] }, true, [
      { topicId: TOPIC_ID, messageId: MESSAGE_ID, toolCallId: TOOL_CALL_ID }
    ])
    expect(view.revision).toBe(revision + 1)
    expect(view.messages[0]).toEqual(first)
    expect(view.messages[0]).toEqual(replacement)
    expect(parts('b'.repeat(64 * 1024))).toEqual(replacement.parts)
    projection.updateAccepted({ ...state, messages: [{ ...first, parts: [] }] }, true)
    expect(view.messages[0].parts).toEqual([])
    projection.dispose()
  })

  it('leaves an output that fits under the threshold untouched', () => {
    const part = partWith(small)
    expect(projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID)).toEqual(part)

    const chunk = chunkWith(small)
    expect(projectStreamChunkForRenderer(chunk, TOPIC_ID, MESSAGE_ID)).toEqual(chunk)
  })

  it('replaces an oversized output with a resolvable reference', () => {
    const projected = projectMessagePartForRenderer(partWith(large), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.output).toEqual({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      }
    })
  })

  it.each(['stored', 'live'])('serializes an oversized %s output once for its deferred reference', (source) => {
    let serialized = false
    const output = {
      toJSON() {
        if (serialized) throw new Error('Tool output was serialized twice')
        serialized = true
        return large
      }
    }
    const projected =
      source === 'stored'
        ? projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID)
        : projectStreamChunkForRenderer(chunkWith(output), TOPIC_ID, MESSAGE_ID)

    expect(projected).toMatchObject({
      output: {
        $deferredToolResult: {
          topicId: TOPIC_ID,
          messageId: MESSAGE_ID,
          toolCallId: TOOL_CALL_ID
        }
      }
    })
  })

  it.each([
    [DEFER_TOOL_OUTPUT_BYTES - 2, false],
    [DEFER_TOOL_OUTPUT_BYTES - 1, true]
  ])('defers a %i-character string only when its JSON exceeds the byte budget', (length, deferred) => {
    const output = 'x'.repeat(length)
    const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID)
    if (!('output' in projected)) throw new Error('Expected a tool output')
    expect(isDeferredToolOutput(projected.output)).toBe(deferred)
    if (!deferred) expect(projected.output).toBe(output)
  })

  it('keeps a redirected page associated with its input in a deferred fetch preview', () => {
    const fetch = {
      metadata: { ...largeAgentWebSearch.metadata, name: 'web_fetch' },
      content: [{ ...largeAgentWebSearch.content[0], sourceUrlIndex: 1 }]
    }
    const projected = projectMessagePartForRenderer(partWith(fetch), TOPIC_ID, MESSAGE_ID)
    expect(projected).toMatchObject({ output: { skeleton: { content: [{ sourceUrlIndex: 1 }] } } })
  })

  it('keeps a bounded citation skeleton for an oversized agent lookup', () => {
    const projected = projectMessagePartForRenderer(partWith(largeAgentWebSearch), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: {
        skeleton?: {
          content: Array<{ id: string; content: string }>
          metadata: { name: string; serverId: string }
        }
      }
    }

    expect(projected.output.skeleton?.content[0]).toMatchObject({ id: '70536f0b-1', webProviderId: 'tavily' })
    expect(projected.output.skeleton?.content[0].content.length).toBeLessThan(
      largeAgentWebSearch.content[0].content.length
    )
    expect(projected.output.skeleton?.metadata).toMatchObject({ name: 'web_search', serverId: 'cherry-tools' })
  })

  it('keeps a citation skeleton for legacy agent lookup metadata without a tool name', () => {
    const projected = projectMessagePartForRenderer(
      partWith({
        content: largeAgentWebSearch.content,
        metadata: {
          type: 'mcp',
          serverName: 'cherry-tools',
          serverId: 'cherry-tools'
        }
      }),
      TOPIC_ID,
      MESSAGE_ID
    ) as unknown as {
      output: { skeleton?: { metadata: { name?: string; serverId: string } } }
    }

    expect(projected.output.skeleton?.metadata).toEqual({
      type: 'mcp',
      serverName: 'cherry-tools',
      serverId: 'cherry-tools'
    })
  })

  it('does not expose a citation skeleton for a third-party MCP lookup', () => {
    const projected = projectMessagePartForRenderer(
      partWith({
        ...largeAgentWebSearch,
        metadata: { ...largeAgentWebSearch.metadata, serverName: 'other-server', serverId: 'other-server' }
      }),
      TOPIC_ID,
      MESSAGE_ID
    ) as unknown as { output: { skeleton?: unknown } }

    expect(projected.output.skeleton).toBeUndefined()
  })

  it('keeps a well-formed citation snippet when the boundary splits a surrogate pair', () => {
    const content = `${'a'.repeat(CITATION_SNIPPET_MAX_CHARS - 1)}😀${'x'.repeat(DEFER_TOOL_OUTPUT_BYTES)}`
    const output = {
      metadata: { ...largeAgentWebSearch.metadata, name: 'web_fetch' },
      content: [{ ...largeAgentWebSearch.content[0], content }]
    }
    const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { skeleton?: { content: Array<{ content: string }> } }
    }

    const snippet = projected.output.skeleton?.content[0]?.content
    expect(snippet).toBe(`${'a'.repeat(CITATION_SNIPPET_MAX_CHARS - 1)}…`)
    expect(snippet?.isWellFormed()).toBe(true)
  })

  it('keeps a well-formed citation grep snippet when the budget boundary splits a surrogate pair', () => {
    const first = 'a'.repeat(CITATION_SNIPPET_MAX_CHARS - 4)
    const output = {
      conceptId: 'concept-1',
      title: 'Doc',
      type: 'note',
      totalMatches: 3,
      matches: [
        { line: 1, charStart: 0, charEnd: first.length, snippet: first },
        { line: 2, charStart: 0, charEnd: 12, snippet: `😀${'b'.repeat(10)}` },
        { line: 3, charStart: 0, charEnd: DEFER_TOOL_OUTPUT_BYTES, snippet: 'c'.repeat(DEFER_TOOL_OUTPUT_BYTES) }
      ]
    }
    const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { skeleton?: { matches: Array<{ snippet: string }> } }
    }

    const snippets = projected.output.skeleton?.matches.map((match) => match.snippet) ?? []
    expect(snippets).toHaveLength(2)
    expect(snippets[0]).toBe(first)
    expect(snippets[1]).toBe('…')
    expect(snippets.every((snippet) => snippet.isWellFormed())).toBe(true)
  })

  it('trims derived citation entities from the tail to fit the transport budget', () => {
    const projected = projectMessagePartForRenderer(partWith(manyAgentWebSearch), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { skeleton?: { content: unknown[] } }
    }

    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.output.skeleton?.content.length).toBeGreaterThan(0)
    expect(projected.output.skeleton?.content.length).toBeLessThan(manyAgentWebSearch.content.length)
    expect(new TextEncoder().encode(JSON.stringify(projected.output)).length).toBeLessThanOrEqual(
      DEFER_TOOL_OUTPUT_BYTES
    )
  })

  // The two paths must agree, or a card renders one way while streaming and another after reload.
  it.each([
    ['small', small],
    ['large', large],
    ['large agent lookup', largeAgentWebSearch]
  ])('projects a %s output identically through the stored and live paths', (_label, output) => {
    const fromPart = (
      projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as { output: unknown }
    ).output
    const fromChunk = (
      projectStreamChunkForRenderer(chunkWith(output), TOPIC_ID, MESSAGE_ID) as unknown as { output: unknown }
    ).output
    expect(fromPart).toEqual(fromChunk)
  })

  // CJK is one UTF-16 code unit but three UTF-8 bytes.
  it('measures the serialized UTF-8 size, not code units', () => {
    const cjk = { content: '\u6d4b'.repeat(DEFER_TOOL_OUTPUT_BYTES / 2) }
    expect(JSON.stringify(cjk).length).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)

    const projected = projectMessagePartForRenderer(partWith(cjk), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
  })

  // An escaped newline costs two bytes, so characters that fit can still serialize past the budget.
  it('measures JSON escapes, not only characters', () => {
    const escaped = { content: '\n'.repeat(DEFER_TOOL_OUTPUT_BYTES / 2 + 1) }
    expect(escaped.content.length).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)

    const projected = projectMessagePartForRenderer(partWith(escaped), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
  })

  it('measures a value by its JSON form, not by fields its toJSON leaves out', () => {
    const summarized = { content: 'x'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1), toJSON: () => ({ content: 'summary' }) }

    const projected = projectMessagePartForRenderer(partWith(summarized), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(projected.output).toBe(summarized)
  })

  // Catches a nesting too deep to walk failing the projection instead of leaving the output in place.
  it('leaves an output nested too deeply to measure untouched', () => {
    let deep: unknown = 'x'
    for (let depth = 0; depth < 100_000; depth++) deep = [deep]

    const projected = projectMessagePartForRenderer(partWith(deep), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(projected.output).toBe(deep)
  })

  it('does nothing without a message id to address the result by', () => {
    const chunk = chunkWith(large)
    expect(projectStreamChunkForRenderer(chunk, TOPIC_ID, undefined)).toEqual(chunk)
  })

  it('is not topic-specific — an ordinary chat topic defers on the same rule', () => {
    const projected = projectMessagePartForRenderer(partWith(large), 'topic-42', MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
  })

  it('projects a persisted envelope to a deferred reference carrying the excerpt', () => {
    const persisted = {
      $persistedToolOutput: {
        fileEntryId: 'entry-1',
        vfsFilename: 'vfs_0123456789abcdef.txt',
        head: 'first lines',
        tail: 'last lines',
        totalChars: 200_000,
        totalLines: 5_000,
        shape: 'text'
      }
    }
    const projected = projectMessagePartForRenderer(partWith(persisted), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.output).toEqual({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      },
      excerpt: { head: 'first lines', tail: 'last lines', totalChars: 200_000, totalLines: 5_000 }
    })
  })

  it('normalizes a persisted citation skeleton through the same bounded projection', () => {
    const skeleton = [largeAgentWebSearch.content[0]]
    const persisted = {
      $persistedToolOutput: {
        shape: 'entities',
        skeleton,
        blobRefs: [blob('/0/content', 1)]
      }
    }
    const projected = projectMessagePartForRenderer(partWith(persisted), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { skeleton?: Array<{ id: string; content: string }> }
    }

    expect(projected.output).toMatchObject({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      },
      excerpt: { head: 'head-1', tail: 'tail-1', totalChars: 1000, totalLines: 10 }
    })
    expect(projected.output.skeleton?.[0]).toMatchObject({ id: '70536f0b-1' })
    expect(projected.output.skeleton?.[0].content.length).toBeLessThan(skeleton[0].content.length)
    expect(new TextEncoder().encode(JSON.stringify(projected.output)).length).toBeLessThanOrEqual(
      DEFER_TOOL_OUTPUT_BYTES
    )
  })

  it('trims persisted citation entities from the tail to fit the transport budget', () => {
    const persisted = {
      $persistedToolOutput: {
        shape: 'entities',
        skeleton: manyAgentWebSearch.content,
        blobRefs: [blob('/0/content', 1)]
      }
    }
    const projected = projectMessagePartForRenderer(partWith(persisted), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { skeleton?: unknown[] }
    }

    expect(projected.output.skeleton?.length).toBeGreaterThan(0)
    expect(projected.output.skeleton?.length).toBeLessThan(manyAgentWebSearch.content.length)
    expect(new TextEncoder().encode(JSON.stringify(projected.output)).length).toBeLessThanOrEqual(
      DEFER_TOOL_OUTPUT_BYTES
    )
  })

  it('strips redundant canonicalTool.output from callProviderMetadata and resultProviderMetadata when projecting tool results', () => {
    const oversizedText = 'x'.repeat(64 * 1024)
    const canonicalWithOutput = {
      kind: 'read',
      filePath: '/repo/large.txt',
      output: oversizedText
    }
    const storedPart = {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'Read',
      toolCallId: TOOL_CALL_ID,
      input: { file_path: '/repo/large.txt' },
      output: oversizedText,
      callProviderMetadata: { cherry: { canonicalTool: canonicalWithOutput } },
      resultProviderMetadata: { cherry: { canonicalTool: canonicalWithOutput } }
    } as unknown as CherryMessagePart

    const projected = projectMessagePartForRenderer(storedPart, TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
      resultProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }

    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.callProviderMetadata?.cherry?.canonicalTool).toEqual({
      kind: 'read',
      filePath: '/repo/large.txt'
    })
    expect(projected.resultProviderMetadata?.cherry?.canonicalTool).toEqual({
      kind: 'read',
      filePath: '/repo/large.txt'
    })
    expect(JSON.stringify(projected).length).toBeLessThan(2048)
  })
})

describe('deferred plan outcomes', () => {
  const longText = 'x'.repeat(33 * 1024)
  const base = {
    type: 'dynamic-tool',
    toolCallId: TOOL_CALL_ID,
    state: 'output-available',
    input: { todos: [{ content: 'Step', status: 'pending' }] }
  } as const
  it.each([
    { toolName: 'TodoWrite', output: { isError: true, content: [{ type: 'text', text: longText }] } },
    { toolName: 'todo_write', output: { isError: true, content: longText } },
    {
      toolName: 'TaskUpdate',
      input: { taskId: '1', status: 'completed' },
      output: { success: false, error: longText }
    },
    { toolName: 'TaskGet', input: { taskId: '1' }, output: { content: { isError: true, error: longText } } },
    { toolName: 'TaskList', output: { isError: true }, resultProviderMetadata: { provider: { text: longText } } }
  ])('retains $toolName failure metadata for history and live updates', (fields) => {
    const part = { ...base, ...fields }
    const history = projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID)
    const live = projectAgentNonTextPart(TOPIC_ID, {
      type: 'part-put',
      archiveMessageId: MESSAGE_ID,
      partId: 'part',
      part
    }).patch.part
    for (const projected of [history, live]) {
      expect(projected).toMatchObject({
        output: { $deferredToolResult: { toolCallId: TOOL_CALL_ID } },
        callProviderMetadata: { cherry: { canonicalTool: { status: 'failed' } } }
      })
      expect(projected).not.toHaveProperty('callProviderMetadata.cherry.canonicalTool.output')
      expect(JSON.stringify(projected)).not.toContain(longText)
    }
  })
  it('retains builtin todo_write failure metadata without transport metadata', () => {
    const projected = projectMessagePartForRenderer(
      { ...base, type: 'tool-todo_write', output: { isError: true, content: longText } },
      TOPIC_ID,
      MESSAGE_ID
    )
    expect(projected).toHaveProperty('output.$deferredToolResult')
    expect(projected).toHaveProperty('callProviderMetadata.cherry.canonicalTool', {
      kind: 'todo_write',
      rawName: 'todo_write',
      todos: [],
      status: 'failed'
    })
  })
  it.each([
    { toolName: 'TodoWrite', preliminary: false },
    { toolName: 'TodoWrite', preliminary: true },
    { toolName: 'todo_write', preliminary: false },
    { toolName: 'todo_write', preliminary: true }
  ])(
    'does not stamp $toolName success or preliminary results (preliminary $preliminary)',
    ({ toolName, preliminary }) => {
      const projected = projectMessagePartForRenderer(
        { ...base, toolName, preliminary, output: { isError: preliminary, content: longText } },
        TOPIC_ID,
        MESSAGE_ID
      )
      expect(projected).toHaveProperty('output.$deferredToolResult')
      expect(projected).not.toHaveProperty('callProviderMetadata.cherry.canonicalTool.status', 'failed')
    }
  )

  it('projects ordinary saved MCP media markers to valid preview resources while preserving structuredContent (Findings #2 & #6)', () => {
    const structuredSentinel = { type: 'image', mimeType: 'image/png', data: 'keep-me' }
    const part = {
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: 'mcp_shot',
      toolCallId: TOOL_CALL_ID,
      input: {},
      output: {
        content: [
          { type: 'image_ref', fileEntryId: 'fe-img', mimeType: 'image/png', bytes: 64 },
          {
            type: 'resource',
            resource: {
              uri: 'memory://report.pdf',
              mimeType: 'application/pdf',
              blobRef: { fileEntryId: 'fe-pdf', mimeType: 'application/pdf', bytes: 128 }
            }
          }
        ],
        structuredContent: structuredSentinel
      }
    } as unknown as CherryMessagePart

    const projected = projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID) as unknown as {
      output: Record<string, unknown>
    }
    expect(CallToolResultSchema.safeParse(projected.output).success).toBe(true)
    expect(projected.output).toMatchObject({
      content: [
        {
          type: 'resource_link',
          uri: `cherry-media://tool-result/${encodeURIComponent(TOPIC_ID)}/${MESSAGE_ID}/${TOOL_CALL_ID}/0`,
          name: 'image',
          mimeType: 'image/png'
        },
        {
          type: 'resource_link',
          uri: `cherry-media://tool-result/${encodeURIComponent(TOPIC_ID)}/${MESSAGE_ID}/${TOOL_CALL_ID}/blob/0`,
          name: 'report.pdf',
          mimeType: 'application/pdf'
        }
      ],
      structuredContent: structuredSentinel
    })
  })

  it.each(['image/png', 'image/jpeg'] as const)(
    'projects oversized inline %s Read outputs to compact resource links across stored, agent, and live paths',
    (mimeType) => {
      const largeBase64 = 'A'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1024)
      const output = {
        content: [
          { type: 'image', data: largeBase64, mimeType },
          { type: 'text', text: `[info] Read image file [${mimeType}].` }
        ],
        isError: false
      }
      const part: Extract<CherryMessagePart, { type: 'dynamic-tool' }> = {
        type: 'dynamic-tool',
        state: 'output-available',
        toolName: 'read',
        toolCallId: TOOL_CALL_ID,
        input: { path: '/workspace/sample.img' },
        output
      }
      const expectedUri = `cherry-media://tool-result/${encodeURIComponent(TOPIC_ID)}/${MESSAGE_ID}/${TOOL_CALL_ID}/0`
      const expectedOutput = {
        content: [
          { type: 'resource_link', uri: expectedUri, name: 'image', mimeType },
          { type: 'text', text: `[info] Read image file [${mimeType}].` }
        ],
        isError: false
      }

      const fromPart = projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID) as { output: unknown }
      const fromAgent = projectAgentNonTextPart(TOPIC_ID, {
        type: 'part-put',
        archiveMessageId: MESSAGE_ID,
        partId: 'part-1',
        part
      }).patch.part as { output: unknown }
      const fromChunk = projectStreamChunkForRenderer(chunkWith(output), TOPIC_ID, MESSAGE_ID) as { output: unknown }

      expect(fromPart.output).toEqual(expectedOutput)
      expect(fromChunk.output).toEqual(expectedOutput)
      expect(fromAgent.output).toEqual({
        content: [
          { type: 'resource_link', uri: `${expectedUri}?part=part-1`, name: 'image', mimeType },
          { type: 'text', text: `[info] Read image file [${mimeType}].` }
        ],
        isError: false
      })
      for (const projected of [fromPart.output, fromAgent.output, fromChunk.output]) {
        const serialized = JSON.stringify(projected)
        expect(serialized).not.toContain(largeBase64)
        expect(Buffer.byteLength(serialized)).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)
      }
    }
  )

  it('projects oversized Anthropic source.base64 image outputs to resource links for renderer', () => {
    const largeBase64 = 'B'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1024)
    const part = partWith([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: largeBase64 } },
      { type: 'text', text: 'image caption' }
    ])
    const projected = projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID) as unknown as { output: unknown }
    expect(projected.output).toEqual([
      {
        type: 'resource_link',
        uri: `cherry-media://tool-result/${encodeURIComponent(TOPIC_ID)}/${MESSAGE_ID}/${TOOL_CALL_ID}/0`,
        name: 'image',
        mimeType: 'image/jpeg'
      },
      { type: 'text', text: 'image caption' }
    ])
  })

  it('keeps oversized inline images deferred with hasToolMedia when projecting for storage offload', () => {
    const largeBase64 = 'C'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1024)
    const output = {
      content: [{ type: 'image', data: largeBase64, mimeType: 'image/png' }],
      isError: false
    }
    const projected = projectMessagePartForStorageOffload(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.output).toEqual({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      },
      hasToolMedia: true
    })
  })

  it('defers oversized output with both inline image and oversized text using hasToolMedia', () => {
    const output = {
      content: [
        { type: 'image', data: 'QUJD', mimeType: 'image/png' },
        { type: 'text', text: 'x'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1) }
      ]
    }
    const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(isDeferredToolOutput(projected.output)).toBe(true)
    expect(projected.output).toEqual({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      },
      hasToolMedia: true
    })
  })

  it('does not stamp hasToolMedia on plain oversized text output', () => {
    const projected = projectMessagePartForRenderer(partWith(large), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: unknown
    }
    expect(projected.output).toEqual({
      $deferredToolResult: {
        topicId: TOPIC_ID,
        messageId: MESSAGE_ID,
        toolCallId: TOOL_CALL_ID
      }
    })
    expect(projected.output).not.toHaveProperty('hasToolMedia')
  })

  it('preserves MCP annotations.audience when projecting inline images to tool-result resource links', () => {
    const largeBase64 = 'D'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1024)
    const output = {
      content: [
        {
          type: 'image',
          data: largeBase64,
          mimeType: 'image/png',
          annotations: { audience: ['assistant'] }
        }
      ],
      isError: false
    }
    const projected = projectMessagePartForRenderer(partWith(output), TOPIC_ID, MESSAGE_ID) as unknown as {
      output: { content: Array<Record<string, unknown>> }
    }
    expect(projected.output.content[0]).toMatchObject({
      type: 'resource_link',
      mimeType: 'image/png',
      annotations: { audience: ['assistant'] }
    })
  })
})
