import type { UIMessageChunk } from 'ai'
import { describe, expect, it } from 'vitest'

import { mergeDeltaPayload, splitDeltaPayload } from '../buildCompactReplay'

describe('mergeDeltaPayload segmentation', () => {
  it('refuses a merge that would exceed maxDeltaBytes so ingest starts a new segment', () => {
    const tail = { topicId: 't', chunk: { type: 'text-delta', id: 'p1', delta: 'abcd' } as UIMessageChunk }
    const incoming = { topicId: 't', chunk: { type: 'text-delta', id: 'p1', delta: 'ef' } as UIMessageChunk }

    expect(mergeDeltaPayload(tail, incoming, 5)).toBeUndefined()
    expect(mergeDeltaPayload(tail, incoming, 6)).toMatchObject({ chunk: { delta: 'abcdef' } })
    expect(mergeDeltaPayload(tail, incoming)).toMatchObject({ chunk: { delta: 'abcdef' } })
  })

  it('measures the merge ceiling in UTF-8 bytes', () => {
    const tail = { topicId: 't', chunk: { type: 'text-delta', id: 'p1', delta: '中' } as UIMessageChunk }
    const incoming = { topicId: 't', chunk: { type: 'text-delta', id: 'p1', delta: 'a' } as UIMessageChunk }

    expect(mergeDeltaPayload(tail, incoming, 3)).toBeUndefined()
    expect(mergeDeltaPayload(tail, incoming, 4)).toMatchObject({ chunk: { delta: '中a' } })
  })

  it('caps tool-input-delta merges the same way', () => {
    const tail = {
      topicId: 't',
      chunk: { type: 'tool-input-delta', toolCallId: 'tc1', inputTextDelta: '{"q"' } as UIMessageChunk
    }
    const incoming = {
      topicId: 't',
      chunk: { type: 'tool-input-delta', toolCallId: 'tc1', inputTextDelta: ':1}' } as UIMessageChunk
    }

    expect(mergeDeltaPayload(tail, incoming, 6)).toBeUndefined()
    expect(mergeDeltaPayload(tail, incoming, 7)).toMatchObject({ chunk: { inputTextDelta: '{"q":1}' } })
  })

  it('splits one oversized incoming delta without breaking Unicode code points', () => {
    const payload = {
      topicId: 't',
      chunk: { type: 'text-delta', id: 'p1', delta: 'a🙂bc' } as UIMessageChunk
    }

    expect(splitDeltaPayload(payload, 4).map(({ chunk }) => ('delta' in chunk ? chunk.delta : undefined))).toEqual([
      'a',
      '🙂',
      'bc'
    ])
  })
})
