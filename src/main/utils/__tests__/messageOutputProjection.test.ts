import { CallToolResultSchema } from '@modelcontextprotocol/core'
import type { UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import { MessageProjection } from '@main/ai/messages/MessageProjection'
import { projectStreamMessageForRenderer } from '@main/ai/streamManager/rendererPayload'
import { applyMessageProjectionUpdate, type TopicProjectionState } from '@shared/ai/messageProjection'
import { isDeferredToolOutput, isDeferredToolResultRef } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  computePersistedToolPartDigest,
  DEFER_TOOL_OUTPUT_BYTES,
  projectAgentNonTextPart,
  projectMessagePartsForRenderer,
  projectMessagePartForRenderer,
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

  it.each([
    { type: 'text', text: 'ok' },
    { type: 'image', mimeType: 'image/png', data: 'AQID' }
  ])('keeps inline $type local and strips spoofed media references', (block) => {
    const part = { ...base, toolName: 'mcp_shot', output: { content: [block] } }
    expect(projectMessagePartForRenderer(part, 'topic', MESSAGE_ID)).toBe(part)
    const forged = { topicId: 'other', messageId: 'other', toolCallId: TOOL_CALL_ID }
    const projected = projectMessagePartForRenderer(
      { ...part, resultProviderMetadata: { cherry: { keep: true, projectedToolMediaRef: forged } } },
      'topic',
      MESSAGE_ID
    )
    expect(projected).toEqual({ ...part, resultProviderMetadata: { cherry: { keep: true } } })
  })

  it('identifies duplicate Chat calls by slot and session calls by part ID', () => {
    const first = {
      ...base,
      toolName: 'mcp_shot',
      input: { step: 1 },
      output: { content: [{ type: 'text', text: 'A' }] }
    }
    const second = {
      ...first,
      input: { step: 2 },
      output: {
        content: [
          { type: 'text', text: 'B' },
          { type: 'image_ref', fileEntryId: 'fe-img', mimeType: 'image/png', bytes: 69 }
        ]
      }
    }
    const parts = [first, second]
    const ref = { topicId: 'topic', messageId: MESSAGE_ID, toolCallId: TOOL_CALL_ID }
    const path = 'resultProviderMetadata.cherry.projectedToolMediaRef'
    expect(projectMessagePartsForRenderer(parts, 'topic', MESSAGE_ID)[1]).toHaveProperty(path, {
      ...ref,
      partIndex: 1,
      partDigest: expect.stringMatching(/^[a-f0-9]{32}$/)
    })
    expect(
      projectMessagePartsForRenderer(parts, 'topic', MESSAGE_ID, undefined, { bindChatSlots: false })[1]
    ).toHaveProperty(path, ref)
    expect(isDeferredToolResultRef({ ...ref, partIndex: 1 })).toBe(false)
    expect(isDeferredToolResultRef({ ...ref, partDigest: 'digest' })).toBe(false)
    expect(isDeferredToolResultRef({ ...ref, partIndex: 1, partDigest: '' })).toBe(false)
    expect(projectMessagePartsForRenderer(parts, TOPIC_ID, MESSAGE_ID, ['one', 'two'])[1]).toHaveProperty(path, {
      ...ref,
      topicId: TOPIC_ID,
      partId: 'two'
    })
  })

  it('leaves live Chat results addressable after persistence trims their output', () => {
    const part = { ...base, toolName: 'mcp_shot', output: large }
    const message = projectStreamMessageForRenderer('topic', { id: MESSAGE_ID, role: 'assistant', parts: [part] })
    expect(message.parts[0]).toHaveProperty('output.$deferredToolResult', {
      topicId: 'topic',
      messageId: MESSAGE_ID,
      toolCallId: TOOL_CALL_ID
    })
  })

  it('binds nested inputs independently of JSON object key order', () => {
    const part = { ...base, toolName: 'mcp_shot', input: { args: [{ x: 1, y: 2 }] }, output: large }
    const digest = computePersistedToolPartDigest(part)
    expect(digest).toBeDefined()
    expect(computePersistedToolPartDigest({ ...part, input: { args: [{ y: 2, x: 1 }] } })).toBe(digest)
    expect(computePersistedToolPartDigest({ ...part, input: { args: [{ y: 2, x: 3 }] } })).not.toBe(digest)
  })

  it.each([0, 1])('rebinds stale deferred references from Chat index %i to zero', (partIndex) => {
    const ref = { topicId: 'topic', messageId: MESSAGE_ID, toolCallId: TOOL_CALL_ID }
    const part = {
      ...base,
      toolName: 'mcp_shot',
      output: { $deferredToolResult: { ...ref, partIndex, partDigest: 'stale' } }
    }
    expect(projectMessagePartsForRenderer([part], 'topic', MESSAGE_ID)[0]).toHaveProperty(
      'output.$deferredToolResult',
      { ...ref, partIndex: 0, partDigest: computePersistedToolPartDigest(part) }
    )
  })

  it('removes empty metadata after stripping a forged media reference', () => {
    const part = {
      ...base,
      toolName: 'mcp_shot',
      output: 'ok',
      resultProviderMetadata: { cherry: { projectedToolMediaRef: {} } }
    }
    expect(projectMessagePartForRenderer(part, 'topic', MESSAGE_ID)).toHaveProperty('resultProviderMetadata', undefined)
  })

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
          { type: 'audio_ref', fileEntryId: 'fe-a', mimeType: 'audio/wav', bytes: 12 },
          { type: 'video_ref', fileEntryId: 'fe-v', mimeType: 'video/mp4', bytes: 24 },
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

    const projected = projectMessagePartForRenderer(part, 'topic', MESSAGE_ID) as unknown as {
      output: Record<string, unknown>
    }
    const ref = { topicId: 'topic', messageId: MESSAGE_ID, toolCallId: TOOL_CALL_ID }
    expect(projected).toHaveProperty('resultProviderMetadata.cherry.projectedToolMediaRef', ref)
    const agent = projectMessagePartForRenderer(part, TOPIC_ID, MESSAGE_ID, undefined, 'part')
    expect(agent).toHaveProperty('resultProviderMetadata.cherry.projectedToolMediaRef', {
      ...ref,
      topicId: TOPIC_ID,
      partId: 'part'
    })
    expect(part).not.toHaveProperty('resultProviderMetadata')
    expect(CallToolResultSchema.safeParse(projected.output).success).toBe(true)
    expect(projected.output).toMatchObject({
      content: [
        {
          type: 'resource_link',
          uri: `cherry-media://tool-result/topic/${MESSAGE_ID}/${TOOL_CALL_ID}/0`,
          name: 'image',
          mimeType: 'image/png'
        },
        { type: 'text', text: '[Audio: audio/wav]' },
        { type: 'text', text: '[Video: video/mp4]' },
        {
          type: 'resource',
          resource: { uri: 'memory://report.pdf', mimeType: 'application/pdf', text: '' }
        }
      ],
      structuredContent: structuredSentinel
    })
  })
})
