import type { Api, AssistantMessage, Model, TranscriptContext } from '@earendil-works/pi-ai'

import { selectToolContinuation } from '../../provider/replayRoute'

export type ReplayAssistantMessage = AssistantMessage & {
  cherryReplayRouteId?: string
  cherryRequiresToolReasoning?: boolean
}

export interface PendingPiReplay {
  message: ReplayAssistantMessage
  plainReasoningOnly: boolean
}

export function getPendingPiReplay(context: TranscriptContext): PendingPiReplay | undefined {
  const active = context.messages.slice(context.messages.findLastIndex((message) => message.role === 'user') + 1)
  const results = new Set(active.flatMap((message) => (message.role === 'toolResult' ? [message.toolCallId] : [])))
  const steps = active
    .filter((message) => message.role === 'assistant')
    .map((message) => {
      const source = message as ReplayAssistantMessage
      const hasBoundState = source.content.some((part) =>
        part.type === 'thinking'
          ? Boolean(part.thinkingSignature || part.redacted)
          : part.type === 'text'
            ? Boolean(part.textSignature)
            : Boolean(part.thoughtSignature)
      )
      const hasPlainState = Boolean(
        source.cherryRequiresToolReasoning &&
        source.content.some((part) => part.type === 'thinking' && Boolean(part.thinking))
      )
      return {
        source,
        hasBoundState,
        toolCallIds: source.content.flatMap((part) => (part.type === 'toolCall' ? [part.id] : [])),
        requiredRoutes:
          source.cherryReplayRouteId && (hasBoundState || hasPlainState) ? [source.cherryReplayRouteId] : []
      }
    })
  const selected = selectToolContinuation(steps, results)
  if (!selected) return undefined
  const plainReasoningOnly = steps
    .filter((step) => step.requiredRoutes.length > 0 && step.toolCallIds.some((id) => results.has(id)))
    .every((step) => !step.hasBoundState)
  return { message: selected.source, plainReasoningOnly }
}

export function getPendingPiReplayMessage(context: TranscriptContext): ReplayAssistantMessage | undefined {
  return getPendingPiReplay(context)?.message
}

export function getForeignPiToolOrdinals(context: TranscriptContext, routeId: string): ReadonlySet<number> {
  const ordinals = new Set<number>()
  let ordinal = 0
  for (const message of context.messages) {
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    const source = (message as ReplayAssistantMessage).cherryReplayRouteId
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue
      if (source && source !== routeId) ordinals.add(ordinal)
      ordinal++
    }
  }
  return ordinals
}

export function preparePiReplay(context: TranscriptContext, model: Model<Api>, routeId: string): TranscriptContext {
  const messages = context.messages.map((message) => {
    if (message.role !== 'assistant') return message
    const sourceRoute = (message as ReplayAssistantMessage).cherryReplayRouteId
    if (!sourceRoute) return message
    if (sourceRoute === routeId) return { ...message, provider: model.provider, api: model.api, model: model.id }
    // Let the native serializer remove signatures and normalize tool IDs together with their results.
    return { ...message, provider: 'cherry-replay/foreign' }
  })
  return { ...context, messages }
}
