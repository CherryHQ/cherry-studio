/**
 * Per-task token-budget resolution and guards for #25333, shared by the
 * stream-building path (`buildAgentParams`), turn-start compaction
 * (`PersistentChatContextProvider`), and in-loop compaction. Kept in a leaf
 * module so those callers never import `buildAgentParams` (and its feature
 * graph) just to resolve the same cap.
 */
import { application } from '@application'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { loggerService } from '@logger'
import {
  resolveTaskTokenBudget as resolveSharedTaskTokenBudget,
  shouldTripTokenBudget
} from '@shared/ai/taskTokenControl'
import type { Assistant } from '@shared/data/types/assistant'

import { createTaskTokenBudgetReachedError } from '../loop/toolLoopTermination'

const logger = loggerService.withContext('taskTokenBudget')

/**
 * Effective per-task token budget for #25333. An enabled per-assistant
 * override (`enableTaskTokenBudget`) replaces the global preference
 * entirely — including an explicit `0`, which means "unlimited for this
 * assistant" instead of silently inheriting the global cap. With the
 * override disabled, the global `chat.task.token_budget` preference
 * applies (0 / missing = unlimited there too). Fail-open: preference
 * read errors mean unlimited.
 *
 * Scope: Assistant chat turns only. Caller-owned requests (Pi Agent, API
 * gateway) keep their existing uncapped behavior and never consult this.
 */
export function resolveTaskTokenBudget(assistant: Assistant | undefined): number | undefined {
  const assistantEnabled = assistant?.settings?.enableTaskTokenBudget ?? false
  const assistantBudget = assistant?.settings?.taskTokenBudget
  if (assistantEnabled) {
    return resolveSharedTaskTokenBudget({ assistantBudget })
  }
  try {
    const globalBudget = application.get('PreferenceService').get('chat.task.token_budget') as unknown
    return resolveSharedTaskTokenBudget({
      globalBudget: typeof globalBudget === 'number' ? globalBudget : undefined
    })
  } catch {
    return undefined
  }
}

/**
 * Tokens already recorded against this task's message before this stream:
 * an approval resume starts with empty `steps`, and turn-start compaction
 * summaries are persisted against the placeholder before the stream starts,
 * so seeding the budget stop with the persisted usage projection keeps the
 * cap task-wide in both cases. Fail-open: unreadable usage means zero.
 *
 * An in-place retry reuses the same message row, so the projection also
 * contains the failed attempt's usage. `resetAssistantForRetry` stamps that
 * pre-retry total as a baseline on the row; subtracting it keeps the seed
 * scoped to the current attempt (a retry that pauses for approval must not
 * be pre-charged with the attempt that already failed).
 */
export function resolveTaskBudgetPriorUsedTokens(messageId: string | undefined, baselineOverride?: number): number {
  if (!messageId) return 0
  try {
    const projection = aiUsageRecordService.getMessageUsageProjection({ kind: 'chat', id: messageId })
    const total = projection.totalTokens ?? (projection.inputTokens ?? 0) + (projection.outputTokens ?? 0)
    // An override wins over the stamped baseline: the retry path captures the
    // pre-retry total BEFORE its turn-start fold runs and only stamps it via
    // `resetAssistantForRetry` afterwards, so a fold-time seed read from the
    // row would still carry the previous attempt's baseline (or none) and
    // pre-charge the failed attempt to the new one.
    const baseline =
      typeof baselineOverride === 'number' && Number.isFinite(baselineOverride) && baselineOverride >= 0
        ? baselineOverride
        : aiUsageRecordService.getMessageTaskTokenBudgetBaseline({ kind: 'chat', id: messageId })
    const attemptUsed = total - (Number.isFinite(baseline) && baseline > 0 ? baseline : 0)
    return Number.isFinite(attemptUsed) && attemptUsed > 0 ? Math.floor(attemptUsed) : 0
  } catch (error) {
    logger.warn('Failed to read prior task token usage; starting budget from zero', { error })
    return 0
  }
}

/**
 * Pre-stream budget guard (#25333): no billed model call starts once the
 * seeded task usage has reached the cap — whether the seed came from an
 * approval-requesting step, turn-start compaction on a fresh submit, or
 * pre-retry compaction recorded against the reused reply row. The AI SDK
 * opens the first model request (and replays an approved local call) before
 * evaluating `stopWhen`, so the seed alone cannot stop that spend. Throws
 * the same terminal error the stop condition reports, before any stream
 * starts. Exported for unit testing.
 */
export function assertTaskTokenBudgetAllowsStreamStart(input: {
  budgetTokens: number | undefined
  priorUsedTokens: number
}): void {
  if (shouldTripTokenBudget(input.priorUsedTokens, input.budgetTokens)) {
    throw createTaskTokenBudgetReachedError()
  }
}

/**
 * Build an assertion for multi-call auxiliary paths (compaction chunks,
 * repair retries) that runs BEFORE each billed call: once the caller's
 * live usage total (`getUsedTokens`, which must include every charge
 * already reported by those calls) reaches the cap, the next call is
 * refused with the canonical budget error instead of being billed.
 * Returns `undefined` when no finite cap applies.
 */
export function createTaskTokenBudgetAssert(input: {
  budgetTokens: number | undefined
  getUsedTokens: () => number
}): (() => void) | undefined {
  if (input.budgetTokens === undefined) return undefined
  const { budgetTokens, getUsedTokens } = input
  return () => {
    if (shouldTripTokenBudget(getUsedTokens(), budgetTokens)) {
      throw createTaskTokenBudgetReachedError()
    }
  }
}
