/**
 * In-loop compaction feature: a `prepareStep` hook that rewrites the
 * about-to-send prompt in place when it crosses `compress.thresholdPercent` of
 * the input room (window minus this request's output reservation). The aiCore
 * context module does the work via
 * `compactModelMessages` — it splits only on turn boundaries (never orphans a
 * tool result), preserves `system` verbatim, and returns
 * `[...system, <summary>, ...recent turns]`.
 *
 * `prepareStep`'s `messages` are complete at fire time
 * (`[...initialMessages, ...responseMessages]`), so we measure the full prompt
 * the model is about to receive. The `{ messages }` override is per-step
 * ephemeral (the loop rebuilds history each step), so the fold state is
 * cached per request (see `foldCache` below).
 * `compactModelMessages` returns the SAME array reference on a no-op, so we
 * return `undefined` then (nothing to override).
 *
 * Persistent-chat-only: excluded for agent-session topics (they manage their
 * own runtime queue) and temporary-chat topics — mirrors the budgetStop gate it
 * replaces. Having both this hook and the old budget-stop active would
 * double-compact, so budgetStop is removed in the same change.
 */
import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { LanguageModelUsage, ModelMessage } from 'ai'

import {
  compactHistory,
  compactModelMessages,
  createCompressionAdapter,
  definePlugin,
  fromAISDK,
  getContextTokens,
  groupIntoTurns,
  resolveCompressionOutputTokens,
  toAISDK
} from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import {
  COMPACTION_INPUT_SAFETY_RATIO,
  COMPACTION_MIN_INPUT_BUDGET,
  CONTEXT_COMPACT_KEEP_BUDGET_OF_TRIGGER
} from '@main/ai/constants'
import { wrapCompressionModelForUsageTracking } from '@main/ai/contextBuild/compressionUsage'
import { resolveContextWindow } from '@main/ai/contextBuild/resolveContextWindow'
import { resolveInputRoom } from '@main/ai/contextBuild/resolveInputRoom'
import { resolveRequestedMaxOutputTokens } from '@main/ai/contextBuild/resolveOutputReservation'
import { omitCompactedAnthropicThinking, usesAnthropicMessagesSdk } from '@main/ai/messages/anthropicThinking'
import { resolveModelTokenDialect, type TokenDialect } from '@main/ai/tokens/dialect'
import { estimateModelMessagesSync } from '@main/ai/tokens/footprint'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { compactionFailureReason } from '@main/ai/utils/compactionFailureReason'
import { temporaryChatService } from '@main/data/services/TemporaryChatService'
import { isAbortError } from '@main/utils/error'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { compactionAnchorChunkId } from '@shared/ai/compaction'
import { isDeepSeekModel } from '@shared/utils/model'

import {
  addAuxiliaryTokenUsage,
  isTaskTokenBudgetReachedError,
  readAuxiliaryTokensBeyondBaseline,
  sumStepUsageTokens,
  ToolLoopTerminalError
} from '../../loop/toolLoopTermination'
import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'
import {
  createTaskTokenBudgetAssert,
  resolveTaskBudgetPriorUsedTokens,
  resolveTaskTokenBudget
} from '../taskTokenBudget'
import { createOverflowRecoveryMiddleware } from './contextOverflowRecovery'

const logger = loggerService.withContext('inLoopCompaction')

/**
 * Estimate for one ModelMessage / a whole prompt, via the shared token walker.
 *
 * Deliberately measurement-free: `prepareStep` runs before EVERY step and
 * `computeKeepRecentTurns` re-walks the tail turn by turn, so this path must stay
 * synchronous and must never decode a payload. Images and audio/video therefore resolve to
 * their per-dialect constants — which is the whole point of #17837, where stringifying a
 * file part fed 18 M base64 characters to tokenx and scored a 13 MB MP3 at 3.7 M tokens
 * against the provider's real 20 k, firing compaction on a first turn with nothing to fold.
 *
 * Precision is not needed here: from step 1 onward `estimatePromptTokens` anchors on the
 * provider's real `usage.totalTokens` and only estimates the trailing delta.
 *
 * `tokenxTokenizer` rather than `getTextTokenizer(dialect)` — the latter lazy-loads a ~2.2 MB
 * BPE for the openai dialect and is async, which this path cannot await.
 */
function estimateModelMessages(messages: ModelMessage[], dialect: TokenDialect): number {
  return estimateModelMessagesSync(messages, { dialect, tokenizer: tokenxTokenizer })
}

function estimateMessageTokens(message: ModelMessage, dialect: TokenDialect): number {
  return estimateModelMessages([message], dialect)
}

