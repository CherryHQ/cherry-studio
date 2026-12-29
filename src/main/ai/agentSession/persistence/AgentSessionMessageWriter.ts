/**
 * Persistence boundary for agent-session messages and tool media.
 *
 * DB writes stay synchronous so terminal persistence keeps its ordering and
 * latency contracts. Every public write either:
 * - schedules post-save tool-media externalization itself (`*WithDeferredToolMedia`), or
 * - requires parts prepared through `preparePersistedMessageParts` before the write.
 *
 * Raw `AgentSessionMessageService` write methods are internal to this module and
 * the service; `scripts/lint/tool-media-boundary.mjs` rejects other callers.
 */

import type { DbOrTx } from '@data/db/types'
import { storedEqual } from '@data/services/agentSessionChildArchive'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import {
  externalizePersistedAgentSessionToolMedia,
  externalizeToolOutputMediaInParts,
  hasInlineToolOutputMedia,
  needsAgentSessionToolMediaExternalization
} from '@main/ai/contextBuild/toolMediaStore'
import type { ToolMediaPersistenceOptions } from '@main/ai/contextBuild/toolMediaStore'
import { LocalInvariantError } from '@main/utils/LocalInvariantError'
import type { PersistedMessageParts } from '@shared/ai/toolMediaRef'
import type { CherryMessagePart } from '@shared/data/types/message'

type SaveMessageParams = Parameters<typeof agentSessionMessageService.saveMessage>[0]
type SaveMessageOptions = Parameters<typeof agentSessionMessageService.saveMessage>[1]
type SaveMessagesTxParams = Parameters<typeof agentSessionMessageService.saveMessagesTx>[1]
type SaveMessagesTxExpected = Parameters<typeof agentSessionMessageService.saveMessagesTx>[2]
type SaveCompletedMessagePartsInput = Parameters<typeof agentSessionMessageService.saveCompletedMessageParts>[2]
type ReplaceMessagePartsInput = Parameters<typeof agentSessionMessageService.replaceMessageParts>[2]
type ReplaceMessagePartsProjection = Parameters<typeof agentSessionMessageService.replaceMessageParts>[3]
type StoredMessageDto = SaveMessagesTxParams['messages'][number]
type PreparedMessageDto = Omit<StoredMessageDto, 'data'> & {
  data: Omit<StoredMessageDto['data'], 'parts'> & { parts: PersistedMessageParts }
}

const logger = loggerService.withContext('AgentSessionMessageWriter')

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function scheduleToolMediaExternalization(sessionId: string, messageId: string): void {
  void externalizePersistedAgentSessionToolMedia(sessionId, messageId).catch((error) => {
    logger.warn('Failed to externalize persisted agent session tool media', {
      sessionId,
      messageId,
      error: errorMessage(error)
    })
  })
}

function needsToolMediaExternalizationForSaveParams(params: SaveMessageParams): boolean {
  if ('partBody' in params && params.partBody) return needsAgentSessionToolMediaExternalization(params.partBody)
  return needsAgentSessionToolMediaExternalization(params.message.data?.parts ?? [])
}

/**
 * Externalize inline tool media before the message is persisted. `reuse` lets a
 * caller keep an already-stored part identity when the externalized part matches it.
 */
export async function preparePersistedMessageParts(
  parts: CherryMessagePart[],
  options?: ToolMediaPersistenceOptions & { reuse?: readonly CherryMessagePart[] }
): Promise<PersistedMessageParts> {
  const { reuse, ...persistenceOptions } = options ?? {}
  const externalized = await externalizeToolOutputMediaInParts(parts, persistenceOptions)
  const prepared =
    externalized !== parts && reuse
      ? externalized.map((part, index) => (reuse[index] && storedEqual(part, reuse[index]) ? reuse[index] : part))
      : externalized
  return { parts: prepared } as PersistedMessageParts
}

