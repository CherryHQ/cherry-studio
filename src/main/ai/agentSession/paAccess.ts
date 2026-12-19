import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { DataApiErrorFactory } from '@shared/data/api/errors'

export type SessionAccess =
  | { kind: 'ordinary' }
  | { kind: 'coordinator-input' }
  | { kind: 'work-card'; workRef: string }
  | { kind: 'authorized-delivery'; deliveryId: string; turnRef?: string }

export const ordinarySessionAccess = { kind: 'ordinary' } as const

/** The caller is a Main-owned entry point. Never pass through renderer-supplied access. */
export function assertSessionAccess(sessionId: string, access: SessionAccess): void {
  switch (access.kind) {
    case 'ordinary':
      if (personalAssistantService.getPurpose(sessionId) === 'ordinary') return
      break
    case 'coordinator-input':
      if (personalAssistantService.getGlobalBinding()?.mainSessionId === sessionId) return
      break
    case 'authorized-delivery': {
      const target = personalAssistantService.getDeliveryTarget(sessionId, access.deliveryId)
      if (
        !target?.envelope ||
        target.envelope.receiver.sessionId !== sessionId ||
        target.envelope.receiver.agentId !== target.agentId
      )
        break
      if (
        target.status !== 'accepted' &&
        !(target.status === 'delivering' && access.turnRef && target.turnRef === access.turnRef)
      )
        break
      const binding = personalAssistantService.getGlobalBinding()
      if (
        binding?.mainSessionId === target.envelope.sender.sessionId &&
        binding.agentId === target.envelope.sender.agentId
      )
        return
      break
    }
    case 'work-card':
      break
  }
  throw DataApiErrorFactory.notFound('Session', sessionId)
}

export function assertOrdinarySessionTopic(topicId: string): void {
  if (isAgentSessionTopic(topicId)) assertSessionAccess(extractAgentSessionId(topicId), ordinarySessionAccess)
}

declare const trustedTurnBrand: unique symbol

type TurnIdentity<Permission> = {
  agentId: string
  sessionId: string
  contextId: string
  nativeRoot: string
  turnRef: string
  sourceRef: string
  permission: Permission
}

export type TrustedTurn<Permission = unknown> = Readonly<TurnIdentity<Permission>> & { [trustedTurnBrand]: true }
