import { describe, expect, it } from 'vitest'

import { findTextMatches } from '@renderer/utils/contentSearch'
import type { CherryMessagePart } from '@shared/data/types/message'

import type { MessageListItem } from '../../types'
import { computeMessageSearchMatches } from '../messageSearch'

const textPart = (text: string): CherryMessagePart => ({ type: 'text', text })
const toolPart = (): CherryMessagePart =>
  ({ type: 'dynamic-tool', toolCallId: 'read', toolName: 'Read', state: 'output-available' }) as CherryMessagePart

const message = (
  id: string,
  role: MessageListItem['role'],
  status: MessageListItem['status'] = 'success'
): MessageListItem => ({ id, role, status, topicId: 'topic-1', createdAt: '2026-01-01T00:00:00.000Z' })

const DEFAULT_OPTIONS = {
  caseSensitive: false,
  wholeWord: false,
  includeUser: false,
  renderUserTextAsMarkdown: false
}

describe('findTextMatches', () => {
  it('escapes regex metacharacters', () => {
    expect(findTextMatches('xx a+b(c) yy', 'a+b(c)', DEFAULT_OPTIONS)).toHaveLength(1)
    expect(findTextMatches('aab', 'a+b(c)', DEFAULT_OPTIONS)).toEqual([])
  })

  it('is case-insensitive by default', () => {
    expect(findTextMatches('says hello', 'Hello', DEFAULT_OPTIONS)).toHaveLength(1)
  })

  it('honors case sensitivity for English queries containing numbers', () => {
    const options = { caseSensitive: true, wholeWord: false }
    expect(findTextMatches('uses api2', 'API2', options)).toEqual([])
    expect(findTextMatches('uses API2', 'API2', options)).toHaveLength(1)
  })

  it('matches whole English words only when requested', () => {
    const options = { caseSensitive: false, wholeWord: true }
    expect(findTextMatches('a cat sat', 'cat', options)).toHaveLength(1)
    expect(findTextMatches('concatenate', 'cat', options)).toEqual([])
  })

  it('uses Chinese word boundaries for whole-word matching', () => {
    const options = { caseSensitive: false, wholeWord: true }
    expect(findTextMatches('你好世界，你好！', '你好', options)).toEqual([
      { start: 0, end: 2 },
      { start: 5, end: 7 }
    ])
    expect(findTextMatches('你好世界', '好世', options)).toEqual([])
  })
})

