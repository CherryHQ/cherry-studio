import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  type AgentEvent,
  type AgentProjection,
  agentCursorSchema,
  agentEventBatchSchema,
  createAgentJournalWriter
} from '@cherrystudio/remote-protocol/agent'

const opaqueId = agentCursorSchema.shape.sessionId

import {
  decodeInlineDataUrl,
  describePersistedInteraction,
  projectMessagePart,
  wireToolCallId,
  wireToolPartId
} from '../agentQueries'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('decodeInlineDataUrl', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff])
  const base64 = pngBytes.toString('base64')

  it('decodes lowercase base64 data URLs', () => {
    expect(decodeInlineDataUrl(`data:image/png;base64,${base64}`)).toEqual(new Uint8Array(pngBytes))
  })

  it.each([
    ['uppercase scheme', `DATA:image/png;base64,${base64}`],
    ['mixed-case base64 parameter', `data:image/png;Base64,${base64}`],
    ['uppercase scheme and parameter', `DATA:IMAGE/PNG;charset=utf-8;BASE64,${base64}`]
  ])('decodes mixed-case data URLs same as lowercase (%s)', (_label, url) => {
    expect(decodeInlineDataUrl(url)).toEqual(new Uint8Array(pngBytes))
  })

  it('percent-decodes text payloads under mixed-case schemes', () => {
    expect(decodeInlineDataUrl('DATA:text/plain,Hello%20World')).toEqual(new TextEncoder().encode('Hello World'))
  })

  it('keeps returning undefined for non-data URLs and malformed payloads', () => {
    expect(decodeInlineDataUrl('https://example.test/a.png')).toBeUndefined()
    expect(decodeInlineDataUrl('data:image/png;base64')).toBeUndefined()
    expect(decodeInlineDataUrl('data:text/plain,%E0%A4%A')).toBeUndefined()
    expect(decodeInlineDataUrl(undefined)).toBeUndefined()
  })
})

describe('projectMessagePart for inline file data URLs', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const base64 = pngBytes.toString('base64')

  it.each([`data:image/png;base64,${base64}`, `DATA:image/png;base64,${base64}`, `data:image/png;Base64,${base64}`])(
    'projects %s as a readable inline file with its decoded digest',
    (url) => {
      const [projected] = projectMessagePart({ type: 'file', mediaType: 'image/png', url }, 'message-1:0', 'revision-1')
      expect(projected.part).toEqual({
        partId: 'message-1:0',
        revision: 'revision-1',
        kind: 'file',
        name: 'image.png',
        ref: {
          contentId: 'message-1:0',
          revision: 'revision-1',
          byteLength: String(pngBytes.byteLength),
          mediaType: 'image/png',
          sha256: sha256(pngBytes)
        }
      })
    }
  )
})

function emptyProjectionForJournal(): AgentProjection {
  const sessionId = 'session-1'
  const streamEpoch = 'epoch-1'
  return {
    cursor: { sessionId, streamEpoch, seq: '0' },
    session: {
      sessionId,
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      title: 'Test',
      state: 'idle',
      historyRevision: '1',
      idleRevision: '1',
      updatedAt: '2026-12-29T00:00:00.000Z',
      pendingInteractionCount: 0
    },
    executions: Object.create(null),
    messages: {
      'msg-1': { messageId: 'msg-1', revision: '1', role: 'assistant', partIds: [], status: 'pending' }
    },
    parts: Object.create(null),
    interactions: Object.create(null),
    tombstones: []
  }
}

