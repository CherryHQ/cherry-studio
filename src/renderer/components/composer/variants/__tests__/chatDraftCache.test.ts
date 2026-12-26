import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'

import type { ComposerSerializedToken } from '../../tokens'
import {
  type ChatComposerDraftCache,
  hasChatDraftContent,
  listChatDraftPresenceTopicIds,
  readChatDraftCache,
  readChatDraftPresence,
  registerChatDraftPresence,
  writeChatDraftCache
} from '../chat/chatDraftCache'

const fileToken: ComposerSerializedToken = {
  id: 'file:source-1',
  kind: 'file',
  label: 'doc.pdf',
  index: 0,
  textOffset: 0
}

const knowledgeToken: ComposerSerializedToken = {
  id: 'knowledge:base-1',
  kind: 'knowledge',
  label: 'Base 1',
  promptText: 'The user attached knowledge base "Base 1" (id: base-1) — use that id with the kb_* tools.',
  index: 1,
  textOffset: 0
}

const quoteToken: ComposerSerializedToken = {
  id: 'quote-1',
  kind: 'quote',
  label: 'Quote',
  promptText: 'quoted text',
  index: 2,
  textOffset: 0
}

const file = { fileTokenSourceId: 'source-1', name: 'doc.pdf', path: '/tmp/doc.pdf' } as any

describe('chatDraftCache', () => {
  beforeEach(() => {
    MockCacheUtils.resetMocks()
  })

  it('reads an empty draft from a missing topic cache entry', () => {
    expect(readChatDraftCache('topic-a')).toEqual({
      text: '',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
  })

  it('degrades malformed fields independently', () => {
    cacheService.set('chat.composer_draft.topic-a', {
      text: 42,
      tokens: 'invalid',
      files: [file],
      knowledgeBaseIds: ['base-1', 42],
      mentionedModelIds: ['provider::model-a', 'invalid'],
      modelMultiSelectMode: 'invalid'
    } as unknown as ChatComposerDraftCache)

    expect(readChatDraftCache('topic-a')).toEqual({
      text: '',
      tokens: [],
      files: [file],
      knowledgeBaseIds: ['base-1'],
      mentionedModelIds: ['provider::model-a'],
      modelMultiSelectMode: false
    })
  })

  it('round-trips files, knowledge bases, and every draft token', () => {
    const draft: ChatComposerDraftCache = {
      text: 'hello world',
      tokens: [fileToken, knowledgeToken, quoteToken],
      files: [file],
      knowledgeBaseIds: ['base-1'],
      mentionedModelIds: ['provider::model-a', 'provider::model-b'],
      modelMultiSelectMode: true
    }

    writeChatDraftCache('topic-a', draft)

    expect(readChatDraftCache('topic-a')).toEqual(draft)
  })

  it('keeps concurrent mounted composers independent and falls back to cache after unregistering', () => {
    const releaseEmpty = registerChatDraftPresence('topic-a', () => false)
    const releaseDraft = registerChatDraftPresence('topic-a', () => true)
    const releaseOther = registerChatDraftPresence('topic-b', () => true)
    try {
      expect(readChatDraftPresence('topic-a')).toBe(true)
      releaseDraft()
      expect(readChatDraftPresence('topic-a')).toBe(false)
      expect(readChatDraftPresence('topic-b')).toBe(true)
      writeChatDraftCache('topic-a', { ...readChatDraftCache('topic-a'), text: 'Cached draft' })
      expect(readChatDraftPresence('topic-a')).toBe(false)
      releaseEmpty()
      expect(readChatDraftPresence('topic-a')).toBe(true)
    } finally {
      releaseEmpty()
      releaseDraft()
      releaseOther()
    }
    expect(readChatDraftPresence('topic-b')).toBe(false)
  })

  it('keeps a remounted composer registered when an earlier cleanup runs again', () => {
    const releasePrevious = registerChatDraftPresence('topic-a', () => false)
    releasePrevious()
    const releaseCurrent = registerChatDraftPresence('topic-a', () => true)
    try {
      releasePrevious()
      expect(readChatDraftPresence('topic-a')).toBe(true)
    } finally {
      releaseCurrent()
    }
    expect(readChatDraftPresence('topic-a')).toBe(false)
  })

  it('detects editor tools and explicit model selection as draft content', () => {
    const emptyDraft: ChatComposerDraftCache = {
      text: '',
      tokens: [],
      files: [],
      knowledgeBaseIds: [],
      mentionedModelIds: [],
      modelMultiSelectMode: false
    }
    expect(hasChatDraftContent(emptyDraft)).toBe(false)
    expect(hasChatDraftContent({ ...emptyDraft, text: 'draft' })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, tokens: [quoteToken] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, files: [file] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, knowledgeBaseIds: ['base-1'] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, mentionedModelIds: ['provider::model-a'] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, modelMultiSelectMode: true })).toBe(false)
  })

  it('lists mounted and cached draft topics while pruning cleared or expired entries', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const releaseMountedEmpty = registerChatDraftPresence('topic-mounted-empty', () => false)
    const releaseMountedDraft = registerChatDraftPresence('topic-mounted-draft', () => true)
    try {
      writeChatDraftCache('topic-mounted-empty', {
        ...readChatDraftCache('topic-mounted-empty'),
        text: 'Stale cache overridden by empty mounted editor'
      })
      writeChatDraftCache('topic-cached-a', { ...readChatDraftCache('topic-cached-a'), text: 'Draft A' })
      writeChatDraftCache('topic-cleared', { ...readChatDraftCache('topic-cleared'), text: 'Temp' })
      writeChatDraftCache('topic-cleared', { ...readChatDraftCache('topic-cleared'), text: '' })

      expect(listChatDraftPresenceTopicIds()).toEqual(['topic-mounted-draft', 'topic-cached-a'])

      clock.mockReturnValue(1000 + 25 * 60 * 60 * 1000)
      expect(listChatDraftPresenceTopicIds()).toEqual(['topic-mounted-draft'])
    } finally {
      releaseMountedEmpty()
      releaseMountedDraft()
      clock.mockRestore()
    }
  })
})
