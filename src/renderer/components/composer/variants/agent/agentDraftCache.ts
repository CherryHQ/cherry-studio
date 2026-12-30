import { cacheService } from '@data/CacheService'
import {
  isComposerClipboardTokenKind,
  isComposerInputTokenKind,
  isComposerSkillCommandToken
} from '@renderer/utils/composerTokenPolicy'
import { parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import type { CacheAgentComposerDraft } from '@shared/data/cache/cacheValueTypes'
import type { ConversationDraft } from '@shared/types/navigation'
import type { LocalSkill } from '@shared/types/skill'

import type { ComposerSerializedDraft, ComposerSerializedToken } from '../../tokens'
import { agentDraftRevisionManager } from './AgentDraftRevisionManager'

const DRAFT_CACHE_TTL = 24 * 60 * 60 * 1000

export type AgentComposerDraftCacheKey = `agent.composer_draft.session_${string}`

export const getAgentDraftCacheKey = (sessionId: string) => `agent.composer_draft.session_${sessionId}` as const

export type AgentComposerDraftCache = CacheAgentComposerDraft

export interface RestoredAgentComposerDraftCache extends AgentComposerDraftCache {
  shouldValidateSkills: boolean
  pendingReceipt?: Promise<boolean>
}

interface AgentDraftCacheScope {
  strict?: boolean
  workspaceKey: string
  agentId: string
}

const EMPTY_DRAFT_CACHE: AgentComposerDraftCache = {
  text: '',
  tokens: [],
  files: [],
  knowledgeBaseIds: [],
  workspaceKey: '',
  agentId: ''
}

export function getAgentDraftCacheRevision(cacheKey: AgentComposerDraftCacheKey): number {
  return agentDraftRevisionManager.current(cacheKey)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLocalSkill(value: unknown): value is LocalSkill {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.filename === 'string' &&
    (value.description === undefined || typeof value.description === 'string')
  )
}

function getSkillFilenameFromToken(token: ComposerSerializedToken): string {
  return token.id.startsWith('skill:') ? token.id.slice('skill:'.length) : token.label
}

export function getSkillFromCachedToken(token: ComposerSerializedToken): LocalSkill {
  if (isLocalSkill(token.payload)) return token.payload

  return {
    name: token.label,
    ...(token.description && { description: token.description }),
    filename: getSkillFilenameFromToken(token)
  }
}

export function getCachedSkillTokens(tokens: readonly ComposerSerializedToken[]) {
  return tokens.filter((token) => token.kind === 'skill' && !isComposerSkillCommandToken(token))
}

export function getAgentDraftTokens(tokens: readonly ComposerSerializedToken[]) {
  return tokens.filter((token) => isComposerInputTokenKind(token.kind))
}

export function getCacheableAgentDraft(draft: ComposerSerializedDraft): ComposerSerializedDraft {
  return {
    text: draft.text,
    tokens: getAgentDraftTokens(draft.tokens)
  }
}

export function readAgentDraftCache(
  cacheKey: AgentComposerDraftCacheKey,
  scope: AgentDraftCacheScope
): RestoredAgentComposerDraftCache {
  const cached = cacheService.get(cacheKey)
  // A reopened editor starts empty while the previous editor is waiting for admission.
  const pendingReceipt = scope.strict ? agentDraftRevisionManager.pending(cacheKey) : undefined
  if (
    pendingReceipt ||
    !isRecord(cached) ||
    (scope.strict && (cached.workspaceKey !== scope.workspaceKey || cached.agentId !== scope.agentId))
  ) {
    return {
      ...EMPTY_DRAFT_CACHE,
      ...(pendingReceipt && { pendingReceipt }),
      workspaceKey: scope.workspaceKey,
      agentId: scope.agentId,
      shouldValidateSkills: false
    }
  }

  const cachedAgentId = typeof cached.agentId === 'string' ? cached.agentId : ''
  const agentMatches = cachedAgentId === '' || cachedAgentId === scope.agentId

  const draft = getCacheableAgentDraft({
    text: typeof cached.text === 'string' ? cached.text : '',
    tokens: Array.isArray(cached.tokens) ? cached.tokens : []
  })
  const cachedWorkspaceKey = typeof cached.workspaceKey === 'string' ? cached.workspaceKey : ''
  const workspaceMatches = cachedWorkspaceKey === '' || cachedWorkspaceKey === scope.workspaceKey
  const shouldValidateSkills =
    (cached.shouldValidateSkills === true || !workspaceMatches || !agentMatches) &&
    getCachedSkillTokens(draft.tokens).length > 0

  const intent = cached.commandIntent
  const commandIntent =
    agentMatches &&
    isRecord(intent) &&
    typeof intent.name === 'string' &&
    typeof intent.textName === 'string' &&
    parseAgentSlashCommand(draft.text)?.name === intent.textName
      ? {
          name: intent.name,
          textName: intent.textName,
          ...(typeof intent.generation === 'string' && { generation: intent.generation })
        }
      : undefined

  return {
    ...draft,
    ...(commandIntent && { commandIntent }),
    files: Array.isArray(cached.files) ? cached.files : [],
    knowledgeBaseIds: Array.isArray(cached.knowledgeBaseIds)
      ? cached.knowledgeBaseIds.filter((id): id is string => typeof id === 'string')
      : [],
    workspaceKey: scope.workspaceKey,
    agentId: scope.agentId,
    shouldValidateSkills
  }
}

export function writeAgentDraftCache(cacheKey: AgentComposerDraftCacheKey, draft: AgentComposerDraftCache): number {
  const revision = agentDraftRevisionManager.advance(cacheKey)
  const cacheableDraft = getCacheableAgentDraft({ text: draft.text, tokens: [...draft.tokens] })
  cacheService.set(
    cacheKey,
    {
      ...cacheableDraft,
      ...(draft.commandIntent &&
        parseAgentSlashCommand(draft.text)?.name === draft.commandIntent.textName && {
          commandIntent: draft.commandIntent
        }),
      files: [...draft.files],
      knowledgeBaseIds: [...draft.knowledgeBaseIds],
      workspaceKey: draft.workspaceKey,
      agentId: draft.agentId,
      ...(draft.shouldValidateSkills && { shouldValidateSkills: true })
    },
    DRAFT_CACHE_TTL
  )
  return revision
}

/** Writes only while no other composer has persisted this session since expectedRevision. */
export function writeAgentDraftCacheIfCurrent(
  cacheKey: AgentComposerDraftCacheKey,
  draft: AgentComposerDraftCache,
  expectedRevision: number
): number | null {
  if (getAgentDraftCacheRevision(cacheKey) !== expectedRevision) return null
  return writeAgentDraftCache(cacheKey, draft)
}

/** Serializes a draft for another window; IPC carries in-memory attachments as bytes. */
export async function toConversationDraft(draft: AgentComposerDraftCache): Promise<ConversationDraft> {
  const files = await Promise.all(
    draft.files.map(async ({ blob, ...file }) =>
      blob ? { ...file, bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type } : file
    )
  )
  return { text: draft.text, tokens: draft.tokens, files, knowledgeBaseIds: draft.knowledgeBaseIds }
}

/** Appends a draft handed over from another window after what this composer already holds. */
export function appendConversationDraft(
  draft: RestoredAgentComposerDraftCache,
  handoff: ConversationDraft
): RestoredAgentComposerDraftCache {
  const separator = draft.text && handoff.text ? '\n' : ''
  const textOffset = draft.text.length + separator.length
  // Tokens the policy keeps in their own composer stay behind as plain text.
  const tokens = handoff.tokens.filter((token) => isComposerClipboardTokenKind(token.kind))
  return {
    ...draft,
    text: draft.text + separator + handoff.text,
    tokens: [
      ...draft.tokens,
      ...tokens.map((token) => ({
        ...token,
        index: token.index + draft.tokens.length,
        textOffset: token.textOffset + textOffset
      }))
    ],
    files: [
      ...draft.files,
      ...handoff.files.map(({ bytes, mimeType, ...file }) =>
        bytes ? { ...file, blob: new Blob([new Uint8Array(bytes)], { type: mimeType }) } : file
      )
    ],
    knowledgeBaseIds: [...new Set([...draft.knowledgeBaseIds, ...handoff.knowledgeBaseIds])]
  }
}
