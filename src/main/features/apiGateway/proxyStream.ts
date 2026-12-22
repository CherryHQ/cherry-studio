import type { Message } from '@anthropic-ai/sdk/resources/messages'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { SseListener, type StreamListener } from '@main/ai/streamManager'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { SerializedError } from '@shared/types/error'

import type { ISseFormatter, IStreamAdapter } from './adapters'
import { StreamAdapterFactory } from './adapters'
import { buildStreamErrorFrame, internalGatewayError } from './errors'
import type { MessageConfig } from './gatewayRequest'
import { gatewayPromptOptions, prepareGatewayMessage } from './prepareGatewayMessage'
import { isStartupCommitChunk, requiresSemanticFrames, streamInterruptedError } from './streamLifecycle'
import {
  AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS,
  finalizeClassifierAnthropicMessage,
  inspectClassifierVerdict
} from './utils/autoModeClassifier'

export type { MessageConfig } from './gatewayRequest'

const logger = loggerService.withContext('ProxyStreamService')

type StartupState = 'pending' | 'committed' | 'abandoned' | 'failed'

export async function processMessage(config: MessageConfig, release?: () => void): Promise<Response> {
  let released = false
  const releaseOnce = release
    ? () => {
        if (released) return
        released = true
        release()
      }
    : undefined
  try {
    return await startMessage(config, releaseOnce)
  } catch (error) {
    releaseOnce?.()
    throw error
  }
}

