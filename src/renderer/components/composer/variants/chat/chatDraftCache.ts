import { cacheService } from '@data/CacheService'
import type { CacheChatComposerDraft } from '@shared/data/cache/cacheValueTypes'
import { isUniqueModelId } from '@shared/data/types/model'

import { chatDraftPresenceManager } from './ChatDraftPresenceManager'

const DRAFT_CACHE_TTL = 24 * 60 * 60 * 1000

export const getChatDraftCacheKey = (topicId: string) => `chat.composer_draft.${topicId}` as const

export type ChatComposerDraftCache = CacheChatComposerDraft

const EMPTY_DRAFT_CACHE: ChatComposerDraftCache = {
  text: '',
  tokens: [],
  files: [],
  knowledgeBaseIds: [],
  mentionedModelIds: [],
  modelMultiSelectMode: false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readChatDraftCache(topicId: string): ChatComposerDraftCache {
  const cached = cacheService.get(getChatDraftCacheKey(topicId))
  if (!isRecord(cached)) return EMPTY_DRAFT_CACHE

  return {
    text: typeof cached.text === 'string' ? cached.text : '',
    tokens: Array.isArray(cached.tokens) ? cached.tokens : [],
    files: Array.isArray(cached.files) ? cached.files : [],
    knowledgeBaseIds: Array.isArray(cached.knowledgeBaseIds)
      ? cached.knowledgeBaseIds.filter((id): id is string => typeof id === 'string')
      : [],
    mentionedModelIds: Array.isArray(cached.mentionedModelIds) ? cached.mentionedModelIds.filter(isUniqueModelId) : [],
    modelMultiSelectMode: cached.modelMultiSelectMode === true
  }
}

export function hasChatDraftContent(draft: ChatComposerDraftCache): boolean {
  return (
    draft.text.length > 0 ||
    draft.tokens.length > 0 ||
    draft.files.length > 0 ||
    draft.knowledgeBaseIds.length > 0 ||
    draft.mentionedModelIds.length > 0
  )
}

export const registerChatDraftPresence = chatDraftPresenceManager.register

export function readChatDraftPresence(topicId: string): boolean {
  return chatDraftPresenceManager.read(topicId) ?? hasChatDraftContent(readChatDraftCache(topicId))
}

export function listChatDraftPresenceTopicIds(): string[] {
  const activeDraftTopicIds: string[] = []
  for (const topicId of chatDraftPresenceManager.listTopicIds()) {
    const mountedPresence = chatDraftPresenceManager.read(topicId)
    if (mountedPresence !== undefined) {
      if (mountedPresence) activeDraftTopicIds.push(topicId)
      continue
    }
    if (hasChatDraftContent(readChatDraftCache(topicId))) {
      activeDraftTopicIds.push(topicId)
    } else {
      chatDraftPresenceManager.trackCachedTopic(topicId, false)
    }
  }
  return activeDraftTopicIds
}

export function subscribeChatDraftCache(topicId: string, listener: () => void): () => void {
  return cacheService.subscribe(getChatDraftCacheKey(topicId), listener)
}

export function writeChatDraftCache(topicId: string, draft: ChatComposerDraftCache) {
  const nextDraft: ChatComposerDraftCache = {
    text: draft.text,
    tokens: [...draft.tokens],
    files: [...draft.files],
    knowledgeBaseIds: [...draft.knowledgeBaseIds],
    mentionedModelIds: [...draft.mentionedModelIds],
    modelMultiSelectMode: draft.modelMultiSelectMode
  }
  cacheService.set(getChatDraftCacheKey(topicId), nextDraft, DRAFT_CACHE_TTL)
  chatDraftPresenceManager.trackCachedTopic(topicId, hasChatDraftContent(nextDraft))
}
