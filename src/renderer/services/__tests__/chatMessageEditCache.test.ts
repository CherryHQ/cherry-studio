import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  type ChatMessageEditDraftCache,
  clearChatMessageEditDraft,
  clearChatMessageEditDraftForMessages,
  clearChatMessageEditDrafts,
  getChatMessageEditDraftCacheKey,
  readChatMessageEditDraft,
  subscribeChatMessageEditDraft,
  writeChatMessageEditDraft
} from '../chatMessageEditCache'

const filePart: Extract<CherryMessagePart, { type: 'file' }> = {
  type: 'file',
  url: 'file:///tmp/report.pdf',
  mediaType: 'application/pdf',
  filename: 'report.pdf'
}

const sampleDraft: ChatMessageEditDraftCache = {
  message: { id: 'message-1', topicId: 'topic-a', role: 'user' },
  parts: [{ type: 'text', text: 'original prompt' }, filePart],
  text: 'edited prompt',
  tokens: [{ id: 'file:source-1', kind: 'file', label: 'report.pdf', index: 0, textOffset: 0 }],
  files: [
    {
      fileTokenSourceId: 'source-1',
      name: 'report.pdf',
      origin_name: 'report.pdf',
      ext: '.pdf',
      size: 128,
      type: 'document',
      previewUrl: 'file:///tmp/report.pdf'
    }
  ],
  knowledgeBaseIds: ['kb-1'],
  reasoningText: 'revised thinking',
  originalFilePartsByTokenId: { 'file:source-1': filePart }
}

describe('chatMessageEditCache', () => {
  beforeEach(() => {
    MockCacheUtils.resetMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns null for missing or malformed cache entries', () => {
    expect(readChatMessageEditDraft('topic-a')).toBeNull()
    expect(readChatMessageEditDraft('')).toBeNull()

    cacheService.set(getChatMessageEditDraftCacheKey('topic-a'), {
      text: 'ordinary draft shape',
      tokens: [],
      files: [],
      knowledgeBaseIds: []
    } as unknown as ChatMessageEditDraftCache)
    expect(readChatMessageEditDraft('topic-a')).toBeNull()

    cacheService.set(getChatMessageEditDraftCacheKey('topic-a'), {
      message: { id: 'm1', topicId: 'topic-a', role: 'invalid-role' },
      parts: []
    } as unknown as ChatMessageEditDraftCache)
    expect(readChatMessageEditDraft('topic-a')).toBeNull()
  })

  it('round-trips a full message edit draft without sharing mutable array/record references', () => {
    const draft: ChatMessageEditDraftCache = {
      ...sampleDraft,
      parts: [...sampleDraft.parts],
      tokens: [...sampleDraft.tokens],
      files: [...sampleDraft.files],
      knowledgeBaseIds: [...sampleDraft.knowledgeBaseIds],
      originalFilePartsByTokenId: { ...sampleDraft.originalFilePartsByTokenId }
    }

    writeChatMessageEditDraft('topic-a', draft)
    draft.knowledgeBaseIds.push('kb-mutated')
    draft.originalFilePartsByTokenId!['file:other'] = filePart

    expect(readChatMessageEditDraft('topic-a')).toEqual(sampleDraft)
  })

  it('clears drafts by topic id and notifies subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeChatMessageEditDraft('topic-a', listener)
    try {
      writeChatMessageEditDraft('topic-a', sampleDraft)
      writeChatMessageEditDraft('topic-b', {
        ...sampleDraft,
        message: { id: 'message-2', topicId: 'topic-b', role: 'user' }
      })
      expect(listener).toHaveBeenCalledTimes(1)

      clearChatMessageEditDraft('topic-a')
      expect(readChatMessageEditDraft('topic-a')).toBeNull()
      expect(readChatMessageEditDraft('topic-b')).not.toBeNull()
      expect(listener).toHaveBeenCalledTimes(2)

      clearChatMessageEditDrafts(['topic-b'])
      expect(readChatMessageEditDraft('topic-b')).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('clears a topic edit draft only when one of the deleted message ids matches the target message', () => {
    writeChatMessageEditDraft('topic-a', sampleDraft)

    clearChatMessageEditDraftForMessages('topic-a', ['other-message-1', 'other-message-2'])
    expect(readChatMessageEditDraft('topic-a')).toEqual(sampleDraft)

    clearChatMessageEditDraftForMessages('topic-a', ['other-message-1', 'message-1'])
    expect(readChatMessageEditDraft('topic-a')).toBeNull()
  })

  it('expires cached message edit drafts after the 24h TTL', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    writeChatMessageEditDraft('topic-a', sampleDraft)
    expect(readChatMessageEditDraft('topic-a')).toEqual(sampleDraft)

    now.mockReturnValue(1_000 + 25 * 60 * 60 * 1000)
    expect(readChatMessageEditDraft('topic-a')).toBeNull()
  })
})
