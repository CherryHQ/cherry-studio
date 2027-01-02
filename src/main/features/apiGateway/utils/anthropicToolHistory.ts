import { isDeepStrictEqual } from 'node:util'

import type { MessageParam, ToolResultBlockParam, ToolUseBlockParam } from '@anthropic-ai/sdk/resources/messages'

export interface AnthropicToolBlockLocation {
  messageIndex: number
  contentIndex: number
}

export type AnthropicToolHistoryNormalizationResult =
  | { status: 'unchanged'; messages: MessageParam[] }
  | {
      status: 'repaired'
      messages: MessageParam[]
      duplicateToolUseCount: number
      duplicateToolResultCount: number
    }
  | {
      status: 'conflict'
      toolUseId: string
      reason: 'different-call' | 'cross-turn-reuse' | 'different-result'
      firstLocation: AnthropicToolBlockLocation
      duplicateLocation: AnthropicToolBlockLocation
    }

interface SeenBlock<T> {
  block: T
  location: AnthropicToolBlockLocation
}

export function hasToolId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0
}

export function normalizeAnthropicToolHistory(messages: MessageParam[]): AnthropicToolHistoryNormalizationResult {
  const seenToolUses = new Map<string, SeenBlock<ToolUseBlockParam>>()
  const seenToolResults = new Map<string, SeenBlock<ToolResultBlockParam>>()
  const pendingReuses = new Map<string, Extract<AnthropicToolHistoryNormalizationResult, { status: 'conflict' }>>()
  const duplicateIndexes = new Map<number, Set<number>>()
  let duplicateToolUseCount = 0
  let duplicateToolResultCount = 0

  const markDuplicate = (messageIndex: number, contentIndex: number): void => {
    const messageDuplicates = duplicateIndexes.get(messageIndex)
    if (messageDuplicates) {
      messageDuplicates.add(contentIndex)
    } else {
      duplicateIndexes.set(messageIndex, new Set([contentIndex]))
    }
  }

  for (const [messageIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue

    for (const [contentIndex, block] of message.content.entries()) {
      const duplicateLocation = { messageIndex, contentIndex }

      if (block.type === 'tool_use') {
        if (!hasToolId(block.id)) continue
        const first = seenToolUses.get(block.id)
        if (!first) {
          seenToolUses.set(block.id, { block, location: duplicateLocation })
          continue
        }
        if (first.location.messageIndex !== messageIndex) {
          const conflict = {
            status: 'conflict',
            toolUseId: block.id,
            reason: 'cross-turn-reuse',
            firstLocation: first.location,
            duplicateLocation
          } as const
          // ReplayToolIds separates completed pairs during conversion. Keep rejecting overlapping calls.
          const result = seenToolResults.get(block.id)
          if (!result || result.location.messageIndex <= first.location.messageIndex) return conflict

          pendingReuses.set(block.id, conflict)
          seenToolUses.set(block.id, { block, location: duplicateLocation })
          seenToolResults.delete(block.id)
          continue
        }
        if (!isDeepStrictEqual(first.block, block)) {
          return {
            status: 'conflict',
            toolUseId: block.id,
            reason: 'different-call',
            firstLocation: first.location,
            duplicateLocation
          }
        }

        markDuplicate(messageIndex, contentIndex)
        duplicateToolUseCount += 1
      } else if (block.type === 'tool_result') {
        if (!hasToolId(block.tool_use_id)) continue
        const first = seenToolResults.get(block.tool_use_id)
        if (!first) {
          pendingReuses.delete(block.tool_use_id)
          seenToolResults.set(block.tool_use_id, { block, location: duplicateLocation })
          continue
        }
        if (!isDeepStrictEqual(first.block, block)) {
          return {
            status: 'conflict',
            toolUseId: block.tool_use_id,
            reason: 'different-result',
            firstLocation: first.location,
            duplicateLocation
          }
        }

        markDuplicate(messageIndex, contentIndex)
        duplicateToolResultCount += 1
      }
    }
  }

  // A reused ID without a new result is still ambiguous.
  const unfinished = pendingReuses.values().next().value
  if (unfinished) return unfinished

  if (duplicateIndexes.size === 0) return { status: 'unchanged', messages }

  return {
    status: 'repaired',
    messages: messages.map((message, messageIndex) => {
      const messageDuplicates = duplicateIndexes.get(messageIndex)
      if (!messageDuplicates || !Array.isArray(message.content)) return message
      return {
        ...message,
        content: message.content.filter((_, contentIndex) => !messageDuplicates.has(contentIndex))
      }
    }),
    duplicateToolUseCount,
    duplicateToolResultCount
  }
}
