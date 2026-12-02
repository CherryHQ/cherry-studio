import { describe, expect, it } from 'vitest'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { LocalInvariantError } from '@data/services/LocalInvariantError'
import { asAgentReplyId, asMessagePartId, asToolCallId, MessagePartBody } from '@data/services/MessagePartBody'
import type { MessagePartId, ReadonlyMessagePartBody } from '@shared/data/types/messagePartBody'

describe('MessagePartBody', () => {
  it('rejects duplicate part IDs by default with LocalInvariantError', () => {
    const id = asMessagePartId('dup-id')
    let caught: unknown
    try {
      MessagePartBody.fromEntries(
        [
          [id, { payload: { type: 'text', text: 'first' }, pos: 1 }],
          [id, { payload: { type: 'text', text: 'second' }, pos: 2 }]
        ],
        { sessionId: 'sess-1', messageId: 'msg-1' }
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LocalInvariantError)
    const err = caught as LocalInvariantError
    expect(err.errorSource).toBe('local')
    expect(err.kind).toBe('duplicate-part-id')
    expect(err.message).toContain('Agent session message part IDs must be unique')
    expect(err.message).toContain('sess-1')
    expect(err.message).toContain('msg-1')
    expect(err.message).toContain('dup-id')
  })

  it('supports keep-first deduplication when explicitly requested', () => {
    const first = asMessagePartId('p1')
    const second = asMessagePartId('p2')
    const body = MessagePartBody.fromEntries(
      [
        [first, { payload: { type: 'text', text: 'kept' }, pos: 1 }],
        [first, { payload: { type: 'text', text: 'dropped' }, pos: 2 }],
        [second, { payload: { type: 'text', text: 'second' }, pos: 3 }]
      ],
      { onDuplicate: 'keep-first' }
    )
    expect(body.partIds()).toEqual([first, second])
    expect(body.parts()).toEqual([
      { type: 'text', text: 'kept' },
      { type: 'text', text: 'second' }
    ])
    expect(body.positions()).toEqual(
      new Map([
        [first, 1],
        [second, 3]
      ])
    )
  })

  it('rejects mismatched parallel parts and partIds', () => {
    expect(() =>
      MessagePartBody.fromParallel([{ type: 'text', text: 'only-one' }], ['p1', 'p2'], undefined, {
        sessionId: 'sess-1',
        messageId: 'msg-1'
      })
    ).toThrow(LocalInvariantError)
  })

  it('appends only absent part IDs via appendIfAbsent and preserves IDs/positions on mapParts', () => {
    const p1 = asMessagePartId('p1')
    const p2 = asMessagePartId('p2')
    const initial = MessagePartBody.fromEntries([[p1, { payload: { type: 'text', text: 'one' }, pos: 4 }]])
    const merged = initial.appendIfAbsent([
      [p1, { payload: { type: 'text', text: 'stale-duplicate' }, pos: 9 }],
      [p2, { payload: { type: 'text', text: 'two' }, pos: null }]
    ])
    expect(merged.partIds()).toEqual([p1, p2])
    expect(merged.parts()).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' }
    ])
    const mapped = merged.mapParts((part, _id, index) => ({
      ...part,
      text: `${index}:${(part as { text: string }).text}`
    }))
    expect(mapped.partIds()).toEqual([p1, p2])
    expect(mapped.positions()).toEqual(new Map([[p1, 4]]))
    expect(mapped.parts()).toEqual([
      { type: 'text', text: '0:one' },
      { type: 'text', text: '1:two' }
    ])
  })

  it('prevents unbranded IDs, fake contract literals, and loose parallel partIds at compile time', () => {
    const compileTimeAssertions = () => {
      // @ts-expect-error raw string cannot be assigned to MessagePartId
      const rawAsPartId: MessagePartId = 'raw-id'
      // @ts-expect-error ToolCallId cannot be assigned to MessagePartId
      const toolAsPartId: MessagePartId = asToolCallId('call_0')
      // @ts-expect-error AgentReplyId cannot be assigned to MessagePartId
      const replyAsPartId: MessagePartId = asAgentReplyId('reply-1')

      // @ts-expect-error plain object literals cannot satisfy branded ReadonlyMessagePartBody
      const fakeBody: ReadonlyMessagePartBody = {
        size: 0,
        has: () => false,
        get: () => undefined,
        partIds: () => [],
        parts: () => [],
        positions: () => new Map(),
        [Symbol.iterator]: () => [].values()
      }

      replaceAgentSessionMessagePartsTx(null as never, {
        sessionId: 's',
        messageId: 'm',
        parts: [],
        // @ts-expect-error loose partIds cannot be passed alongside parts
        partIds: ['p1'],
        timestampMs: 1
      })

      agentSessionMessageService.replaceMessageParts(
        's',
        'm',
        [],
        undefined,
        // @ts-expect-error loose 5th partIds argument is rejected at compile time
        ['p1']
      )

      void [rawAsPartId, toolAsPartId, replyAsPartId, fakeBody]
    }

    expect(typeof compileTimeAssertions).toBe('function')
  })
})
