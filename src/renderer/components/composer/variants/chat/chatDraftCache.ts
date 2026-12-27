import { cacheService } from '@data/CacheService'
import type { CacheChatComposerDraft } from '@shared/data/cache/cacheValueTypes'
import { isUniqueModelId } from '@shared/data/types/model'

import { isSameComposerSerializedDraft } from '../../tokens'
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
export const notifyChatDraftPresence = chatDraftPresenceManager.notify
export const hasChatDraftPresenceListeners = chatDraftPresenceManager.hasListeners

export function readChatDraftPresence(topicId: string): boolean {
  return chatDraftPresenceManager.read(topicId) ?? hasChatDraftContent(readChatDraftCache(topicId))
}

export function hasChatUnsavedChanges(topicId: string): boolean {
  return readChatDraftPresence(topicId) || chatDraftPresenceManager.hasUnsavedEdit(topicId)
}

export function subscribeChatDraftCache(topicId: string, listener: () => void): () => void {
  return cacheService.subscribe(getChatDraftCacheKey(topicId), listener)
}

export function subscribeChatDraftPresence(topicId: string, listener: () => void): () => void {
  const unsubscribeCache = subscribeChatDraftCache(topicId, listener)
  const unsubscribePresence = chatDraftPresenceManager.subscribe(topicId, listener)
  return () => {
    unsubscribeCache()
    unsubscribePresence()
  }
}

export function isSameChatDraftCache(left: ChatComposerDraftCache, right: ChatComposerDraftCache): boolean {
  if (left === right) return true
  if (
    left.modelMultiSelectMode !== right.modelMultiSelectMode ||
    left.knowledgeBaseIds.length !== right.knowledgeBaseIds.length ||
    left.mentionedModelIds.length !== right.mentionedModelIds.length ||
    left.files.length !== right.files.length
  ) {
    return false
  }
  if (
    !isSameComposerSerializedDraft({ text: left.text, tokens: left.tokens }, { text: right.text, tokens: right.tokens })
  ) {
    return false
  }
  if (left.tokens.some((token, index) => token.textOffset !== right.tokens[index]?.textOffset)) return false
  if (left.knowledgeBaseIds.some((id, index) => id !== right.knowledgeBaseIds[index])) return false
  if (left.mentionedModelIds.some((id, index) => id !== right.mentionedModelIds[index])) return false
  return left.files.every((file, index) => {
    const other = right.files[index]
    if (file === other) return true
    return Boolean(other) && file.fileTokenSourceId === other.fileTokenSourceId
  })
}

export function writeChatDraftCache(topicId: string, draft: ChatComposerDraftCache) {
  cacheService.set(
    getChatDraftCacheKey(topicId),
    {
      text: draft.text,
      tokens: [...draft.tokens],
      files: [...draft.files],
      knowledgeBaseIds: [...draft.knowledgeBaseIds],
      mentionedModelIds: [...draft.mentionedModelIds],
      modelMultiSelectMode: draft.modelMultiSelectMode
    },
    DRAFT_CACHE_TTL
  )
}
