import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { composerDraftService } from '@renderer/services/ComposerDraftService'

import type { ComposerSerializedToken } from '../../tokens'
import {
  type ChatComposerDraftCache,
  getChatDraftCacheKey,
  hasChatDraftContent,
  readChatDraftCache,
  readChatDraftPresence,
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
  it('restores valid model/prompt pairs and rejects malformed cache entries', () => {
    vi.mocked(cacheService.get).mockReturnValueOnce({
      modelPrompts: [
        { modelId: 'p::a', systemPrompt: 'Saved A' },
        { modelId: 'invalid', systemPrompt: 'bad' },
        { modelId: 'p::b', systemPrompt: 42 }
      ]
    })
    expect(readChatDraftCache('topic').modelPrompts).toEqual([{ modelId: 'p::a', systemPrompt: 'Saved A' }])
  })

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

  it('keeps temporary edits out of the topic indicator without masking an ordinary draft', () => {
    const key = getChatDraftCacheKey('topic-a')
    const release = composerDraftService.protectEdit(key)
    try {
      expect(readChatDraftPresence('topic-a')).toBe(false)
      writeChatDraftCache('topic-a', { ...readChatDraftCache('topic-a'), text: 'Cached draft' })
      expect(readChatDraftPresence('topic-a')).toBe(true)
    } finally {
      release()
    }
    expect(readChatDraftPresence('topic-a')).toBe(true)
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
    expect(hasChatDraftContent({ ...emptyDraft, text: ' ' })).toBe(false)
    expect(hasChatDraftContent({ ...emptyDraft, text: '  \n\t ' })).toBe(false)
    expect(hasChatDraftContent({ ...emptyDraft, text: 'draft' })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, tokens: [quoteToken] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, files: [file] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, knowledgeBaseIds: ['base-1'] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, mentionedModelIds: ['provider::model-a'] })).toBe(true)
    expect(hasChatDraftContent({ ...emptyDraft, modelMultiSelectMode: true })).toBe(false)
  })

  it('normalizes whitespace-only drafts while preserving token/file separators and prose spacing', () => {
    const emptyDraft = readChatDraftCache('topic-a')
    writeChatDraftCache('topic-a', { ...emptyDraft, text: '   ' })
    expect(readChatDraftCache('topic-a').text).toBe('')

    cacheService.set('chat.composer_draft.topic-legacy', { ...emptyDraft, text: ' ' })
    expect(readChatDraftCache('topic-legacy').text).toBe('')

    writeChatDraftCache('topic-token', { ...emptyDraft, text: ' ', tokens: [fileToken] })
    expect(readChatDraftCache('topic-token').text).toBe(' ')

    writeChatDraftCache('topic-file', { ...emptyDraft, text: ' ', files: [file] })
    expect(readChatDraftCache('topic-file').text).toBe(' ')

    writeChatDraftCache('topic-prose', { ...emptyDraft, text: '  code  ' })
    expect(readChatDraftCache('topic-prose').text).toBe('  code  ')
  })
})
