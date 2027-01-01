import { describe, expect, it } from 'vitest'

import { isCommentaryTextPart, readMessagePhase } from '@shared/ai/messagePhase'
import type { CherryMessagePart } from '@shared/data/types/message'

const part = (raw: Record<string, unknown>) => raw as unknown as CherryMessagePart

describe('messagePhase', () => {
  it.each([
    ['codex', { codex: { itemId: 'a', kind: 'agentMessage', phase: 'commentary' } }, 'commentary'],
    ['codex partial', { codex: { itemId: 'a', phase: 'partial_answer' } }, 'partial_answer'],
    ['codex final', { codex: { itemId: 'b', phase: 'final_answer' } }, 'final_answer'],
    ['openai', { openai: { itemId: 'msg_1', phase: 'commentary' } }, 'commentary'],
    ['azure', { azure: { phase: 'final_answer' } }, 'final_answer'],
    ['xai', { xai: { phase: 'commentary' } }, 'commentary'],
    ['cherry', { cherry: { phase: 'commentary' } }, 'commentary'],
    [
      'pi responses signature commentary',
      { pi: { textSignature: JSON.stringify({ v: 1, id: 'msg_1', phase: 'commentary' }) } },
      'commentary'
    ],
    [
      'pi responses signature final',
      { pi: { textSignature: JSON.stringify({ v: 1, id: 'msg_2', phase: 'final_answer' }) } },
      'final_answer'
    ]
  ] as const)('reads phase from %s metadata', (_label, providerMetadata, expected) => {
    const textPart = part({ type: 'text', text: 'Working.', providerMetadata })
    expect(readMessagePhase(textPart)).toBe(expected)
    expect(isCommentaryTextPart(textPart)).toBe(expected === 'commentary')
  })

  it.each([
    ['missing metadata', { type: 'text', text: 'Plain reply' }],
    ['unknown phase string', { type: 'text', text: 'Reply', providerMetadata: { openai: { phase: 'content' } } }],
    ['plain pi textSignature', { type: 'text', text: 'Reply', providerMetadata: { pi: { textSignature: 'msg_1' } } }],
    [
      'malformed json pi textSignature',
      { type: 'text', text: 'Reply', providerMetadata: { pi: { textSignature: '{bad' } } }
    ],
    [
      'wrong version pi textSignature',
      {
        type: 'text',
        text: 'Reply',
        providerMetadata: { pi: { textSignature: JSON.stringify({ v: 2, id: 'msg_1', phase: 'commentary' }) } }
      }
    ],
    ['non-text part', { type: 'reasoning', text: 'Thinking', providerMetadata: { codex: { phase: 'commentary' } } }]
  ] as const)('returns undefined for %s', (_label, raw) => {
    const candidate = part(raw)
    expect(readMessagePhase(candidate)).toBeUndefined()
    expect(isCommentaryTextPart(candidate)).toBe(false)
  })
})
