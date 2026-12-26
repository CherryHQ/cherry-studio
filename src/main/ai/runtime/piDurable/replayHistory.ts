import type { Api, AssistantMessage, ImageContent, Model, TextContent, TranscriptContext } from '@earendil-works/pi-ai'

import { decideContinuationRoute } from '../../replay/routePolicy'
import type { ActiveToolStep, ReplayBinding } from '../../replay/types'

export type ReplayAssistantMessage = AssistantMessage & {
  cherryReplayRouteId?: string
  cherryRequiresToolReasoning?: boolean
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

export interface ReplayToolSignature {
  toolCallId: string
  toolName: string
  thoughtSignature: string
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

export function getSameRoutePiToolSignatures(
  context: TranscriptContext,
  routeId: string
): ReadonlyMap<number, ReplayToolSignature> {
  const signatures = new Map<number, ReplayToolSignature>()
  let ordinal = 0
  for (const message of context.messages) {
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    const source = (message as ReplayAssistantMessage).cherryReplayRouteId
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue
      if (source === routeId && typeof part.thoughtSignature === 'string' && part.thoughtSignature.trim()) {
        signatures.set(ordinal, {
          toolCallId: part.id,
          toolName: part.name.trim(),
          thoughtSignature: part.thoughtSignature
        })
      }
      ordinal++
    }
  }
  return signatures
}

function sanitizeNullBytes(text: string): string {
  if (!text.includes('\0')) return text
  const stripped = text.replaceAll('\0', '')
  return stripped.length > 0 ? stripped : '\\u0000'
}

function sanitizePiTextBlocks<T extends TextContent | ImageContent>(content: T[]): T[] {
  let changed = false
  const next = content.map((block) => {
    if (block.type !== 'text' || block.textSignature !== undefined || !block.text.includes('\0')) return block
    changed = true
    return { ...block, text: sanitizeNullBytes(block.text) }
  })
  return changed ? next : content
}

export function preparePiReplay(context: TranscriptContext, model: Model<Api>, routeId: string): TranscriptContext {
  const messages = context.messages.map((message) => {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        const content = sanitizeNullBytes(message.content)
        return content !== message.content ? { ...message, content } : message
      }
      const content = sanitizePiTextBlocks(message.content)
      return content !== message.content ? { ...message, content } : message
    }
    if (message.role === 'toolResult') {
      const content = sanitizePiTextBlocks(message.content)
      return content !== message.content ? { ...message, content } : message
    }
    if (message.role !== 'assistant') return message
    const sourceRoute = (message as ReplayAssistantMessage).cherryReplayRouteId
    if (!sourceRoute) return message
    if (sourceRoute === routeId) return { ...message, provider: model.provider, api: model.api, model: model.id }
    // Let the native serializer remove signatures and normalize tool IDs together with their results.
    return { ...message, provider: 'cherry-replay/foreign' }
  })
  return { ...context, messages }
}