describe('wireToolCallId and wireToolPartId', () => {
  it('passes valid non-reserved toolCallId values <=256 characters through unchanged', () => {
    const exact256 = 'a'.repeat(256)
    expect(wireToolCallId('x')).toBe('x')
    expect(wireToolCallId('toolu_01ABC')).toBe('toolu_01ABC')
    expect(wireToolCallId(exact256)).toBe(exact256)
  })

  it('deterministically hashes oversized, empty, malformed, and reserved-prefix IDs into opaqueId space', () => {
    const cases = ['', '\uD800', 'tc-sha256:short', 'b'.repeat(257), 'g'.repeat(3811), 't'.repeat(18120)]
    const outputs = cases.map((value) => wireToolCallId(value))
    for (const [index, value] of cases.entries()) {
      const normalized = outputs[index]
      expect(normalized).toMatch(/^tc-sha256:[0-9a-f]{64}$/)
      expect(normalized).toHaveLength(74)
      expect(opaqueId.safeParse(normalized).success).toBe(true)
      expect(wireToolCallId(value)).toBe(normalized)
    }
    expect(new Set(outputs).size).toBe(cases.length)
  })

  it('keeps short tool partIds unchanged and bounds oversized messageId/toolCallId combinations', () => {
    const uuid = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1f009'
    expect(wireToolPartId(uuid, 'toolu_01ABC', 'in')).toBe(`${uuid}:tool:toolu_01ABC:in`)
    expect(wireToolPartId(uuid, 'toolu_01ABC', 'out')).toBe(`${uuid}:tool:toolu_01ABC:out`)

    for (const [messageId, toolCallId] of [
      [uuid, 'a'.repeat(240)],
      [uuid, 'b'.repeat(256)],
      [uuid, 'g'.repeat(3811)],
      [uuid, 't'.repeat(18120)],
      ['m'.repeat(300), 'short-id']
    ] as const) {
      const inId = wireToolPartId(messageId, toolCallId, 'in')
      const outId = wireToolPartId(messageId, toolCallId, 'out')
      expect(opaqueId.safeParse(inId).success).toBe(true)
      expect(opaqueId.safeParse(outId).success).toBe(true)
      expect(inId).not.toBe(outId)
      expect(wireToolPartId(messageId, toolCallId, 'in')).toBe(inId)
      expect(wireToolPartId(messageId, toolCallId, 'out')).toBe(outId)
    }
  })

  it.each([256, 257, 3811, 18120])(
    'projects tool-input, tool-output, and persisted interaction for length %i through schema and journal writer',
    (length) => {
      const rawId = 'c'.repeat(length)
      const expected = wireToolCallId(rawId)
      const projected = projectMessagePart(
        {
          type: 'dynamic-tool',
          toolName: 'search',
          toolCallId: rawId,
          state: 'output-available',
          input: { q: 'hi' },
          output: { ok: true },
          approval: { id: 'ap-1', approved: true }
        },
        'msg-1:0',
        '1'
      )
      expect(projected).toHaveLength(2)
      const [inputPart, outputPart] = projected
      expect(inputPart.part.kind).toBe('tool-input')
      expect(outputPart.part.kind).toBe('tool-output')
      if (inputPart.part.kind === 'tool-input' && outputPart.part.kind === 'tool-output') {
        expect(inputPart.part.toolCallId).toBe(expected)
        expect(outputPart.part.toolCallId).toBe(expected)
      }

      const interaction = describePersistedInteraction(
        'msg-1',
        '1',
        {
          type: 'dynamic-tool',
          toolName: 'search',
          toolCallId: rawId,
          state: 'output-available',
          input: { q: 'hi' },
          output: { ok: true },
          approval: { id: 'ap-1', approved: true }
        },
        'ap-1'
      )
      expect(interaction.summary.toolCallId).toBe(expected)

      const projection = emptyProjectionForJournal()
      const write = createAgentJournalWriter(projection, { sha256 })
      let seq = 0
      let afterPartId: string | null = null
      for (const { part } of projected) {
        const message = projection.messages['msg-1']
        const event: AgentEvent = {
          seq: String(++seq),
          kind: 'part.created',
          payload: {
            messageId: 'msg-1',
            afterPartId,
            messageBaseRevision: message.revision,
            messageRevision: String(seq + 1),
            part
          }
        }
        const batch = {
          subscriptionId: 'journal',
          sessionId: projection.cursor.sessionId,
          streamEpoch: projection.cursor.streamEpoch,
          events: [event]
        }
        expect(agentEventBatchSchema.safeParse(batch).success).toBe(true)
        expect(write(event, {})).toBeUndefined()
        afterPartId = part.partId
      }
    }
  )
})