describe('computeMessageSearchMatches', () => {
  it('matches assistant result parts in display order with stable original part ids', () => {
    const messages = [{ ...message('a1', 'assistant'), partIds: ['p1', 'p2'] }]
    const parts = {
      a1: [textPart('First apple.'), textPart('Second apple.')]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      { type: 'text', key: 'p1:0', messageId: 'a1', partId: 'p1', role: 'assistant', occurrence: 0 },
      { type: 'text', key: 'p2:0', messageId: 'a1', partId: 'p2', role: 'assistant', occurrence: 0 }
    ])
  })

  it('excludes completed process text before a tool and searches only the final result', () => {
    const messages = [message('a1', 'assistant')]
    const parts = {
      a1: [textPart('history apple'), toolPart(), textPart('final apple')]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      { type: 'text', key: 'a1-part-2:0', messageId: 'a1', partId: 'a1-part-2', role: 'assistant', occurrence: 0 }
    ])
  })

  it('searches final answer text preceding a trailing completed tool', () => {
    const messages = [message('a1', 'assistant')]
    const parts = {
      a1: [textPart('history apple'), toolPart(), textPart('answer apple'), toolPart()]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      { type: 'text', key: 'a1-part-2:0', messageId: 'a1', partId: 'a1-part-2', role: 'assistant', occurrence: 0 }
    ])
  })

  it('searches commentary-tagged final answer text when no other non-commentary answer is visible', () => {
    const commentaryPart: CherryMessagePart = {
      type: 'text',
      text: 'commentary apple',
      providerMetadata: { openai: { phase: 'commentary' } }
    }
    const messages = [message('a1', 'assistant')]
    const parts = {
      a1: [textPart('history apple'), toolPart(), commentaryPart]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      { type: 'text', key: 'a1-part-2:0', messageId: 'a1', partId: 'a1-part-2', role: 'assistant', occurrence: 0 }
    ])
  })

  it('does not search mid-turn text before a trailing tool for paused replies or pre-steer slices', () => {
    const paused = message('a1', 'assistant', 'paused')
    const preSteer = { ...message('a2', 'assistant', 'success'), isRunBoundary: false }
    const parts = {
      a1: [textPart('history apple'), toolPart(), textPart('mid-turn apple'), toolPart()],
      a2: [textPart('history apple'), toolPart(), textPart('mid-turn apple'), toolPart()]
    }

    expect(computeMessageSearchMatches([paused, preSteer], parts, 'apple', DEFAULT_OPTIONS)).toEqual([])
  })

  it('searches intermediate assistant text kept in the response lane', () => {
    const messages = [message('a1', 'assistant')]
    const parts = {
      a1: [textPart('first apple'), toolPart(), textPart('second apple'), toolPart(), textPart('final apple')]
    }

    expect(
      computeMessageSearchMatches(messages, parts, 'apple', {
        ...DEFAULT_OPTIONS,
        keepIntermediateAssistantText: true
      })
    ).toEqual([
      { type: 'text', key: 'a1-part-0:0', messageId: 'a1', partId: 'a1-part-0', role: 'assistant', occurrence: 0 },
      { type: 'text', key: 'a1-part-2:0', messageId: 'a1', partId: 'a1-part-2', role: 'assistant', occurrence: 0 },
      { type: 'text', key: 'a1-part-4:0', messageId: 'a1', partId: 'a1-part-4', role: 'assistant', occurrence: 0 }
    ])
  })

  it('keeps intermediate assistant text out of search when the switch is off or absent', () => {
    const messages = [message('a1', 'assistant')]
    const parts = {
      a1: [textPart('first apple'), toolPart(), textPart('second apple'), toolPart(), textPart('final apple')]
    }
    const expected = [
      { type: 'text', key: 'a1-part-4:0', messageId: 'a1', partId: 'a1-part-4', role: 'assistant', occurrence: 0 }
    ]

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual(expected)
    expect(
      computeMessageSearchMatches(messages, parts, 'apple', {
        ...DEFAULT_OPTIONS,
        keepIntermediateAssistantText: false
      })
    ).toEqual(expected)
  })

  it('excludes pending assistant messages until streaming completes', () => {
    const messages = [message('a1', 'assistant', 'pending')]
    const parts = {
      a1: [textPart('history apple'), toolPart(), textPart('streaming apple')]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([])
  })

  it('uses the existing plain-text Markdown utility for coarse matching', () => {
    const messages = [message('a1', 'assistant')]
    const parts = { a1: [textPart('[foo](https://foo.example)')] }

    expect(computeMessageSearchMatches(messages, parts, 'foo', DEFAULT_OPTIONS)).toHaveLength(1)
    expect(computeMessageSearchMatches(messages, parts, 'foo.example', DEFAULT_OPTIONS)).toEqual([])
  })

  it('counts literal break tags in code and escaped text alongside a rendered break', () => {
    const messages = [message('a1', 'assistant')]
    const source = ['**Re**ady<BR />Ready', '`<br>` and \\<br>', '~~~html', '<br>', '~~~'].join('\n\n')
    const parts = { a1: [textPart(source)] }
    expect(computeMessageSearchMatches(messages, parts, 'Ready', { ...DEFAULT_OPTIONS, wholeWord: true })).toHaveLength(
      2
    )
    expect(computeMessageSearchMatches(messages, parts, '<br>', DEFAULT_OPTIONS)).toHaveLength(3)
  })

  it('includes full user text only when requested and preserves plain-text rendering semantics', () => {
    const messages = [message('u1', 'user')]
    const parts = { u1: [textPart('preview\nline 2\nline 3\nline 4\nline 5\nhidden apple')] }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([])
    expect(computeMessageSearchMatches(messages, parts, 'apple', { ...DEFAULT_OPTIONS, includeUser: true })).toEqual([
      { type: 'text', key: 'u1-part-0:0', messageId: 'u1', partId: 'u1-part-0', role: 'user', occurrence: 0 }
    ])
  })

  it('excludes nested tool text without shifting original part ids', () => {
    const nestedToolText = {
      type: 'text',
      text: 'hidden apple',
      providerMetadata: { 'claude-code': { parentToolCallId: 'parent' } }
    } as CherryMessagePart
    const messages = [message('a1', 'assistant')]
    const parts = { a1: [nestedToolText, textPart('visible apple')] }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      { type: 'text', key: 'a1-part-1:0', messageId: 'a1', partId: 'a1-part-1', role: 'assistant', occurrence: 0 }
    ])
  })

  it('returns one component-level result for a multi-model group', () => {
    const messages = [
      { ...message('a1', 'assistant'), parentId: 'u1' },
      { ...message('a2', 'assistant'), parentId: 'u1' }
    ]
    const parts = {
      a1: [textPart('apple apple')],
      a2: [textPart('another apple')]
    }

    expect(computeMessageSearchMatches(messages, parts, 'apple', DEFAULT_OPTIONS)).toEqual([
      {
        type: 'message-group',
        key: 'message-group:assistantu1',
        messageId: 'a1',
        role: 'assistant'
      }
    ])
  })

  it('excludes live message ids without removing completed history results', () => {
    const history = message('a1', 'assistant')
    const live = message('a2', 'assistant')
    const parts = {
      a1: [textPart('history apple')],
      a2: [textPart('live apple')]
    }

    expect(
      computeMessageSearchMatches([history, live], parts, 'apple', {
        ...DEFAULT_OPTIONS,
        excludedMessageIds: new Set([live.id])
      })
    ).toEqual([
      { type: 'text', key: 'a1-part-0:0', messageId: 'a1', partId: 'a1-part-0', role: 'assistant', occurrence: 0 }
    ])
  })

  it('returns no matches for blank queries', () => {
    expect(
      computeMessageSearchMatches([message('a1', 'assistant')], { a1: [textPart('apple')] }, '   ', DEFAULT_OPTIONS)
    ).toEqual([])
  })
})