/**
 * Token estimate for the about-to-send prompt — usage-first, tokenx fallback.
 *
 * `prepareStep` fires BEFORE the current step's provider call, so the freshest
 * real number is the LAST completed step's `usage.totalTokens` (= that step's
 * input prompt + its output). It covers everything up to and including that
 * step's assistant message; the only thing in the current prompt it does NOT
 * cover is what was appended afterwards — the tool results from that step. So we
 * anchor on the real total and tokenx-estimate just that trailing delta, mirroring
 * the turn-start trigger. When no trustworthy usage exists — step 0 (no prior
 * step), or a provider that omits `inputTokens` / reports output-only totals —
 * fall back to a full tokenx pass over the prompt.
 */
function estimatePromptTokens(
  messages: ModelMessage[],
  steps: ReadonlyArray<{ usage: LanguageModelUsage; providerMetadata?: SharedV3ProviderMetadata }> | undefined,
  dialect: TokenDialect
): number {
  const step = steps?.at(-1)
  const anchor = step ? getContextTokens(step.usage, step.providerMetadata) : undefined
  if (anchor === undefined) return estimateModelMessages(messages, dialect)
  // Delta = messages appended after the last assistant output (this step's tool results).
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistant = i
      break
    }
  }
  if (lastAssistant === -1) return estimateModelMessages(messages, dialect)
  return anchor + estimateModelMessages(messages.slice(lastAssistant + 1), dialect)
}

/**
 * Walk turns from the TAIL accumulating tokens until `keepBudget` is reached;
 * return the count of recent turns to keep verbatim. A turn mirrors the planner's rule:
 * a `user`/`assistant` message, or an `assistant` plus all its immediately
 * following `tool` messages (one atomic turn). Leading `system` is not a turn.
 * Always keeps at least one turn so the tail is never emptied.
 */
export function computeKeepRecentTurns(messages: ModelMessage[], keepBudget: number, dialect: TokenDialect): number {
  let acc = 0
  let turns = 0
  let i = messages.length - 1
  while (i >= 0) {
    if (messages[i].role === 'system') break
    // Pull the trailing tool messages of this turn together with its assistant.
    let turnTokens = 0
    while (i >= 0 && messages[i].role === 'tool') {
      turnTokens += estimateMessageTokens(messages[i], dialect)
      i--
    }
    if (i >= 0 && messages[i].role !== 'system') {
      turnTokens += estimateMessageTokens(messages[i], dialect)
      i--
    }
    acc += turnTokens
    turns += 1
    if (acc >= keepBudget) break
  }
  return Math.max(turns, 1)
}

/**
 * Between-chunk budget guard for in-loop folds (#25333), mirroring the
 * turn-start guard: each summarize chunk is charged to the auxiliary
 * counter as it completes, and the next chunk is refused once
 * prior + completed-step + auxiliary usage reaches the cap. Assistant-less,
 * caller-owned, and utility requests stay uncapped, mirroring
 * `buildAgentOptions`.
 */
function createInLoopBudgetGuard(scope: RequestScope, getStepsUsedTokens: () => number): (() => void) | undefined {
  if (scope.request.contextOwner === 'caller' || scope.request.utilityTask || !scope.assistant) return undefined
  const budgetTokens = resolveTaskTokenBudget(scope.assistant)
  if (budgetTokens === undefined) return undefined
  const priorUsedTokens = resolveTaskBudgetPriorUsedTokens(scope.request.messageId)
  return createTaskTokenBudgetAssert({
    budgetTokens,
    getUsedTokens: () =>
      priorUsedTokens +
      Math.max(0, getStepsUsedTokens() - (scope.taskBudgetStepsBaseline ?? 0)) +
      readAuxiliaryTokensBeyondBaseline(scope.taskAuxiliaryTokenUsage, scope.taskAuxiliaryTokenBudgetBaseline)
  })
}