/** Brand parts already guaranteed not to contain inline tool media (sync fast path). */
export function preparePersistedMessagePartsSync(parts: CherryMessagePart[]): PersistedMessageParts {
  if (hasInlineToolOutputMedia(parts)) {
    throw new LocalInvariantError(
      'inline-tool-media-present',
      'Inline tool media must be externalized before handing parts to the sync persistence boundary'
    )
  }
  return { parts } as PersistedMessageParts
}

/** Persist already-prepared messages inside the caller's transaction. */
export function savePreparedMessagesTx(
  tx: DbOrTx,
  params: Omit<SaveMessagesTxParams, 'messages'> & { messages: readonly PreparedMessageDto[] },
  expectedAgent?: SaveMessagesTxExpected
): ReturnType<typeof agentSessionMessageService.saveMessagesTx> {
  const messages = params.messages.map((message) => ({
    ...message,
    data: { ...message.data, parts: message.data.parts.parts }
  }))
  return agentSessionMessageService.saveMessagesTx(tx, { ...params, messages }, expectedAgent)
}

/**
 * Save messages without tool-media externalization. Intended for user/control
 * messages inside an existing transaction; rejects inline tool media instead of
 * silently bypassing the externalization policy.
 */
export function saveMessagesTxWithoutToolMedia(
  tx: DbOrTx,
  params: SaveMessagesTxParams,
  expectedAgent?: SaveMessagesTxExpected
): ReturnType<typeof agentSessionMessageService.saveMessagesTx> {
  for (const message of params.messages) {
    if (hasInlineToolOutputMedia(message.data?.parts ?? [])) {
      throw new LocalInvariantError(
        'inline-tool-media-in-tx',
        'Inline tool media cannot be written inside a caller transaction; prepare it before opening the transaction'
      )
    }
  }
  return agentSessionMessageService.saveMessagesTx(tx, params, expectedAgent)
}

/**
 * Save one message synchronously. When inline tool media is present, schedules
 * post-save externalization before returning; callers cannot forget the step.
 */
export function saveMessageWithDeferredToolMedia(
  params: SaveMessageParams,
  options?: SaveMessageOptions
): ReturnType<typeof agentSessionMessageService.saveMessage> {
  const needsExternalization = needsToolMediaExternalizationForSaveParams(params)
  if (needsExternalization && options?.db) {
    throw new LocalInvariantError(
      'inline-tool-media-in-tx',
      'Inline tool media cannot be deferred inside a caller transaction; prepare it before opening the transaction'
    )
  }
  const saved = agentSessionMessageService.saveMessage(params, options)
  if (needsExternalization) scheduleToolMediaExternalization(params.sessionId, saved.id)
  return saved
}

/**
 * Save completed parts synchronously and schedule post-save externalization when needed.
 * Returns the IDs actually persisted (`false` when the reply no longer accepts
 * part saves) so callers release only live payloads that were written.
 */
export function saveCompletedMessagePartsWithDeferredToolMedia(
  sessionId: string,
  messageId: string,
  input: SaveCompletedMessagePartsInput
): string[] | false {
  const saved = agentSessionMessageService.saveCompletedMessageParts(sessionId, messageId, input)
  if (saved && saved.length > 0 && needsAgentSessionToolMediaExternalization(input.parts.values())) {
    scheduleToolMediaExternalization(sessionId, messageId)
  }
  return saved
}

/** Replace message parts synchronously and schedule post-save externalization when needed. */
export function replaceMessagePartsWithDeferredToolMedia(
  sessionId: string,
  messageId: string,
  parts: ReplaceMessagePartsInput,
  projection?: ReplaceMessagePartsProjection
): ReturnType<typeof agentSessionMessageService.replaceMessageParts> {
  const saved = agentSessionMessageService.replaceMessageParts(sessionId, messageId, parts, projection)
  if (parts != null && needsAgentSessionToolMediaExternalization(parts)) {
    scheduleToolMediaExternalization(sessionId, messageId)
  }
  return saved
}
