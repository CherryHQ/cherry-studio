import type { LanguageModelV3Message, LanguageModelV3Prompt } from '@ai-sdk/provider'

export interface ContextShiftPlan {
  readonly droppableRounds: readonly (readonly number[])[]
  dropOldestRounds(count: number): LanguageModelV3Prompt
}

export interface ContextShiftBudget {
  readonly hardLimit: number
  readonly shiftTarget: number
}

/** Exclude synthetic user messages emitted by routeToolResultMedia (mirrors replay/routePolicy.ts). */
export function isRealUserMessage(
  message: LanguageModelV3Message
): message is Extract<LanguageModelV3Message, { role: 'user' }> {
  return message.role === 'user' && message.providerOptions?.cherry?.toolResultMedia !== true
}

/**
 * Group pre-tail non-system messages into complete droppable rounds so dropping a prefix
 * preserves all system messages, the latest user turn, and tool-call/tool-result pairs.
 */
export function planContextShift(prompt: LanguageModelV3Prompt): ContextShiftPlan {
  const lastUserIdx = prompt.findLastIndex(isRealUserMessage)
  if (lastUserIdx <= 0) {
    return { droppableRounds: [], dropOldestRounds: () => prompt }
  }

  const requiredToolCallIds = new Set<string>()
  for (let index = lastUserIdx; index < prompt.length; index++) {
    const message = prompt[index]
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type === 'tool-result') requiredToolCallIds.add(part.toolCallId)
    }
  }

  const rounds: number[][] = []
  const toolCallToRound = new Map<string, number>()

  for (let index = 0; index < lastUserIdx; index++) {
    const message = prompt[index]
    if (message.role === 'system') continue

    if (isRealUserMessage(message)) {
      rounds.push([index])
      continue
    }

    if (rounds.length === 0) {
      rounds.push([index])
    } else {
      rounds[rounds.length - 1].push(index)
    }

    let currentRoundIdx = rounds.length - 1
    if (message.role === 'tool') {
      let minRoundIdx = currentRoundIdx
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue
        const callRound = toolCallToRound.get(part.toolCallId)
        if (callRound !== undefined && callRound < minRoundIdx) {
          minRoundIdx = callRound
        }
      }
      if (minRoundIdx < currentRoundIdx) {
        const merged = rounds.slice(minRoundIdx).flat()
        rounds.splice(minRoundIdx, rounds.length - minRoundIdx, merged)
        for (const [toolCallId, roundIdx] of toolCallToRound) {
          if (roundIdx > minRoundIdx) toolCallToRound.set(toolCallId, minRoundIdx)
        }
        currentRoundIdx = minRoundIdx
      }
    } else if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'tool-call') toolCallToRound.set(part.toolCallId, currentRoundIdx)
      }
    }
  }

  let pinnedFrom = rounds.length
  const addToolResultIds = (round: number[]) => {
    for (const msgIdx of round) {
      const message = prompt[msgIdx]
      if (message.role !== 'tool') continue
      for (const part of message.content) {
        if (part.type === 'tool-result') requiredToolCallIds.add(part.toolCallId)
      }
    }
  }
  const providesRequiredToolCall = (round: number[]) =>
    round.some((msgIdx) => {
      const message = prompt[msgIdx]
      return (
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'tool-call' && requiredToolCallIds.has(part.toolCallId))
      )
    })

  for (let r = rounds.length - 1; r >= 0; r--) {
    if (providesRequiredToolCall(rounds[r])) {
      for (let k = r; k < pinnedFrom; k++) addToolResultIds(rounds[k])
      pinnedFrom = r
    }
  }

  const droppableRounds = rounds.slice(0, pinnedFrom)

  return {
    droppableRounds,
    dropOldestRounds(count: number): LanguageModelV3Prompt {
      const toDrop = Math.max(0, Math.min(Math.floor(count), droppableRounds.length))
      if (toDrop === 0) return prompt
      const dropped = new Set<number>()
      for (let i = 0; i < toDrop; i++) {
        for (const msgIdx of droppableRounds[i]) dropped.add(msgIdx)
      }
      return prompt.filter((_, idx) => !dropped.has(idx))
    }
  }
}

export function resolveContextShiftBudget(
  slotContext: number,
  maxOutputTokens?: number
): ContextShiftBudget | undefined {
  if (!Number.isInteger(slotContext) || slotContext <= 1) return undefined
  const hardLimit = slotContext - 1
  const reserve =
    typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? Math.min(Math.floor(maxOutputTokens), Math.floor(slotContext * 0.25))
      : Math.min(512, Math.floor(slotContext * 0.2))
  const shiftTarget = Math.max(1, Math.min(hardLimit, slotContext - reserve))
  return { hardLimit, shiftTarget }
}