export const inLoopCompactionFeature: RequestFeature = {
  name: 'in-loop-compaction',
  applies: (scope) => {
    if (scope.request.contextOwner === 'caller') return false
    const topicId = scope.request.conversation.topicId
    if (!topicId) return false
    if (isAgentSessionTopic(topicId)) return false
    if (temporaryChatService.hasTopic(topicId)) return false
    return Boolean(scope.contextSettings.enabled && scope.contextSettings.compress.enabled && scope.compressionModel)
  },
  contributeModelAdapters: (scope) => {
    const compressor = scope.compressionModel
    const window =
      resolveContextWindow(compressor?.contextWindow ?? undefined) ?? resolveContextWindow(scope.model.contextWindow)
    if (!compressor || !window) return []
    const maxOutputTokens = resolveCompressionOutputTokens(window)
    // Overflow recovery runs mid-step, where `prepareStep` has not fired for
    // the failing call: read the shared live-step total (completed steps at
    // the latest boundary) instead of assuming none, or a fold could bill
    // chunks past a cap the completed steps already exhausted.
    const assertWithinOverflowBudget = createInLoopBudgetGuard(
      scope,
      () => scope.taskBudgetLiveState?.stepsUsedTokens ?? 0
    )
    // Overflow-recovery summaries are billed calls outside the loop's steps:
    // record + count them like every other invocation in this task.
    const trackedCompressor = wrapCompressionModelForUsageTracking({
      descriptor: compressor,
      messageId: scope.request.messageId,
      assistant: scope.assistant,
      onTotalTokens: (totalTokens) => addAuxiliaryTokenUsage(scope.taskAuxiliaryTokenUsage, totalTokens),
      onBeforeGenerate: assertWithinOverflowBudget
    })
    const middleware = createOverflowRecoveryMiddleware(async (prompt, signal) => {
      const history = fromAISDK(prompt)
      const conversation = history.filter((message) => message.role !== 'system')
      const lastUser = conversation.findLastIndex((message) => message.role === 'user')
      const turns = groupIntoTurns(conversation)
      const keepRecentTurns = Math.max(1, turns.filter((turn) => turn.startIndex >= lastUser).length)
      const startedAt = new Date().toISOString()
      const anchorId = compactionAnchorChunkId()
      let completed = false
      scope.compactionSink?.(anchorId, { status: 'compacting', phase: 'in-loop', startedAt })
      try {
        const compacted = await compactHistory(
          history,
          createCompressionAdapter(trackedCompressor, maxOutputTokens, signal ?? scope.signal),
          {
            keepRecentTurns,
            maxInputTokens: Math.max(
              COMPACTION_MIN_INPUT_BUDGET,
              Math.floor((window - maxOutputTokens) * COMPACTION_INPUT_SAFETY_RATIO)
            )
          }
        )
        const size = (items: typeof history) =>
          items.reduce(
            (sum, message) => sum + message.content.length + JSON.stringify(message.tool_calls ?? []).length,
            0
          )
        if (compacted === history || size(compacted) >= size(history)) return undefined
        const completedAt = new Date().toISOString()
        completed = true
        // The final summary chunk may itself have exhausted the cap: refuse
        // the replay resend before it bills another main model call. The
        // middleware must surface this refusal instead of the original
        // overflow (see `contextOverflowRecovery`).
        assertWithinOverflowBudget?.()
        scope.compactionSink?.(anchorId, {
          status: 'done',
          phase: 'in-loop',
          startedAt,
          completedAt,
          durationMs: Date.parse(completedAt) - Date.parse(startedAt),
          foldedCount: Math.max(0, history.length - compacted.length)
        })
        const replay = toAISDK(compacted)
        return usesAnthropicMessagesSdk(scope.aiSdkProviderId, scope) && !isDeepSeekModel(scope.model, scope.provider)
          ? omitCompactedAnthropicThinking(replay)
          : replay
      } catch (error) {
        if (isTaskTokenBudgetReachedError(error)) {
          scope.compactionSink?.(anchorId, {
            status: 'failed',
            reason: compactionFailureReason(error),
            phase: 'in-loop',
            startedAt,
            completedAt: new Date().toISOString()
          })
          throw error
        }
        if (!(signal ?? scope.signal)?.aborted) {
          logger.warn('overflow recovery compaction failed', {
            error: error instanceof Error ? error.message : String(error)
          })
        }
        throw error
      } finally {
        if (!completed) {
          scope.compactionSink?.(anchorId, {
            status: 'skipped',
            phase: 'in-loop',
            startedAt,
            completedAt: new Date().toISOString()
          })
        }
      }
    })
    return [
      definePlugin({
        name: 'context-overflow-recovery',
        configureContext: (context) => {
          context.middlewares ??= []
          context.middlewares.push(middleware)
        }
      })
    ]
  },
  contributeHooks: (scope) => {
    const compressor = scope.compressionModel
    // `applies()` already guards compressionModel; this narrows the type.
    if (!compressor) return {}
    // Completed-step usage at the latest `prepareStep`; the budget guard
    // reads it live so a fold refuses its next chunk once steps + prior +
    // auxiliary charges reach the cap.
    let stepsUsedTokens = 0
    const assertWithinBudget = createInLoopBudgetGuard(scope, () => stepsUsedTokens)
    // Same tracking as the overflow path: a mid-loop fold is a billed call
    // outside `steps`, so record it and charge the auxiliary counter.
    const model = wrapCompressionModelForUsageTracking({
      descriptor: compressor,
      messageId: scope.request.messageId,
      assistant: scope.assistant,
      onTotalTokens: (totalTokens) => addAuxiliaryTokenUsage(scope.taskAuxiliaryTokenUsage, totalTokens),
      onBeforeGenerate: assertWithinBudget
    })
    // A budget against a known window is the whole point of compaction, but
    // `contextWindow` is optional on `Model` (custom / v1-imported / CherryAI
    // rows can omit it). Casting it made `trigger`/`keepBudget` `NaN`, and
    // `estimate <= NaN` is false, so the hook fired on EVERY step. With no
    // window, contribute no hook at all.
    const contextWindow = resolveContextWindow(scope.model.contextWindow)
    if (contextWindow === null) {
      logger.warn('model declares no contextWindow — in-loop compaction disabled for this request', {
        modelId: scope.model.id
      })
      return {}
    }
    // Against the room the PROMPT actually has, not the whole window: whatever
    // this request declares as max_tokens is billed alongside the input.
    const inputRoom = resolveInputRoom(
      contextWindow,
      resolveRequestedMaxOutputTokens(
        scope.request.callOverrides?.maxOutputTokens,
        undefined,
        scope.assistant,
        scope.model,
        scope.endpointType
      )
    )
    const trigger = Math.floor((inputRoom * scope.contextSettings.compress.thresholdPercent) / 100)
    const keepBudget = Math.floor(trigger * CONTEXT_COMPACT_KEEP_BUDGET_OF_TRIGGER)
    // The trigger/keep budgets above belong to the REQUEST model (they describe
    // the chat history it must fit), but the summarize call is issued against
    // the compressor, so its own budget must come from the compressor's window.
    // With an 8k compressor on a 128k chat, sizing by the chat window overflows
    // the summarize request outright.
    const compressionWindow = compressor.contextWindow ?? contextWindow
    // Resolved once per request: it only selects the per-modality cost table (image/audio/
    // video constants), so it can't change between steps of the same request.
    const dialect = resolveModelTokenDialect(scope.provider, scope.model)
    // Per-request incremental-fold cache. The loop rebuilds `messages` each
    // step as [...initialMessages, ...responseMessages] — append-only, with
    // settled entries never changing — so "the first N messages" is a stable
    // identity. After a fold we remember how many original messages it
    // consumed and what they compacted to; the next over-budget step folds
    // [compactedPrefix, ...newMessages] instead of the whole history (summary
    // folds summary, same semantics as the durable path folding its prior
    // marker). Without this every over-budget step re-summarized the entire
    // history from scratch — measured 44k→66k tokens per summarizer call over
    // a 20-step run (runtime-test finding #4). The prefix's token estimate is
    // cached with it: the estimator is a pure per-message sum, so prefix +
    // increment equals the whole-candidate estimate without re-walking the
    // unchanged prefix on every step.
    let foldCache: { consumedCount: number; compactedPrefix: ModelMessage[]; prefixTokens: number } | null = null
    // A compressor that keeps failing (bad key, exhausted quota, dead endpoint)
    // must not re-fail on every step; one failure disables it for this request.
    let compactionDisabled = false
    return {
      prepareStep: async ({ messages, steps }) => {
        stepsUsedTokens = sumStepUsageTokens(steps)
        // Mirror into the shared live state so auxiliary guards that cannot
        // see `prepareStep` (repair generations, overflow recovery, fallback
        // builds sharing this task's auxiliary counter) charge completed steps.
        if (scope.taskBudgetLiveState) scope.taskBudgetLiveState.stepsUsedTokens = stepsUsedTokens
        // No billed model call may start once the cap is reached — `stopWhen`
        // only evaluates after a step completes, and a fold that exhausted
        // the cap on the previous step already charged the auxiliary counter.
        // The refusal propagates through the hook runner as a terminal error
        // (see `hookRunner.safeCall`) instead of being swallowed.
        assertWithinBudget?.()
        const candidate = foldCache
          ? [...foldCache.compactedPrefix, ...messages.slice(foldCache.consumedCount)]
          : messages
        if (compactionDisabled) return foldCache ? { messages: candidate } : undefined
        // Compact only when strictly over the trigger (`<=` is a no-op), matching the
        // turn-start comparison so the two paths never disagree at estimate === trigger.
        // Once a fold is active the usage anchor covers the ORIGINAL prompt and would
        // overstate the compacted candidate, so estimate the candidate directly then.
        const estimate = foldCache
          ? foldCache.prefixTokens + estimateModelMessages(messages.slice(foldCache.consumedCount), dialect)
          : estimatePromptTokens(messages, steps, dialect)
        if (estimate <= trigger) {
          // A previously folded view that still fits is served as-is — zero LLM calls.
          return foldCache ? { messages: candidate } : undefined
        }
        const keepRecentTurns = computeKeepRecentTurns(candidate, keepBudget, dialect)
        // Same budgeting as the turn-start path: the summarize call is itself a
        // window-bound request, so cap its input and size its output from the
        // window instead of a fixed constant.
        const maxOutputTokens = resolveCompressionOutputTokens(compressionWindow)
        // Summarizing is a full model round-trip in the middle of a tool loop —
        // seconds of apparent silence. Announce it so the UI can say so; the
        // same part id is replaced by the `done` event below.
        const startedAt = new Date().toISOString()
        // One id per fold — a tool-heavy turn folds repeatedly, and a shared id
        // would make each fold overwrite the previous one's anchor.
        const anchorId = compactionAnchorChunkId()
        scope.compactionSink?.(anchorId, { status: 'compacting', phase: 'in-loop', startedAt })
        let compacted: ModelMessage[]
        try {
          compacted = await compactModelMessages(candidate, model, {
            keepRecentTurns,
            maxOutputTokens,
            maxInputTokens: Math.max(
              COMPACTION_MIN_INPUT_BUDGET,
              Math.floor((compressionWindow - maxOutputTokens) * COMPACTION_INPUT_SAFETY_RATIO)
            )
          })
          // The final chunk may itself have reached the cap: returning the
          // compacted prompt would bill the next main step past it before
          // `stopWhen` runs. Refuse here, inside the try, so the budget
          // branch below settles the anchor and propagates. A no-op fold
          // that billed a summarizer call is refused the same way.
          assertWithinBudget?.()
        } catch (error) {
          // `compactModelMessages` propagates provider errors. Letting one out of
          // `prepareStep` kills the whole chat turn, so a compressor that is
          // misconfigured or rate-limited would take the conversation down with
          // it — the opposite of what a context-management aid should do (the
          // turn-start path already degrades to un-compacted history here).
          // A user abort is different: that IS the turn ending, so it propagates.
          // The task-budget refusal likewise propagates: swallowing it would
          // bill the next step past the cap before `stopWhen` ever runs.
          if (error instanceof ToolLoopTerminalError && error.i18nKey === 'task_token_budget_reached') {
            scope.compactionSink?.(anchorId, {
              status: 'failed',
              reason: compactionFailureReason(error),
              phase: 'in-loop',
              startedAt,
              completedAt: new Date().toISOString()
            })
            throw error
          }
          if (isAbortError(error)) throw error
          compactionDisabled = true
          const reason = compactionFailureReason(error)
          logger.warn('in-loop compaction failed; continuing without it for this request', { reason })
          scope.compactionSink?.(anchorId, {
            status: 'failed',
            reason,
            phase: 'in-loop',
            startedAt,
            completedAt: new Date().toISOString()
          })
          return foldCache ? { messages: candidate } : undefined
        }
        // `compactModelMessages` returns the SAME reference when there was nothing old
        // enough to summarize or the summarizer produced no text. Settling that as `done`
        // is what made a no-op read as a completed compaction in the UI — preTokens ===
        // postTokens, foldedCount 0, yet "context compacted" (#17837). Check BEFORE
        // emitting, and report the no-op as `skipped` with no before/after metrics.
        if (compacted === candidate) {
          scope.compactionSink?.(anchorId, {
            status: 'skipped',
            phase: 'in-loop',
            startedAt,
            completedAt: new Date().toISOString()
          })
          return foldCache ? { messages: candidate } : undefined
        }
        if (usesAnthropicMessagesSdk(scope.aiSdkProviderId, scope) && !isDeepSeekModel(scope.model, scope.provider)) {
          compacted = omitCompactedAnthropicThinking(compacted)
        }
        const completedAt = new Date().toISOString()
        const postTokens = estimateModelMessages(compacted, dialect)
        scope.compactionSink?.(anchorId, {
          status: 'done',
          phase: 'in-loop',
          startedAt,
          completedAt,
          durationMs: Date.parse(completedAt) - Date.parse(startedAt),
          preTokens: estimate,
          postTokens,
          foldedCount: Math.max(0, candidate.length - compacted.length)
        })
        foldCache = { consumedCount: messages.length, compactedPrefix: compacted, prefixTokens: postTokens }
        return { messages: compacted }
      }
    }
  }
}
