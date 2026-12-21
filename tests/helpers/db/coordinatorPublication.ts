import { v7 as uuidv7 } from 'uuid'

import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { declareCoordinatorArtifacts } from '@main/ai/agentSession/coordinatorDeliverables'
import { declareUserText, type ResultAttachment, type UserMessage } from '@main/ai/agentSession/coordinatorPublication'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import type { CherryMessagePart } from '@shared/data/types/message'

/** Simulate the Pi commit in service tests which do not launch a model. */
export async function publishToUser(
  origin: TrustedTurn,
  request: UserMessage & { attachments?: readonly ResultAttachment[] }
) {
  const { attachments, message, ...options } = request
  const input = attachments
    ? {
        ...options,
        summary: message,
        artifacts: attachments.map(({ delivery_id, file_entry_id }) => ({ delivery_id, file_entry_id }))
      }
    : { ...options, message }
  const output = attachments
    ? await declareCoordinatorArtifacts(origin, input, new AbortController().signal)
    : declareUserText(origin, request)
  if (!('pa' in output) || !output.pa) throw Error('Expected a public declaration')
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    state: 'output-available',
    toolName: attachments ? 'mcp__cherry_tools__report_artifacts' : 'mcp__cherry_tools__send_to_user',
    toolCallId: uuidv7(),
    input,
    output
  }
  const existing = messages.getStoredMessageParts(origin.sessionId, origin.turnRef)
  const partId = uuidv7()
  if (
    !messages.saveCompletedMessageParts(origin.sessionId, origin.turnRef, {
      order: [...existing.map((row) => row.partId), partId],
      parts: new Map([[partId, part]])
    })
  )
    throw Error('No pending reply for test')

  return { messageId: output.pa.id }
}
