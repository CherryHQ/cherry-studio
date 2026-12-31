import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai'

import { decideContinuationRoute } from '../../replay/routePolicy'
import type { ActiveToolStep, ReplayBinding } from '../../replay/types'

export type ReplayAssistantSource =
  | { sourceType: 'url'; id: string; url: string; title?: string }
  | { sourceType: 'document'; id: string; mediaType: string; title: string; filename?: string }

export type ReplayAssistantFile = {
  mediaType: string
  base64: string
}

export type ReplayAssistantMessage = AssistantMessage & {
  cherryReplayRouteId?: string
  cherryRequiresToolReasoning?: boolean
  cherrySources?: ReplayAssistantSource[]
  cherryFiles?: ReplayAssistantFile[]
}

export function getPendingPiReplay(
  context: TranscriptContext,
  options?: { targetRequiresPlainReasoning?: boolean }
): ReplayAssistantMessage | undefined {
  const targetRequiresPlainReasoning = options?.targetRequiresPlainReasoning ?? true
  const active = context.messages.slice(context.messages.findLastIndex((message) => message.role === 'user') + 1)
  const results = new Set(active.flatMap((message) => (message.role === 'toolResult' ? [message.toolCallId] : [])))
  const steps: ActiveToolStep<ReplayAssistantMessage>[] = active
    .filter((message) => message.role === 'assistant')
    .flatMap((message) => {
      const source = message as ReplayAssistantMessage
      if (!source.cherryReplayRouteId) return []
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
      const binding: ReplayBinding = hasBoundState ? 'opaque-state' : hasPlainState ? 'plain-reasoning' : 'none'
      if (binding === 'none') return []
      return [
        {
          routeId: source.cherryReplayRouteId,
          binding,
          toolCallIds: source.content.flatMap((part) => (part.type === 'toolCall' ? [part.id] : [])),
          target: source
        }
      ]
    })
  const decision = decideContinuationRoute({ steps, completedToolCallIds: results, targetRequiresPlainReasoning })
  return decision.kind === 'pin-origin' ? decision.target : undefined
}

export function sanitizeNullBytes(text: string): string {
  if (!text.includes('\0')) return text
  const stripped = text.replaceAll('\0', '')
  return stripped.length > 0 ? stripped : '\\u0000'
}
