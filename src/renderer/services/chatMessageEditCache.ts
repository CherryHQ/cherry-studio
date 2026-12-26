import { cacheService } from '@data/CacheService'
import type { CacheChatMessageEditDraft, CacheChatMessageEditTarget } from '@shared/data/cache/cacheValueTypes'
import type { CherryMessagePart } from '@shared/data/types/message'

const EDIT_DRAFT_CACHE_TTL = 24 * 60 * 60 * 1000

export type ChatMessageEditDraftCache = CacheChatMessageEditDraft

export const getChatMessageEditDraftCacheKey = (topicId: string) => `chat.message_edit_draft.${topicId}` as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidEditTarget(value: unknown): value is CacheChatMessageEditTarget {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.topicId === 'string' &&
    value.topicId.length > 0 &&
    (value.role === 'user' || value.role === 'assistant' || value.role === 'system')
  )
}

function isFilePart(value: unknown): value is Extract<CherryMessagePart, { type: 'file' }> {
  return isRecord(value) && value.type === 'file' && typeof value.url === 'string'
}

export function readChatMessageEditDraft(topicId: string): ChatMessageEditDraftCache | null {
  if (!topicId) return null
  const cached = cacheService.get(getChatMessageEditDraftCacheKey(topicId))
  if (!isRecord(cached) || !isValidEditTarget(cached.message) || !Array.isArray(cached.parts)) return null

  let originalFilePartsByTokenId: Record<string, Extract<CherryMessagePart, { type: 'file' }>> | undefined
  if (isRecord(cached.originalFilePartsByTokenId)) {
    const validEntries = Object.entries(cached.originalFilePartsByTokenId).filter(([, part]) => isFilePart(part))
    if (validEntries.length > 0) {
      originalFilePartsByTokenId = Object.fromEntries(validEntries)
    }
  }

  return {
    message: {
      id: cached.message.id,
      topicId: cached.message.topicId,
      role: cached.message.role
    },
    parts: [...cached.parts],
    ...(Array.isArray(cached.lockedMentionedModels) && {
      lockedMentionedModels: [...cached.lockedMentionedModels]
    }),
    text: typeof cached.text === 'string' ? cached.text : '',
    tokens: Array.isArray(cached.tokens) ? [...cached.tokens] : [],
    files: Array.isArray(cached.files) ? [...cached.files] : [],
    knowledgeBaseIds: Array.isArray(cached.knowledgeBaseIds)
      ? cached.knowledgeBaseIds.filter((id): id is string => typeof id === 'string')
      : [],
    ...(typeof cached.reasoningText === 'string' && { reasoningText: cached.reasoningText }),
    ...(originalFilePartsByTokenId && { originalFilePartsByTokenId })
  }
}

export function writeChatMessageEditDraft(topicId: string, draft: ChatMessageEditDraftCache): void {
  if (!topicId) return
  cacheService.set(
    getChatMessageEditDraftCacheKey(topicId),
    {
      message: {
        id: draft.message.id,
        topicId: draft.message.topicId,
        role: draft.message.role
      },
      parts: [...draft.parts],
      ...(draft.lockedMentionedModels && { lockedMentionedModels: [...draft.lockedMentionedModels] }),
      text: draft.text,
      tokens: [...draft.tokens],
      files: [...draft.files],
      knowledgeBaseIds: [...draft.knowledgeBaseIds],
      ...(draft.reasoningText !== undefined && { reasoningText: draft.reasoningText }),
      ...(draft.originalFilePartsByTokenId && {
        originalFilePartsByTokenId: { ...draft.originalFilePartsByTokenId }
      })
    },
    EDIT_DRAFT_CACHE_TTL
  )
}

export function clearChatMessageEditDraft(topicId: string): void {
  if (!topicId) return
  cacheService.delete(getChatMessageEditDraftCacheKey(topicId))
}

export function clearChatMessageEditDrafts(topicIds: Iterable<string>): void {
  for (const topicId of topicIds) clearChatMessageEditDraft(topicId)
}

export function clearChatMessageEditDraftForMessages(topicId: string, messageIds: Iterable<string>): void {
  if (!topicId) return
  const cached = readChatMessageEditDraft(topicId)
  if (!cached) return
  for (const messageId of messageIds) {
    if (cached.message.id === messageId) {
      clearChatMessageEditDraft(topicId)
      return
    }
  }
}

export function subscribeChatMessageEditDraft(topicId: string, listener: () => void): () => void {
  return cacheService.subscribe(getChatMessageEditDraftCacheKey(topicId), listener)
}
