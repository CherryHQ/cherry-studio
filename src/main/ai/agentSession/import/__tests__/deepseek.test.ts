import { describe, expect, it } from 'vitest'

import { parseDeepseekConversation } from '../deepseek'
import { conversation, message } from './fixtures'

// These guards prevent dropped branches and an invalid graph reaching persistent history.
describe('DeepSeek v3 message trees', () => {
  it('orders unsorted parents while keeping siblings and the selected nonfinal branch', () => {
    const input = conversation()
    input.messages.reverse()
    const parsed = parseDeepseekConversation(input)
    expect(parsed.messages.map((item) => [item.id, item.parent_id])).toEqual([
      ['1', null],
      ['3', '1'],
      ['2', '1']
    ])
    expect(parsed.current_message_id).toBe('2')
    expect(parsed.messages[0].fragments).toEqual([{ type: 'REQUEST', content: 'Remember the word mango' }])
  })
  it.each([
    [message(1, null, 'USER', ''), message(1, null, 'ASSISTANT', '')],
    [message(2, 99, 'USER', '')],
    [message(1, 2, 'USER', ''), message(2, 1, 'ASSISTANT', '')]
  ])('rejects duplicates, missing parents, and cycles', (...messages) => {
    expect(() => parseDeepseekConversation({ ...conversation(), messages })).toThrow()
  })
  it('does not discard empty, interrupted, or reasoning-only messages', () => {
    const input = conversation()
    input.messages[1] = {
      ...input.messages[1],
      status: 'TIMEOUT',
      fragments: [{ type: 'THINK', content: 'Partial thought', elapsed_secs: null }]
    }
    input.messages.push(message(4, 2, 'USER', ''))
    const parsed = parseDeepseekConversation(input)
    expect(parsed.messages).toHaveLength(4)
    expect(parsed.messages[1].status).toBe('TIMEOUT')
    expect(parsed.messages[1].fragments).toEqual(input.messages[1].fragments)
  })
  it('accepts an untitled empty conversation', () => {
    expect(
      parseDeepseekConversation({ ...conversation(), title: null, messages: [], current_message_id: null })
    ).toMatchObject({ title: null, messages: [] })
  })
  it('rejects an unavailable selected message but keeps unknown fragments as inert history', () => {
    expect(() => parseDeepseekConversation({ ...conversation(), current_message_id: '99' })).toThrow()
    expect(() =>
      parseDeepseekConversation({ ...conversation(), current_message_id: 99 as unknown as string })
    ).toThrow()
    const parsed = parseDeepseekConversation({
      ...conversation(),
      messages: [{ ...message(2, null, 'USER', ''), fragments: [{ type: 'FUTURE' }] }]
    })
    expect(parsed.messages[0].fragments).toEqual([{ type: 'FUTURE' }])
  })
  it('coerces string ids, lowercase roles, numeric timestamps and tolerant fields', () => {
    const parsed = parseDeepseekConversation({
      id: 'sample',
      title: undefined,
      current_message_id: 2,
      inserted_at: 1767225600000,
      updated_at: '2026-01-02T00:00:00Z',
      messages: [
        {
          id: 1,
          parent_id: null,
          role: 'user',
          status: 'finished',
          inserted_at: 1767225600,
          fragments: [{ type: 'REQUEST', content: 'hi' }]
        },
        {
          id: '2',
          parent_id: '1',
          role: 'ASSISTANT',
          status: 'TIMEOUT',
          inserted_at: '2026-01-01T00:00:01Z',
          fragments: [{ type: 'THINK', content: 'hmm' }]
        }
      ]
    })
    expect(parsed.messages.map((item) => [item.id, item.parent_id])).toEqual([
      ['1', null],
      ['2', '1']
    ])
    expect(parsed.current_message_id).toBe('2')
    expect(parsed.messages[0].role).toBe('USER')
  })
  it('rejects object-valued ids instead of fabricating message links', () => {
    const base = conversation()
    expect(() =>
      parseDeepseekConversation({
        ...base,
        messages: [
          { ...message(1, null, 'USER', 'hi'), id: { value: 1 } as unknown as string },
          { ...message(2, 1, 'ASSISTANT', 'ok'), parent_id: { value: 1 } as unknown as string }
        ]
      })
    ).toThrow()
    expect(() =>
      parseDeepseekConversation({
        ...base,
        messages: [
          { ...message(1, null, 'USER', 'hi'), id: { value: 1 } as unknown as string },
          { ...message(2, null, 'ASSISTANT', 'ok'), parent_id: { value: 2 } as unknown as string }
        ]
      })
    ).toThrow()
  })
  it('maps malformed known fragments to inert UNKNOWN without aborting', () => {
    const parsed = parseDeepseekConversation({
      ...conversation(),
      current_message_id: '1',
      messages: [
        {
          ...message(1, null, 'USER', 'hi'),
          fragments: [
            { type: 'FILE', files: [null] },
            { type: 'TOOL_SEARCH', results: ['bad'] },
            { type: 'FILE', files: 'corrupt' },
            { type: 'TOOL_SEARCH', queries: 'corrupt', results: 'corrupt' },
            { type: 'TOOL_IMAGE_SEARCH', results: 'corrupt' },
            // Non-string text content must not become visible "[object Object]".
            { type: 'REQUEST', content: { text: 'hello' } },
            { type: 'RESPONSE', content: ['hello'] },
            { type: 'THINK', content: { text: 'secret' } },
            { type: 'THINK', content: 123 },
            // Missing/null/wrongly-typed tool status must not invent FINISHED.
            { type: 'TOOL_SEARCH', queries: ['q'], results: [] },
            { type: 'TOOL_OPEN', url: 'https://example.com', status: null },
            { type: 'TOOL_IMAGE_SEARCH', results: [], status: 123 },
            { type: 'TOOL_SEARCH', queries: [{ bad: 1 }], results: [], status: 'FINISHED' },
            {
              type: 'TOOL_SEARCH',
              queries: ['q'],
              results: [{ url: 'https://example.com', title: { bad: 1 } }],
              status: 'FINISHED'
            },
            {
              type: 'FILE',
              files: [{ id: 'f', file_name: { bad: 1 }, file_size: 1, export_path: null, is_image: false }]
            },
            // Object-valued site_name must not stringify to "[object Object]".
            {
              type: 'TOOL_SEARCH',
              queries: ['q'],
              results: [{ url: 'https://example.com', site_name: { bad: 1 } }],
              status: 'FINISHED'
            },
            { type: 'TOOL_OPEN', url: 'https://example.com', site_name: ['bad'], status: 'FINISHED' }
          ]
        }
      ]
    })
    expect(parsed.messages).toHaveLength(1)
    expect(parsed.messages[0].fragments).toEqual([
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'FILE' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'FILE' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_IMAGE_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'REQUEST' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'RESPONSE' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'THINK' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'THINK' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_OPEN' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_IMAGE_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'FILE' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_SEARCH' }),
      expect.objectContaining({ type: 'UNKNOWN', originalType: 'TOOL_OPEN' })
    ])
    // No malformed fragment keeps an executable/visible type or stringified content.
    expect(parsed.messages[0].fragments.every((part) => part.type === 'UNKNOWN')).toBe(true)
    expect(JSON.stringify(parsed.messages[0].fragments)).not.toContain('[object Object]')
  })
  it('degrades non-string message status to INCOMPLETE instead of stringifying it', () => {
    for (const status of [{ code: 1 }, ['bad'], 123, true]) {
      const parsed = parseDeepseekConversation({
        ...conversation(),
        current_message_id: '1',
        messages: [{ ...message(1, null, 'ASSISTANT', 'hi'), status: status as unknown as string }]
      })
      expect(parsed.messages[0].status).toBe('INCOMPLETE')
      expect(JSON.stringify(parsed.messages[0])).not.toContain('[OBJECT OBJECT]')
    }
    const parsed = parseDeepseekConversation({
      ...conversation(),
      current_message_id: '1',
      messages: [{ ...message(1, null, 'ASSISTANT', 'hi'), status: 'finished' }]
    })
    expect(parsed.messages[0].status).toBe('FINISHED')
  })
  it('does not fabricate THINK elapsed time from null or empty values', () => {
    const parsed = parseDeepseekConversation({
      ...conversation(),
      current_message_id: '1',
      messages: [
        {
          ...message(1, null, 'ASSISTANT', 'hi'),
          fragments: [
            { type: 'THINK', content: 'a', elapsed_secs: null },
            { type: 'THINK', content: 'b', elapsed_secs: '' },
            { type: 'THINK', content: 'c', elapsed_secs: '  ' },
            { type: 'THINK', content: 'd', elapsed_secs: true },
            { type: 'THINK', content: 'e', elapsed_secs: [] },
            { type: 'THINK', content: 'f', elapsed_secs: '1.5' },
            { type: 'THINK', content: 'g', elapsed_secs: 0 }
          ]
        }
      ]
    })
    expect(parsed.messages[0].fragments).toEqual([
      { type: 'THINK', content: 'a', elapsed_secs: null },
      { type: 'THINK', content: 'b', elapsed_secs: null },
      { type: 'THINK', content: 'c', elapsed_secs: null },
      { type: 'THINK', content: 'd', elapsed_secs: null },
      { type: 'THINK', content: 'e', elapsed_secs: null },
      { type: 'THINK', content: 'f', elapsed_secs: 1.5 },
      { type: 'THINK', content: 'g', elapsed_secs: 0 }
    ])
  })
  it('keeps missing array fields as valid empty fragments when status is reported', () => {
    const parsed = parseDeepseekConversation({
      ...conversation(),
      current_message_id: '1',
      messages: [
        {
          ...message(1, null, 'USER', 'hi'),
          fragments: [
            { type: 'FILE' },
            { type: 'TOOL_SEARCH', status: 'FINISHED' },
            { type: 'TOOL_IMAGE_SEARCH', status: 'FINISHED' },
            // Missing/nullish text content still defaults to empty string content.
            { type: 'REQUEST' },
            { type: 'THINK', content: null, elapsed_secs: null }
          ]
        }
      ]
    })
    expect(parsed.messages[0].fragments).toEqual([
      expect.objectContaining({ type: 'FILE', files: [] }),
      expect.objectContaining({ type: 'TOOL_SEARCH', queries: [], results: [], status: 'FINISHED' }),
      expect.objectContaining({ type: 'TOOL_IMAGE_SEARCH', results: [], status: 'FINISHED' }),
      expect.objectContaining({ type: 'REQUEST', content: '' }),
      expect.objectContaining({ type: 'THINK', content: '', elapsed_secs: null })
    ])
  })
})
