import { describe, expect, it } from 'vitest'

import type { CherryMessagePart, Message } from '@shared/data/types/message'

import { omitEmptyPausedTurns } from '../emptyPausedTurns'

function message(
  id: string,
  role: Message['role'],
  status: Message['status'] = 'success',
  parts: CherryMessagePart[] = []
) {
  return { id, role, status, data: { parts } }
}

const question = message('stopped-question', 'user', 'success', [{ type: 'text', text: 'Describe twenty stops.' }])
const greeting = message('greeting', 'user', 'success', [{ type: 'text', text: 'Say hello.' }])

describe('omitEmptyPausedTurns', () => {
  it('omits repeated unanswered stopped turns while preserving completed history and the current request', () => {
    const completed = [
      message('earlier-question', 'user', 'success', [{ type: 'text', text: 'Remember my name.' }]),
      message('earlier-answer', 'assistant', 'success', [{ type: 'text', text: 'I will.' }])
    ]
    const history = [
      ...completed,
      question,
      message('stopped-answer', 'assistant', 'paused'),
      message('second-stopped-question', 'user'),
      message('second-stopped-answer', 'assistant', 'paused', [
        { type: 'step-start' },
        { type: 'text', text: '  ' },
        { type: 'reasoning', text: '' }
      ]),
      greeting
    ]

    expect(omitEmptyPausedTurns(history).map((entry) => entry.id)).toEqual([
      'earlier-question',
      'earlier-answer',
      'greeting'
    ])
    expect(history).toHaveLength(7)
  })

  it('ignores an automatic compression warning only when the paused turn has no other output', () => {
    const warning: CherryMessagePart = {
      type: 'data-compaction-anchor',
      data: { phase: 'in-loop', status: 'failed', reason: 'summary-failed' }
    }
    const paused = message('answer', 'assistant', 'paused', [warning])
    expect(omitEmptyPausedTurns([question, paused, greeting])).toEqual([greeting])

    const partial = message('partial', 'assistant', 'paused', [warning, { type: 'text', text: 'First stop' }])
    const history = [question, partial, greeting]
    expect(omitEmptyPausedTurns(history)).toEqual(history)
  })

  it.each<CherryMessagePart[]>([
    [{ type: 'text', text: 'Partial trip answer' }],
    [{ type: 'reasoning', text: 'Planning the response' }],
    [{ type: 'file', mediaType: 'image/png', url: 'file://answer.png' }],
    [
      {
        type: 'dynamic-tool',
        toolName: 'read_file',
        toolCallId: 'read-1',
        state: 'output-available',
        input: {},
        output: 'previous result'
      }
    ],
    [{ type: 'reasoning', text: '', providerMetadata: { anthropic: { signature: 'replay-state' } } }]
  ])('preserves stopped turns that carry partial output or provider replay state (%j)', (...parts) => {
    const history = [question, message('partial-answer', 'assistant', 'paused', parts), greeting]
    expect(omitEmptyPausedTurns(history)).toEqual(history)
  })

  it.each(['success', 'error', 'pending'] as const)('preserves %s turns even when their answer is empty', (status) => {
    const history = [question, message('answer', 'assistant', status), greeting]
    expect(omitEmptyPausedTurns(history)).toEqual(history)
  })

  it('keeps a multimodal question when another assistant in the same turn has answered', () => {
    const history = [
      message('image-question', 'user', 'success', [{ type: 'file', mediaType: 'image/png', url: 'file://input.png' }]),
      message('stopped-model', 'assistant', 'paused'),
      message('answered-model', 'assistant', 'success', [{ type: 'text', text: 'An image of a road.' }]),
      greeting
    ]
    expect(omitEmptyPausedTurns(history)).toEqual(history)
  })

  it('keeps an empty stopped turn until a new user request arrives', () => {
    const history = [question, message('stopped-answer', 'assistant', 'paused')]
    expect(omitEmptyPausedTurns(history)).toEqual(history)
  })
})
