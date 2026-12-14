import { createHash } from 'node:crypto'

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources/messages'

import type { ClaudeCodeReplayState } from '@data/db/schemas/agentSessionClaudeCodeReplay'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { decideContinuationRoute, ToolContinuationRouteError } from '@main/ai/replay/routePolicy'
import { type ActiveToolStep, maxReplayBinding, readReplayBinding, type ReplayBinding } from '@main/ai/replay/types'
import type { EndpointType } from '@shared/data/types/model'

export interface ClaudeCodeReplayBlock {
  block: ContentBlockParam
  metadata?: SharedV3ProviderMetadata
}

function blockIdentity(block: ContentBlockParam): unknown[] | undefined {
  switch (block.type) {
    case 'tool_use':
      return [block.type, block.id, block.name, block.input]
    case 'thinking':
      return [block.type, block.signature, block.thinking]
    case 'redacted_thinking':
      return [block.type, block.data]
    case 'text':
      return [block.type, block.text]
    default:
      return undefined
  }
}

function fingerprint(values: unknown[]): string {
  const canonical = JSON.stringify(values, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, (value as Record<string, unknown>)[key]])
        )
      : value
  )
  return createHash('sha256').update(canonical).digest('hex')
}

function blockKeys(blocks: readonly ContentBlockParam[]): Array<string | undefined> {
  const identities = blocks.map(blockIdentity)
  const assistantKey = fingerprint(identities)
  return blocks.map((block, index) => {
    const identity = identities[index]
    if (!identity) return undefined
    const hasIdentity =
      block.type === 'tool_use' || block.type === 'redacted_thinking' || (block.type === 'thinking' && block.signature)
    // An empty reasoning block needs its assistant response to identify it.
    return hasIdentity ? fingerprint(identity) : `${assistantKey}:${index}`
  })
}

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g

function hasVisibleUserText(text: string): boolean {
  return text.replace(SYSTEM_REMINDER_RE, '').trim().length > 0
}

function isUserTurnMessage({ role, content }: MessageParam): boolean {
  if (role !== 'user') return false
  if (typeof content === 'string') return hasVisibleUserText(content)
  return content.some((block) =>
    block.type === 'tool_result' ? false : block.type === 'text' ? hasVisibleUserText(block.text) : true
  )
}

export function saveClaudeCodeReplay(
  sessionId: string,
  modelAddress: string,
  endpointType: EndpointType | undefined,
  blocks: readonly ClaudeCodeReplayBlock[]
): void {
  let required: SharedV3ProviderMetadata['cherry'] | undefined
  let strongest: ReplayBinding = 'none'
  for (const { metadata } of blocks) {
    const binding = readReplayBinding(metadata?.cherry)
    if (binding !== 'none' && maxReplayBinding(strongest, binding) !== strongest) {
      strongest = binding
      required = metadata?.cherry
    }
  }
  const keys = blockKeys(blocks.map(({ block }) => block))
  const entries = blocks.flatMap<[string, ClaudeCodeReplayState | null]>(({ block, metadata }, index) => {
    const key = keys[index]
    if (!key) return []
    const state =
      block.type === 'tool_use' && typeof metadata?.cherry?.replayRouteId !== 'string' && required
        ? { cherry: required }
        : metadata
    return [
      [
        key,
        typeof state?.cherry?.replayRouteId === 'string'
          ? { modelAddress, ...(endpointType && { endpointType }), metadata: state }
          : null
      ]
    ]
  })
  if (entries.length) agentSessionContextService.saveClaudeCodeReplay(sessionId, entries)
}

export function readClaudeCodeReplay(
  sessionId: string,
  messages: readonly MessageParam[],
  options?: { targetRequiresPlainReasoning?: boolean }
) {
  const targetRequiresPlainReasoning = options?.targetRequiresPlainReasoning ?? true
  const incomingKeys = new Map<ContentBlockParam, string>()
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue
    const blockIds = blockKeys(message.content)
    for (const [index, block] of message.content.entries()) {
      const key = blockIds[index]
      if (!key) continue
      if (seen.has(key)) repeated.add(key)
      else seen.add(key)
      incomingKeys.set(block, key)
    }
  }

  const states = incomingKeys.size ? agentSessionContextService.readClaudeCodeReplay(sessionId, [...seen]) : undefined
  const getState = (block: ContentBlockParam) => {
    const key = incomingKeys.get(block)
    if (!key) return undefined
    const state = states?.get(key)
    return state && repeated.has(key) ? 'ambiguous' : state
  }
  const currentTurn = messages.findLastIndex(isUserTurnMessage)
  const completed = new Set<string>()
  for (const { role, content } of messages.slice(currentTurn + 1)) {
    if (role === 'user' && Array.isArray(content)) {
      for (const block of content) if (block.type === 'tool_result') completed.add(block.tool_use_id)
    }
  }
  const steps: ActiveToolStep<ClaudeCodeReplayState>[] = messages
    .slice(currentTurn + 1)
    .flatMap(({ role, content }) => {
      if (role !== 'assistant' || typeof content === 'string') return []
      const toolCallIds = content.flatMap((block) => (block.type === 'tool_use' ? [block.id] : []))
      return content.flatMap((block) => {
        const source = getState(block)
        if (source === 'ambiguous') {
          if (block.type === 'tool_use' && completed.has(block.id)) throw new ToolContinuationRouteError()
          return []
        }
        const cherry = source?.metadata.cherry
        const routeId = cherry?.replayRouteId
        const binding = readReplayBinding(cherry)
        return source && typeof routeId === 'string' && binding !== 'none'
          ? [{ routeId, binding, toolCallIds, target: source }]
          : []
      })
    })
  const decision = decideContinuationRoute({ steps, completedToolCallIds: completed, targetRequiresPlainReasoning })
  return {
    getMetadata: (block: ContentBlockParam) => {
      const state = getState(block)
      return state === 'ambiguous' ? null : state?.metadata
    },
    continuation: decision.kind === 'pin-origin' ? { source: decision.target, routeId: decision.routeId } : undefined
  }
}
