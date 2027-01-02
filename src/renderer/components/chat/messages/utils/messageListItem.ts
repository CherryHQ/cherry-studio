import type { MessageExportView } from '@renderer/types/messageExport'
import type { Model } from '@renderer/types/model'
import { resolveUniqueModelId } from '@renderer/utils/message/modelIdentity'
import type { CherryMessagePart, CherryUIMessage, MessageStats } from '@shared/data/types/message'
import {
  createUniqueModelId,
  isUniqueModelId,
  type Model as SharedModel,
  parseUniqueModelId,
  type UniqueModelId
} from '@shared/data/types/model'
import { getContextHandoffPart, hasClearContextPart, isTimelineMarkerPart } from '@shared/data/types/uiParts'

import type { MessageListItem } from '../types'
import { scheduledRunFromParts } from './scheduledRunReport'

export interface MessageListItemContext {
  assistantId?: string
  topicId: string
}

function statsFromMetadata(metadata: CherryUIMessage['metadata']): MessageStats | undefined {
  if (!metadata) return undefined
  const stats: MessageStats = { ...metadata.stats }
  if (metadata.totalTokens !== undefined) stats.totalTokens = metadata.totalTokens
  return Object.keys(stats).length > 0 ? stats : undefined
}

export function toMessageListItem(message: CherryUIMessage, ctx: MessageListItemContext): MessageListItem {
  const metadata = message.metadata ?? {}
  const messageSnapshot = metadata.messageSnapshot
  // The snapshot IS the producing author (model nested). Display priority: the model that answered →
  // the selected snapshot model → the row's own frozen `modelId`. All are frozen at send time, so
  // switching the live model or assistant never moves a past message's header.
  const author = messageSnapshot
  // Display the model that answered, while `messageSnapshot.model` keeps the model the user selected.
  let model = author?.answeredModel ?? author?.model
  if (!model && metadata.modelId && isUniqueModelId(metadata.modelId)) {
    const { providerId, modelId } = parseUniqueModelId(metadata.modelId)
    model = { id: modelId, name: modelId, provider: providerId }
  }
  const modelId =
    metadata.modelId ??
    (message.role === 'assistant' && model ? createUniqueModelId(model.provider, model.id) : undefined)

  const contextHandoff = getContextHandoffPart(message.parts)?.data
  const scheduledRunReport = scheduledRunFromParts(message.parts)
  const isTimelineMarker =
    (message.role !== 'assistant' && message.parts.length === 1 && isTimelineMarkerPart(message.parts[0])) ||
    (message.role === 'user' && Boolean(metadata.delivery?.scheduledRun))

  return {
    id: message.id,
    role: message.role,
    partIds: message.partIds,
    assistantId: ctx.assistantId,
    topicId: ctx.topicId,
    parentId: metadata.parentId ?? null,
    isContextBoundary: hasClearContextPart(message.parts) || undefined,
    ...(contextHandoff ? { contextHandoff } : {}),
    ...(isTimelineMarker ? { presentation: 'marker' as const } : {}),
    createdAt: metadata.createdAt ?? '',
    status:
      message.role === 'assistant'
        ? (metadata.status ?? 'pending')
        : metadata.status === 'paused'
          ? 'paused'
          : 'success',
    modelId,
    recordedModelId: metadata.modelId ?? undefined,
    model,
    messageSnapshot,
    ...(metadata.provenance ? { isImportedHistory: true } : {}),
    siblingsGroupId: metadata.siblingsGroupId,
    isActiveBranch: metadata.isActiveBranch,
    stats: statsFromMetadata(message.metadata),
    localTurnUsage: metadata.localTurnUsage,
    delivery: metadata.delivery,
    ...((metadata.wakeupKind ?? metadata.delivery?.wakeupKind)
      ? { wakeupKind: metadata.wakeupKind ?? metadata.delivery?.wakeupKind }
      : {}),
    scheduledRunReport,
    turnOrigin: metadata.turnOrigin
  }
}

export function getMessageListPartId(message: Pick<MessageListItem, 'id' | 'partIds'>, index: number): string {
  return message.partIds?.[index] ?? `${message.id}-part-${index}`
}

export function getMessageListItemModel(message: MessageListItem): Model | undefined {
  if (message.model) {
    return {
      id: message.model.id,
      name: message.model.name,
      provider: message.model.provider,
      group: message.model.group ?? ''
    }
  }

  if (!message.modelId || !isUniqueModelId(message.modelId)) return undefined

  const { providerId, modelId } = parseUniqueModelId(message.modelId)
  return {
    id: modelId,
    name: modelId,
    provider: providerId,
    group: ''
  }
}

