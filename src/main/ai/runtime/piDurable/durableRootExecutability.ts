import type { Storage } from '@earendil-works/pi-durable'

import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'

import { capturePiConnectionSnapshot, PiInvalidConnectionSnapshotError } from '../pi/piConnectionSignature'
import type { AgentRuntimeConnectInput } from '../types'
import { readDurableRequest } from './durableRequest'

export type DurableRootExecutability =
  | { kind: 'executable'; input: AgentRuntimeConnectInput }
  | { kind: 'unresumable'; reason: 'no_model'; detail: string; modelId?: string }

function formatMissingModelDetail(modelId: string): string {
  if (isUniqueModelId(modelId)) {
    const parsed = parseUniqueModelId(modelId)
    return `Model ${parsed.providerId}/${parsed.modelId} is unavailable because it was deleted`
  }
  return `Model ${modelId} is unavailable`
}

export async function inspectDurableRootExecutability(
  context: AgentSessionContextRow,
  storage: Storage
): Promise<DurableRootExecutability> {
  const session = agentSessionService.getById(context.sessionId)
  const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
  const saved = context.nativeThreadId ? await readDurableRequest(storage, context.nativeThreadId) : undefined
  const modelId = (saved && saved.modelId) || session.model || agent?.model
  if (!agent) {
    return {
      kind: 'unresumable',
      reason: 'no_model',
      detail: 'Agent configuration is unavailable because the agent was deleted',
      ...(modelId && { modelId })
    }
  }
  if (!modelId) {
    return {
      kind: 'unresumable',
      reason: 'no_model',
      detail: 'Model is unavailable because it was deleted or is no longer configured'
    }
  }
  if (!isUniqueModelId(modelId)) {
    return {
      kind: 'unresumable',
      reason: 'no_model',
      detail: formatMissingModelDetail(modelId),
      modelId
    }
  }
  try {
    const snapshot = await capturePiConnectionSnapshot(session.id, agent.id, modelId, saved?.knowledgeBaseIds)
    if (!isPiCompatibleModel(snapshot.provider, snapshot.model)) {
      const parsed = parseUniqueModelId(modelId)
      return {
        kind: 'unresumable',
        reason: 'no_model',
        detail: `Model ${parsed.providerId}/${parsed.modelId} is unavailable for Pi Durable`,
        modelId
      }
    }
  } catch (error) {
    if (
      error instanceof PiInvalidConnectionSnapshotError ||
      (isDataApiError(error) &&
        (error.code === ErrorCode.NOT_FOUND ||
          (error.code === ErrorCode.INVALID_OPERATION && error.message.toLowerCase().includes('retired'))))
    ) {
      return {
        kind: 'unresumable',
        reason: 'no_model',
        detail: formatMissingModelDetail(modelId),
        modelId
      }
    }
    throw error
  }
  return {
    kind: 'executable',
    input: {
      sessionId: session.id,
      branchHead: context.anchorMessageId ?? undefined,
      agentId: agent.id,
      modelId,
      ...saved
    }
  }
}
