/**
 * Storage-agnostic terminal-event listener: filters by `modelId`, folds
 * errors into `finalMessage.parts`, carries message-owned runtime stats, and
 * delegates the write to a `PersistenceBackend`.
 */

import type { ExecutionFailure } from '@cherrystudio/remote-protocol/failure'
import { createTerminalSentinelError } from '@data/services/utils/terminalSentinel'
import { loggerService } from '@logger'
import { notifyReplyCompleted } from '@main/ai/messages/replyEvents'
import { serializeError } from '@main/ai/utils/serializeError'
import { logFailure } from '@main/core/logger/logFailure'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { getProviderModelId } from '@shared/ai/executionIdentity'
import type { ExecutionId } from '@shared/ai/executionIdentity'
import type {
  CherryMessagePart,
  CherryUIMessage,
  MessageRuntimeStatsInput,
  MessageRuntimeTiming
} from '@shared/data/types/message'
import type { SerializedError } from '@shared/types/error'

import {
  dropEmptyContentParts,
  finalizeInterruptedParts,
  hasRenderableTurnContent,
  isReasoningWithoutAnswer,
  type PersistenceBackend,
  stripTransientStatusParts
} from '../persistence/PersistenceBackend'
import type { StreamDoneResult, StreamErrorResult, StreamListener, StreamPausedResult } from '../types'

const logger = loggerService.withContext('PersistenceListener')

/** Internal control signal: the persistence failure was already surfaced as an error event. */
export class TerminalPersistenceError extends Error {}

export interface PersistenceListenerOptions {
  /** Listener id namespace — typically the topic id. */
  topicId: string
  /** Multi-model: one listener per execution, filter by modelId. Undefined = single-model "any". */
  modelId?: ExecutionId
  userInitiated?: boolean
  backend: PersistenceBackend
  /** The content owner may normalize grouped sources before their checkpoint is saved. */
  prepareMessage?: (message: CherryUIMessage, status: 'success' | 'paused' | 'error') => CherryUIMessage | undefined
  /** Exempts explicit control-only turns (such as `/compact`) from empty-turn error downgrade. */
  allowEmptySuccess?: boolean
  /**
   * Called when persistence fails after a terminal event. The DB row is already driven to
   * `error`; this lets the caller surface that error while the manager suppresses the original
   * terminal notification.
   */
  onPersistFailed: (error: SerializedError) => void
}

export class PersistenceListener implements StreamListener {
  readonly id: string
  readonly terminalPhase = 'persistence' as const

  constructor(private readonly opts: PersistenceListenerOptions) {
    this.id = `persistence:${opts.backend.kind}:${opts.topicId}:${opts.modelId ?? 'default'}`
  }

  /** Backend strategy tag (e.g. "sqlite", "temp", "agents-db"). */
  get backendKind(): string {
    return this.opts.backend.kind
  }

  onChunk(): void {
    // Message timing is captured by the runtime collector, not inferred from chunks here.
  }

  async onDone(result: StreamDoneResult): Promise<void> {
    if (!this.owns(result.modelId)) return
    const prepared = this.prepareFinalMessage(result.finalMessage, 'success')
    // Single empty-turn owner (see #21340): a turn with no renderable content
    // downgrades here and the manager propagates `downgradedError` to later
    // listeners. #19314 extends "no content" to reasoning-without-answer: a
    // reasoning panel alone is turn content on main, but with no final answer
    // behind it the turn must still end as a retryable error, not a blank
    // `success`. Both cases use the one `turn.no_content` sentinel.
    const isEmptyTurn = !hasRenderableTurnContent(prepared?.parts) || isReasoningWithoutAnswer(prepared?.parts)
    if (!this.opts.allowEmptySuccess && isEmptyTurn) {
      const error = createTerminalSentinelError('turn.no_content')
      const failure = toExecutionFailure(error, result.modelId, 'host')
      const withErrorPart = mergeErrorIntoMessage(
        prepared,
        error,
        failure,
        result.anchorMessageId ?? this.opts.backend.assistantMessageId
      )
      await this.persistAssistant(withErrorPart, 'error', result.runtimeTiming, result)
      result.downgradedError = { error, failure }
      return
    }
    return this.persistPreparedAssistant(prepared, 'success', result.runtimeTiming, result)
  }

  async onPaused(result: StreamPausedResult): Promise<void> {
    if (!this.owns(result.modelId)) return
    return this.persistAssistant(result.finalMessage, 'paused', result.runtimeTiming, result)
  }

  async onError(result: StreamErrorResult): Promise<void> {
    if (!this.owns(result.modelId)) return
    // Folded once here so backends see a uniform UIMessage shape, not `SerializedError`.
    result.failure ??= toExecutionFailure(result.error, result.modelId)
    const withErrorPart = mergeErrorIntoMessage(
      result.finalMessage,
      result.error,
      result.failure,
      result.anchorMessageId ?? this.opts.backend.assistantMessageId
    )
    return this.persistAssistant(withErrorPart, 'error', result.runtimeTiming, result)
  }

  isAlive(): boolean {
    return true
  }

  private owns(modelId: ExecutionId | undefined): boolean {
    return !modelId || !this.opts.modelId || modelId === this.opts.modelId
  }

  private prepareFinalMessage(
    finalMessage: CherryUIMessage | undefined,
    status: 'success' | 'paused' | 'error'
  ): CherryUIMessage | undefined {
    if (!finalMessage) return undefined
    return (
      this.opts.prepareMessage?.(finalMessage, status) ?? {
        ...finalMessage,
        parts: finalizeInterruptedParts(dropEmptyContentParts(stripTransientStatusParts(finalMessage.parts)), status)
      }
    )
  }

