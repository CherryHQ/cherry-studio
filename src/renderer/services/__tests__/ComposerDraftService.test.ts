import { afterEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type { CacheChatComposerDraft } from '@shared/data/cache/cacheValueTypes'

import { composerDraftService as drafts } from '../ComposerDraftService'

vi.unmock('@data/CacheService')

const key = 'chat.composer_draft.first'
const other = 'chat.composer_draft.second'
const hour = 60 * 60 * 1000

function draft(text: string): CacheChatComposerDraft {
  return { text, tokens: [], files: [], knowledgeBaseIds: [], mentionedModelIds: [], modelMultiSelectMode: false }
}

describe('ComposerDraftService', () => {
  afterEach(() => {
    cacheService.delete(key)
    cacheService.delete(other)
  })

  it('returns the stored revision without notifying editors for an equal write', ({ onTestFinished }) => {
    const stored = drafts.write(key, draft('unchanged'))
    const notify = vi.fn()
    onTestFinished(drafts.subscribe(key, notify))
    expect(drafts.write(key, draft('unchanged'))).toBe(stored)
    expect(notify).not.toHaveBeenCalled()
    drafts.beginChatSubmission(key)(true)
    expect(drafts.read(key)?.text).toBe('')
  })

  it('starts the idle lifetime at the last editor release even with a subscribed topic row', ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(hour)
    onTestFinished(() => clock.mockRestore())
    const unsubscribe = drafts.subscribe(key, () => {})
    onTestFinished(unsubscribe)
    drafts.write(key, draft('not sent'))
    clock.mockReturnValue(20 * hour)
    const closeFirst = drafts.retain(key)
    const closeLast = drafts.retain(key)
    closeFirst()
    clock.mockReturnValue(45 * hour)
    expect(drafts.read(key)?.text).toBe('not sent')
    closeLast()
    clock.mockReturnValue(68 * hour)
    expect(drafts.read(key)?.text).toBe('not sent')
    clock.mockReturnValue(70 * hour)
    expect(drafts.read(key)).toBeUndefined()
  })

  it('settles the originating submission only after composition publishes its final text', () => {
    drafts.write(key, draft('message'))
    const accept = drafts.beginChatSubmission(key)
    const finish = drafts.beginComposition(key)
    try {
      accept(true)
      expect(drafts.read(key)?.text).toBe('message')
      drafts.write(other, draft('other message'))
      drafts.beginChatSubmission(other)(true)
      expect(drafts.read(other)?.text).toBe('')
      drafts.write(key, draft('message 已提交'))
    } finally {
      finish()
    }
    expect(drafts.read(key)?.text).toBe('message 已提交')
  })

  it('keeps a new token position and payload even when the text and token id match a pending send', () => {
    const quote = { kind: 'quote' as const, id: 'q', label: 'Quote', textOffset: 0, index: 0 }
    drafts.write(key, { ...draft('same'), tokens: [quote] })
    const accept = drafts.beginChatSubmission(key)
    const changed = { ...quote, textOffset: 3, payload: { text: 'new quotation' } }
    drafts.write(key, { ...draft('same'), tokens: [changed] })
    accept(true)
    expect(drafts.read(key)?.tokens).toEqual([changed])
  })
})
