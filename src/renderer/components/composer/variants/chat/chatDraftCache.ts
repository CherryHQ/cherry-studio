import { composerDraftService } from '@renderer/services/ComposerDraftService'
import type { CacheChatComposerDraft } from '@shared/data/cache/cacheValueTypes'
import type { ModelPromptPair } from '@shared/data/types/message'
import { isUniqueModelId } from '@shared/data/types/model'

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

export function normalizeChatDraftCache(draft: ChatComposerDraftCache): ChatComposerDraftCache {
  if (
    draft.text.length > 0 &&
    draft.tokens.length === 0 &&
    draft.files.length === 0 &&
    draft.text.trim().length === 0
  ) {
    return { ...draft, text: '' }
  }
  return draft
}

export function readChatDraftCache(topicId: string): ChatComposerDraftCache {
  return restoreChatDraft(composerDraftService.read(getChatDraftCacheKey(topicId)))
}

export function restoreChatDraft(cached: ChatComposerDraftCache | undefined): ChatComposerDraftCache {
  if (!isRecord(cached)) return EMPTY_DRAFT_CACHE

  return normalizeChatDraftCache({
    text: typeof cached.text === 'string' ? cached.text : '',
    tokens: Array.isArray(cached.tokens) ? cached.tokens : [],
    files: Array.isArray(cached.files) ? cached.files : [],
    knowledgeBaseIds: Array.isArray(cached.knowledgeBaseIds)
      ? cached.knowledgeBaseIds.filter((id): id is string => typeof id === 'string')
      : [],
    mentionedModelIds: Array.isArray(cached.mentionedModelIds) ? cached.mentionedModelIds.filter(isUniqueModelId) : [],
    ...(Array.isArray(cached.modelPrompts)
      ? {
          modelPrompts: cached.modelPrompts.filter(
            (pair): pair is ModelPromptPair =>
              isRecord(pair) && isUniqueModelId(pair.modelId) && typeof pair.systemPrompt === 'string'
          )
        }
      : {}),
    modelMultiSelectMode: cached.modelMultiSelectMode === true
  })
}

export function hasChatDraftContent(draft: ChatComposerDraftCache): boolean {
  return (
    draft.text.trim().length > 0 ||
    draft.tokens.length > 0 ||
    draft.files.length > 0 ||
    draft.knowledgeBaseIds.length > 0 ||
    draft.mentionedModelIds.length > 0
  )
}

export function readChatDraftPresence(topicId: string): boolean {
  return hasChatDraftContent(readChatDraftCache(topicId))
}
export function subscribeChatDraftCache(topicId: string, listener: () => void): () => void {
  return composerDraftService.subscribe(getChatDraftCacheKey(topicId), listener)
}

export function writeChatDraftCache(topicId: string, draft: ChatComposerDraftCache) {
  return composerDraftService.write(getChatDraftCacheKey(topicId), normalizeChatDraftCache(draft))
}