  private async persistAssistant(
    finalMessage: CherryUIMessage | undefined,
    status: 'success' | 'paused' | 'error',
    runtimeTiming: MessageRuntimeTiming | undefined,
    result: StreamDoneResult | StreamPausedResult | StreamErrorResult
  ): Promise<void> {
    const canPersistEmpty =
      status === 'success'
        ? this.opts.backend.canPersistEmptySuccessTerminal
        : this.opts.backend.canPersistEmptyTerminal
    if (!finalMessage && !canPersistEmpty) {
      logger.warn('Terminal event without finalMessage, skipping persistence', {
        backend: this.opts.backend.kind,
        topicId: this.opts.topicId,
        status
      })
      return
    }

    const finalMessageForPersistence = this.prepareFinalMessage(finalMessage, status)
    return this.persistPreparedAssistant(finalMessageForPersistence, status, runtimeTiming, result)
  }

  private async persistPreparedAssistant(
    finalMessageForPersistence: CherryUIMessage | undefined,
    status: 'success' | 'paused' | 'error',
    runtimeTiming: MessageRuntimeTiming | undefined,
    result: StreamDoneResult | StreamPausedResult | StreamErrorResult
  ): Promise<void> {
    const canPersistEmpty =
      status === 'success'
        ? this.opts.backend.canPersistEmptySuccessTerminal
        : this.opts.backend.canPersistEmptyTerminal
    if (!finalMessageForPersistence && !canPersistEmpty) {
      logger.warn('Terminal event without finalMessage, skipping persistence', {
        backend: this.opts.backend.kind,
        topicId: this.opts.topicId,
        status
      })
      return
    }
    const contextTokens = finalMessageForPersistence?.metadata?.stats?.contextTokens
    result.finalMessage = finalMessageForPersistence
    const runtimeStats: MessageRuntimeStatsInput = {
      ...(runtimeTiming ? { runtimeTiming } : {}),
      ...(typeof contextTokens === 'number' && Number.isFinite(contextTokens) ? { contextTokens } : {})
    }

    try {
      const saved = await this.opts.backend.persistAssistant({
        finalMessage: finalMessageForPersistence,
        status,
        modelId: this.opts.modelId ? getProviderModelId(this.opts.modelId) : undefined,
        ...(Object.keys(runtimeStats).length > 0 ? { runtimeStats } : {})
      })
      if (saved) result.persistence = { status: 'saved', message: saved }
      logger.info('Assistant message persisted', {
        backend: this.opts.backend.kind,
        topicId: this.opts.topicId,
        status
      })
    } catch (err) {
      const raw = serializeError(err)
      const serialized: SerializedError = {
        ...raw,
        stack: null,
        errorSource: 'local',
        i18nKey: raw.i18nKey || 'turn.persist_failed'
      }
      result.persistence = {
        status: 'failed',
        failure: toExecutionFailure(serialized, this.opts.modelId, 'host')
      }
      logFailure(
        logger.withContext('PersistenceListener', {
          backend: this.opts.backend.kind,
          topicId: this.opts.topicId,
          status
        }),
        'Failed to persist assistant message',
        err,
        'message.persist',
        { source: 'application', kind: 'reliability', reason: 'persistence_failed', outcome: 'failed' }
      )
      // The placeholder row stays `pending` forever (boot-time reconcile aside), so on reload it
      // shows a frozen loading bubble. Best-effort drive it to a terminal `error` state instead.
      try {
        this.opts.backend.markTerminalError?.()
      } catch (markErr) {
        logger.error('Failed to mark assistant message as terminal error after persist failure', {
          backend: this.opts.backend.kind,
          topicId: this.opts.topicId,
          status,
          err: markErr
        })
      }
      // Surface the persistence error now; the manager suppresses the original terminal notification.
      try {
        this.opts.onPersistFailed(serialized)
      } catch (notifyErr) {
        logger.error('Failed to surface terminal persistence error', {
          backend: this.opts.backend.kind,
          topicId: this.opts.topicId,
          status,
          err: notifyErr
        })
      }
      throw new TerminalPersistenceError('Terminal persistence failed after attempting to surface the error')
    }

    if (status !== 'success' || !finalMessageForPersistence) return

    notifyReplyCompleted(
      this.opts.userInitiated ?? this.opts.backend.kind !== 'agents-db',
      finalMessageForPersistence.parts
    )
    if (this.opts.backend.afterPersist) {
      void this.opts.backend.afterPersist(finalMessageForPersistence).catch((err) => {
        logger.warn('afterPersist hook failed', {
          backend: this.opts.backend.kind,
          topicId: this.opts.topicId,
          err
        })
      })
    }
  }
}

/** Returns a synthetic message when the stream errored before producing chunks. */
function mergeErrorIntoMessage(
  base: CherryUIMessage | undefined,
  error: SerializedError,
  failure: ExecutionFailure,
  anchorMessageId?: string
): CherryUIMessage {
  const baseParts = (base?.parts ?? []) as CherryMessagePart[]
  const errorPart: CherryMessagePart = { type: 'data-error', data: { ...error, executionFailure: failure } }
  return {
    id: base?.id ?? anchorMessageId ?? crypto.randomUUID(),
    role: 'assistant',
    parts: [...baseParts, errorPart],
    ...(base?.metadata ? { metadata: base.metadata } : {})
  }
}