export function getDirectAssistantModelsByUserId(messages: MessageListItem[]): Map<string, SharedModel[]> {
  const modelsByUserId = new Map<string, SharedModel[]>()
  const seenModelIdsByUserId = new Map<string, Set<UniqueModelId>>()

  for (const message of messages) {
    if (message.role !== 'assistant' || !message.parentId) continue

    // A routed reply was selected as its routing model (Cherry Cloud Auto), not the model that answered.
    const selectedModel = message.messageSnapshot?.answeredModel ? message.messageSnapshot.model : undefined
    const model = selectedModel
      ? { ...selectedModel, group: selectedModel.group ?? '' }
      : getMessageListItemModel(message)
    const uniqueModelId = model
      ? resolveUniqueModelId(message.modelId, { provider: model.provider, id: model.id })
      : undefined
    if (!model || !uniqueModelId) continue

    let seenModelIds = seenModelIdsByUserId.get(message.parentId)
    if (!seenModelIds) {
      seenModelIds = new Set()
      seenModelIdsByUserId.set(message.parentId, seenModelIds)
    }
    if (seenModelIds.has(uniqueModelId)) continue

    seenModelIds.add(uniqueModelId)
    const userModels = modelsByUserId.get(message.parentId) ?? []
    userModels.push({
      id: uniqueModelId,
      providerId: model.provider,
      apiModelId: model.id,
      name: model.name,
      group: model.group || undefined,
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    })
    modelsByUserId.set(message.parentId, userModels)
  }

  return modelsByUserId
}

function directAssistantModelEqual(previous: SharedModel, next: SharedModel): boolean {
  return (
    previous.id === next.id &&
    previous.providerId === next.providerId &&
    previous.apiModelId === next.apiModelId &&
    previous.name === next.name &&
    previous.group === next.group &&
    previous.supportsStreaming === next.supportsStreaming &&
    previous.isEnabled === next.isEnabled &&
    previous.isHidden === next.isHidden
  )
}

/** Reuse the previous derived map when streaming changed metadata but not its model topology. */
export function shareDirectAssistantModelsByUserId(
  previous: Map<string, SharedModel[]> | undefined,
  next: Map<string, SharedModel[]>
): Map<string, SharedModel[]> {
  if (!previous || previous.size !== next.size) return next

  for (const [userId, nextModels] of next) {
    const previousModels = previous.get(userId)
    if (!previousModels || previousModels.length !== nextModels.length) return next
    for (let index = 0; index < nextModels.length; index++) {
      if (!directAssistantModelEqual(previousModels[index], nextModels[index])) return next
    }
  }

  return previous
}

export function getMessageListItemModelName(message: MessageListItem): string {
  const model = getMessageListItemModel(message)
  return model?.name || model?.id || message.modelId || ''
}

export function isMessageListItemProcessing(message: Pick<MessageListItem, 'status'>): boolean {
  return message.status === 'pending'
}

/** Persisted row model for in-place retry; a snapshot-reconstructed display id never qualifies. */
export function getRecordedModelId(message: Pick<MessageListItem, 'recordedModelId'>): UniqueModelId | undefined {
  return isUniqueModelId(message.recordedModelId) ? message.recordedModelId : undefined
}

/**
 * Whether the parts hold output an in-place retry reset would discard.
 *
 * The reset-on-retry path clears every part before re-streaming, so any text, reasoning, file,
 * tool, or other data part beyond the error itself (and empty step/text scaffolding) counts as
 * partial output that ordinary regenerate preserves as a sibling instead.
 */
export function hasPartialAssistantOutput(parts: readonly CherryMessagePart[]): boolean {
  return parts.some((part) => {
    switch (part.type) {
      case 'data-error':
      case 'step-start':
        return false
      case 'text':
      case 'reasoning':
        return typeof part.text === 'string' && part.text.trim().length > 0
      default:
        return true
    }
  })
}

/**
 * Whether the reply may be retried in place (same row, recorded model) instead of regenerated.
 *
 * Error replies only: a paused reply is a user-stopped partial answer, so after a model switch
 * ordinary regenerate must keep it as a sibling rather than silently discarding it via the
 * reset-on-retry path. The same applies to an error reply that already produced partial output
 * (text, reasoning, a tool call/result, …) before failing — retrying it in place with the
 * recorded model after a model switch would silently erase that output, so callers must fall
 * back to ordinary regenerate. Also requires the persisted row model — when a non-default model
 * was deleted the row loses its model foreign key while a snapshot may remain, and passing a
 * snapshot-reconstructed id would fail Main's exact model check and silently branch instead.
 * Unknown parts (not supplied by the caller) are treated as unsafe: without them there is no
 * evidence the reset-on-retry path would not discard output.
 */
export function isInPlaceRetryableAssistantMessage(
  message: Pick<MessageListItem, 'role' | 'status' | 'recordedModelId'>,
  parts?: readonly CherryMessagePart[]
): boolean {
  return (
    message.role === 'assistant' &&
    message.status === 'error' &&
    !!getRecordedModelId(message) &&
    parts !== undefined &&
    !hasPartialAssistantOutput(parts)
  )
}

export function createMessageExportView(
  message: MessageListItem,
  parts: CherryMessagePart[],
  priorCitationParts?: readonly CherryMessagePart[]
): MessageExportView {
  const model = getMessageListItemModel(message)
  return {
    id: message.id,
    role: message.role,
    assistantId: message.assistantId,
    topicId: message.topicId,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    status: message.status,
    modelId: message.modelId,
    model,
    messageSnapshot: message.messageSnapshot,
    parentId: message.parentId,
    siblingsGroupId: message.siblingsGroupId,
    stats: message.stats,
    parts,
    ...(priorCitationParts?.length ? { priorCitationParts } : {})
  }
}
