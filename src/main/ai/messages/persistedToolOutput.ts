import { isToolUIPart } from 'ai'

import { application } from '@application'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { fileEntryService } from '@data/services/FileEntryService'
import { messageService } from '@data/services/MessageService'
import { loggerService } from '@logger'
import { childTimelines } from '@main/ai/agentSession/childTimelines'
import { inflateEntities, isToolOutputBlobEntry, reconstructOutput } from '@main/ai/contextBuild/toolOutputStore'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import type { DeferredToolResultRef, PersistedToolOutput, PersistedToolOutputBlobRef } from '@shared/ai/transport'
import { blobRefsOf, isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

const logger = loggerService.withContext('ai:persistedToolOutput')

/** Resolve the live value first, then locate the archive row by stable part identity. */
export function resolveToolResultRead({ topicId, messageId, toolCallId, partId }: DeferredToolResultRef) {
  const manager = application.get('AiStreamManager')
  const live = partId
    ? manager.getDeferredToolOutput(topicId, toolCallId, messageId, partId)
    : manager.getDeferredToolOutput(topicId, toolCallId, messageId)
  if (live.found || !partId || !isAgentSessionTopic(topicId)) return { live, messageId }
  const sessionId = extractAgentSessionId(topicId)
  const child = childTimelines.toolResult(sessionId, partId, toolCallId)
  if (child) return { live: child, messageId }
  const owner = agentSessionMessageService.resolveToolResultMessageId(sessionId, partId, toolCallId)
  return owner ? { live, messageId: owner } : undefined
}

/** Resolve the full unprojected tool part from active streams, child threads, or persisted storage. */
export function resolveToolPartRead({
  topicId,
  messageId,
  toolCallId,
  partId
}: DeferredToolResultRef): { found: true; part: CherryMessagePart } | { found: false } {
  try {
    const manager = application.get('AiStreamManager')
    const live = partId
      ? manager.getDeferredToolPart?.(topicId, toolCallId, messageId, partId)
      : manager.getDeferredToolPart?.(topicId, toolCallId, messageId)
    if (live?.found) return live

    if (isAgentSessionTopic(topicId)) {
      const sessionId = extractAgentSessionId(topicId)
      if (partId) {
        const child = childTimelines.toolPart(sessionId, partId, toolCallId)
        if (child?.found) return child
        const owner = agentSessionMessageService.resolveToolResultMessageId(sessionId, partId, toolCallId)
        if (!owner) return { found: false }
        return agentSessionMessageService.getSessionToolPart(sessionId, owner, toolCallId, partId)
      }
      return agentSessionMessageService.getSessionToolPart(sessionId, messageId, toolCallId)
    }

    const message = messageService.getById(messageId)
    if ('topicId' in message && message.topicId !== topicId) return { found: false }
    for (const part of message.data.parts ?? []) {
      if (isToolUIPart(part) && part.toolCallId === toolCallId) {
        return { found: true, part }
      }
    }
  } catch (error) {
    logger.warn('persisted tool part lookup failed', { topicId, messageId, toolCallId, error })
  }
  return { found: false }
}

export async function findPersistedToolOutput(
  topicId: string,
  messageId: string,
  toolCallId: string,
  hydrate = true,
  partId?: string
): Promise<{ found: true; output: unknown } | { found: false }> {
  try {
    if (isAgentSessionTopic(topicId)) {
      const sessionId = extractAgentSessionId(topicId)
      const direct = agentSessionMessageService.getSessionToolOutput(sessionId, messageId, toolCallId, partId)
      if (direct.found && hydrate && isPersistedToolOutput(direct.output)) {
        return { found: true, output: await resolvePersistedToolOutput(direct.output) }
      }
      return direct
    }
    const message = messageService.getById(messageId)
    if ('topicId' in message && message.topicId !== topicId) return { found: false }
    const parts = message.data.parts
    for (const part of parts ?? []) {
      if (!isToolUIPart(part) || part.state !== 'output-available') continue
      if (part.toolCallId !== toolCallId) continue
      if (isPersistedToolOutput(part.output)) {
        return { found: true, output: hydrate ? await resolvePersistedToolOutput(part.output) : part.output }
      }
      if (isDeferredToolOutput(part.output)) return { found: false }
      return { found: true, output: part.output }
    }
  } catch (error) {
    // Preserve ai.tool.get_result's miss contract; readable envelopes can still
    // degrade to an excerpt when their blob is unavailable.
    logger.warn('persisted tool result lookup failed', { topicId, messageId, toolCallId, error })
  }
  return { found: false }
}

export async function resolvePersistedToolOutput(
  output: PersistedToolOutput,
  { allowExcerpt = true }: { allowExcerpt?: boolean } = {}
): Promise<unknown> {
  const ref = output.$persistedToolOutput
  const readBlob = async (blob: PersistedToolOutputBlobRef): Promise<string> => {
    try {
      const entry = fileEntryService.findById(blob.fileEntryId)
      if (!entry || !isToolOutputBlobEntry(entry)) throw new Error('entry is not a persisted tool-output blob')
      const { content } = await application.get('FileManager').read(blob.fileEntryId, { encoding: 'text' })
      return content
    } catch (error) {
      if (!allowExcerpt) throw error
      logger.warn('persisted tool output unavailable, serving excerpt', { fileEntryId: blob.fileEntryId, error })
      return `${blob.head}\n\n[persisted output no longer available — showing excerpt of ${blob.totalChars} chars]\n\n${blob.tail}`
    }
  }
  if (ref.shape === 'entities') {
    const texts = Object.fromEntries(
      await Promise.all(ref.blobRefs.map(async (blob) => [blob.key, await readBlob(blob)] as const))
    )
    return inflateEntities(ref, texts)
  }
  return reconstructOutput(ref, await readBlob(blobRefsOf(ref)[0]))
}