async function startMessage(config: MessageConfig, release?: () => void): Promise<Response> {
  const request = await prepareGatewayMessage(config)
  const { continuationAppended, adapterOptions, internal, outputFormat, logContext, isStreaming } = request
  const { onError, onComplete, signal } = config
  const adapter: IStreamAdapter = StreamAdapterFactory.createAdapter(outputFormat, adapterOptions)
  const formatter: ISseFormatter = StreamAdapterFactory.getFormatter(outputFormat)
  const usageContext = config.requestHeaders
    ? application.get('ApiGatewayService').resolveAgentSessionUsage(config.requestHeaders, adapter.getMessageId())
    : undefined

  const promptOptions = gatewayPromptOptions(request, usageContext)
  const streamId = `gateway-${uuidv4()}`
  if (continuationAppended) {
    logger.info('Appended assistant-tail continuation for internal agent request', { ...logContext, streamId })
  }
  const aiStreamManager = application.get('AiStreamManager')

  if (isStreaming) {
    // Do not commit the HTTP response until the provider has produced a meaningful
    // chunk. Adapters can emit protocol scaffolding for AI SDK `start` chunks.
    const encoder = new TextEncoder()
    let startupState: StartupState = 'pending'
    let resolveStartup!: () => void
    let rejectStartup!: (error: unknown) => void
    const startup = new Promise<void>((resolve, reject) => {
      resolveStartup = resolve
      rejectStartup = reject
    })
    const bufferedFrames: Uint8Array[] = []
    let abortStream: (() => void) | undefined

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false

        const commit = () => {
          if (startupState !== 'pending') return
          startupState = 'committed'
          for (const frame of bufferedFrames) controller.enqueue(frame)
          bufferedFrames.length = 0
          resolveStartup()
        }
        const fail = (error: unknown) => {
          if (startupState !== 'pending') return
          startupState = 'failed'
          bufferedFrames.length = 0
          rejectStartup(error)
        }
        const abandon = () => {
          if (startupState !== 'pending') return
          startupState = 'abandoned'
          bufferedFrames.length = 0
          resolveStartup()
        }
        const safeClose = () => {
          if (closed) return
          closed = true
          signal?.removeEventListener('abort', onAbort)
          release?.()
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
        const write = (data: string) => {
          if (closed) return
          const frame = encoder.encode(data)
          if (startupState === 'pending') bufferedFrames.push(frame)
          else if (startupState === 'committed') controller.enqueue(frame)
        }

        const onAbort = () => {
          abandon()
          aiStreamManager.abort(streamId, 'gateway client disconnected')
          safeClose()
        }
        abortStream = onAbort

        if (signal) {
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }

        let callbackError: SerializedError | undefined
        const sseListener = new SseListener(write, safeClose, () => !closed, {
          id: `gateway:${streamId}`,
          // Keep commit-before-transform for existing startup chunks such as finish(error).
          formatChunk: (chunk) => {
            if (startupState === 'pending' && requiresSemanticFrames(chunk)) {
              const { opening, events } = adapter.transformChunkWithOpening(chunk)
              if (events.length > 0) commit()
              return [...opening, ...events].map((event) => formatter.formatEvent(event))
            }
            if (isStartupCommitChunk(chunk)) commit()
            return adapter.transformChunk(chunk).map((event) => formatter.formatEvent(event))
          },
          formatDone: () =>
            adapter
              .finalizeEvents()
              .map((event) => formatter.formatEvent(event))
              .join('') + formatter.formatDone(),
          formatPaused: () => {
            logger.warn('Gateway stream paused before completion; emitting truncation error frame', {
              ...logContext,
              streamId
            })
            const interrupted = streamInterruptedError()
            onError?.(interrupted)
            return buildStreamErrorFrame(outputFormat, interrupted)
          },
          formatError: (error) => {
            onError?.(callbackError ?? error)
            return buildStreamErrorFrame(outputFormat, error)
          }
        })
        const listener: StreamListener = {
          id: sseListener.id,
          onChunk: (chunk) => {
            if (closed) return
            try {
              sseListener.onChunk(chunk)
            } catch (error) {
              if (startupState === 'pending') fail(error)
              else write(buildStreamErrorFrame(outputFormat, error))
              try {
                onError?.(error)
              } finally {
                safeClose()
                aiStreamManager.abort(streamId, 'gateway adapter rejected upstream output')
              }
            }
          },
          onDone: (result) => {
            if (closed) return
            commit()
            sseListener.onDone(result)
            logger.info('Message completed', { ...logContext, streaming: true })
            onComplete?.()
          },
          onPaused: (result) => {
            if (closed) return
            if (startupState === 'pending') {
              const interrupted = streamInterruptedError()
              fail(interrupted)
              try {
                onError?.(interrupted)
              } finally {
                safeClose()
              }
              return
            }
            try {
              sseListener.onPaused(result)
            } finally {
              safeClose()
            }
          },
          onError: (result, originalError) => {
            if (closed) return
            logger.warn('Gateway stream failed', { ...logContext, streamId, error: result.error })
            const upstream = internal ? internalGatewayError(originalError, result.error) : result.error
            if (startupState !== 'pending') {
              callbackError = result.error
              try {
                sseListener.onError({ ...result, error: upstream })
              } finally {
                safeClose()
              }
              return
            }

            fail(upstream)
            try {
              onError?.(result.error)
            } finally {
              safeClose()
            }
          },
          isAlive: () => sseListener.isAlive()
        }

        if (closed) return
        try {
          aiStreamManager.streamPrompt({
            ...promptOptions,
            streamId,
            listener
          })
        } catch (error) {
          fail(error)
          try {
            onError?.(error)
          } finally {
            safeClose()
          }
        }
      },
      cancel() {
        abortStream?.()
      }
    })

    const response = new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      }
    })
    await startup
    return response
  }

  // Non-streaming: drive the adapter to accumulate state; respond with JSON at the end.
  const classifier = request.autoModeClassifier
  const startedAt = Date.now()
  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  let budgetTimedOut = false
  let removeCallerAbortListener: (() => void) | undefined
  let effectiveSignal = signal
  if (classifier) {
    const budgetController = new AbortController()
    effectiveSignal = budgetController.signal
    const abortFromCaller = () => budgetController.abort()
    if (signal?.aborted) {
      budgetController.abort()
    } else {
      signal?.addEventListener('abort', abortFromCaller, { once: true })
      removeCallerAbortListener = () => signal?.removeEventListener('abort', abortFromCaller)
      budgetTimer = setTimeout(() => {
        budgetTimedOut = true
        budgetController.abort()
      }, AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS)
    }
  }

  let callbackError: SerializedError | undefined
  const runNonStreamingAttempt = async (
    attemptRequest: Awaited<ReturnType<typeof prepareGatewayMessage>>,
    attemptAdapter: IStreamAdapter,
    attemptStreamId: string,
    attemptIdleTimeoutMs?: number
  ) => {
    const attemptUsageContext = config.requestHeaders
      ? application
          .get('ApiGatewayService')
          .resolveAgentSessionUsage(config.requestHeaders, attemptAdapter.getMessageId())
      : undefined
    const attemptPromptOptions = gatewayPromptOptions(attemptRequest, attemptUsageContext, attemptIdleTimeoutMs)
    let resolveDone!: () => void
    let rejectDone!: (error: unknown) => void
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })

    let aborted = false
    let adapterFailed = false
    const onAbort = () => {
      aborted = true
      aiStreamManager.abort(
        attemptStreamId,
        budgetTimedOut ? 'auto-mode classifier total budget exceeded' : 'gateway client disconnected'
      )
      if (budgetTimedOut) rejectDone(streamInterruptedError())
      else resolveDone()
    }
    if (effectiveSignal) {
      if (effectiveSignal.aborted) onAbort()
      else effectiveSignal.addEventListener('abort', onAbort, { once: true })
    }

    const listener: StreamListener = {
      id: `gateway:${attemptStreamId}`,
      onChunk: (chunk) => {
        if (adapterFailed) return
        try {
          attemptAdapter.transformChunk(chunk)
        } catch (error) {
          adapterFailed = true
          rejectDone(error)
          aiStreamManager.abort(attemptStreamId, 'gateway adapter rejected upstream output')
        }
      },
      onDone: () => resolveDone(),
      onPaused: () => {
        // Pause = idle-timeout / abort, not a clean completion. If the client
        // disconnected (`aborted` without budget timeout), the response is moot;
        // otherwise surface a 504 so a truncated reply is not returned as 200.
        if (aborted && !budgetTimedOut) {
          resolveDone()
          return
        }
        logger.warn('Gateway non-streaming request paused before completion (idle timeout)', {
          ...attemptRequest.logContext,
          streamId: attemptStreamId,
          ...(classifier && { requestKind: 'auto-mode-classifier', classifierStage: classifier.stage })
        })
        rejectDone(streamInterruptedError())
      },
      onError: (result, originalError) => {
        callbackError = result.error
        rejectDone(attemptRequest.internal ? internalGatewayError(originalError, result.error) : result.error)
      },
      isAlive: () => !aborted && !adapterFailed
    }

    try {
      if (!aborted) {
        aiStreamManager.streamPrompt({
          ...attemptPromptOptions,
          streamId: attemptStreamId,
          listener
        })
      }
      await done
      attemptAdapter.finalizeEvents()
      return { response: attemptAdapter.buildNonStreamingResponse(), aborted }
    } finally {
      effectiveSignal?.removeEventListener('abort', onAbort)
    }
  }

  try {
    const first = await runNonStreamingAttempt(request, adapter, streamId)
    let responsePayload = first.response
    let retriedEmptyOrMalformed = false
    let retryModelAddress: string | undefined

    if (classifier && !first.aborted && responsePayload && typeof responsePayload === 'object') {
      let anthropicMsg = finalizeClassifierAnthropicMessage(responsePayload as Message, classifier)
      let verdict = inspectClassifierVerdict(anthropicMsg, classifier.stage)

      // Empty or unparseable 200 responses cause immediate fail-closed denials in Claude Code;
      // give them one bounded retry (preferring a configured fallback model) within the 45s budget.
      const remainingBudgetMs = AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS - (Date.now() - startedAt)
      if (verdict !== 'valid' && !effectiveSignal?.aborted && remainingBudgetMs > 3_000) {
        retriedEmptyOrMalformed = true
        const fallbackModelString = resolveClassifierFallbackModelAddress(request.uniqueModelId)
        let retryRequest = request
        if (fallbackModelString) {
          try {
            retryRequest = await prepareGatewayMessage({ ...config, modelString: fallbackModelString })
            retryModelAddress = fallbackModelString
          } catch (fallbackError) {
            logger.debug('Classifier fallback model preparation failed; retrying primary', {
              ...logContext,
              fallbackModelString,
              error: fallbackError
            })
            retryRequest = request
          }
        }
        logger.warn('Auto-mode classifier returned empty or malformed verdict; retrying', {
          ...logContext,
          requestKind: 'auto-mode-classifier',
          classifierStage: classifier.stage,
          verdictStatus: verdict,
          durationMs: Date.now() - startedAt,
          retryModelAddress: retryModelAddress ?? request.modelAddress
        })
        const retryAdapter = StreamAdapterFactory.createAdapter(retryRequest.outputFormat, retryRequest.adapterOptions)
        const retryResult = await runNonStreamingAttempt(
          retryRequest,
          retryAdapter,
          `gateway-${uuidv4()}`,
          Math.min(remainingBudgetMs, gatewayPromptOptions(retryRequest, undefined).idleTimeoutMs)
        )
        if (!retryResult.aborted && retryResult.response && typeof retryResult.response === 'object') {
          anthropicMsg = finalizeClassifierAnthropicMessage(
            retryResult.response as Message,
            retryRequest.autoModeClassifier ?? classifier
          )
          verdict = inspectClassifierVerdict(anthropicMsg, classifier.stage)
        }
      }

      responsePayload = anthropicMsg
      logger.info('Auto-mode classifier completed', {
        ...logContext,
        requestKind: 'auto-mode-classifier',
        classifierStage: classifier.stage,
        verdictStatus: verdict,
        retried: retriedEmptyOrMalformed,
        ...(retryModelAddress && { fallbackModel: retryModelAddress }),
        durationMs: Date.now() - startedAt
      })
    }

    if (!first.aborted) {
      logger.info('Message completed', { ...logContext, streaming: false })
      onComplete?.()
    }

    return new Response(JSON.stringify(responsePayload), {
      headers: { 'Content-Type': 'application/json' }
    })
  } catch (error) {
    if (classifier) {
      const errObj = error as { status?: number; statusCode?: number; providerErrorCategory?: string } | undefined
      logger.warn('Auto-mode classifier request failed', {
        ...logContext,
        requestKind: 'auto-mode-classifier',
        classifierStage: classifier.stage,
        durationMs: Date.now() - startedAt,
        statusCode: errObj?.status ?? errObj?.statusCode,
        providerErrorCategory: errObj?.providerErrorCategory ?? callbackError?.providerErrorCategory
      })
    }
    logger.error('Error in message processing', error as Error, logContext)
    onError?.(callbackError ?? error)
    throw error
  } finally {
    if (budgetTimer !== undefined) clearTimeout(budgetTimer)
    removeCallerAbortListener?.()
    release?.()
  }
}

function resolveClassifierFallbackModelAddress(primaryUniqueModelId: UniqueModelId): string | undefined {
  let fallbackIds: readonly unknown[] | undefined
  try {
    fallbackIds = application.get('PreferenceService')?.get('chat.retry.fallback_model_ids')
  } catch {
    return undefined
  }
  if (!Array.isArray(fallbackIds)) return undefined
  for (const candidate of fallbackIds) {
    if (typeof candidate !== 'string' || !isUniqueModelId(candidate) || candidate === primaryUniqueModelId) continue
    try {
      const { providerId, modelId } = parseUniqueModelId(candidate)
      const provider = providerService.getByProviderId(providerId)
      if (!provider.isEnabled) continue
      const model = modelService.getByKey(providerId, modelId)
      if (model.supportsChat === false) continue
      return `${provider.id}:${model.apiModelId ?? modelId}`
    } catch {
      continue
    }
  }
  return undefined
}
