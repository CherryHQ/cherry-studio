import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { loggerService } from '@logger'
import { SseListener, type StreamListener } from '@main/ai/streamManager'
import type { SerializedError } from '@shared/types/error'

import type { ISseFormatter, IStreamAdapter } from './adapters'
import { StreamAdapterFactory } from './adapters'
import { buildStreamErrorFrame, internalGatewayError } from './errors'
import type { MessageConfig } from './gatewayRequest'
import { gatewayPromptOptions, prepareGatewayMessage } from './prepareGatewayMessage'
import {
  emptyUpstreamResponseError,
  isEmptyNormalFinishChunk,
  isStartupCommitChunk,
  readRawFinishReason,
  requiresSemanticFrames,
  streamInterruptedError
} from './streamLifecycle'

export type { MessageConfig } from './gatewayRequest'

const logger = loggerService.withContext('ProxyStreamService')

type StartupState = 'pending' | 'committed' | 'abandoned' | 'failed'

function isEmptyAnthropicMessage(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const msg = body as { content?: unknown; stop_reason?: unknown }
  return (
    Array.isArray(msg.content) &&
    msg.content.length === 0 &&
    (msg.stop_reason === null || msg.stop_reason === undefined || msg.stop_reason === 'end_turn')
  )
}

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
  // Internal Claude Code / Anthropic Agent traffic must not receive fabricated HTTP 200 empty `end_turn` replies.
  const rejectEmptyAnthropicResponse = internal && outputFormat === 'anthropic'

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
        let observedRawFinishReason: string | undefined
        const sseListener = new SseListener(write, safeClose, () => !closed, {
          id: `gateway:${streamId}`,
          // Keep commit-before-transform for existing startup chunks such as finish(error).
          formatChunk: (chunk) => {
            const rawFinishReason = readRawFinishReason(chunk)
            if (rawFinishReason) observedRawFinishReason = rawFinishReason
            if (
              rejectEmptyAnthropicResponse &&
              startupState === 'pending' &&
              isEmptyNormalFinishChunk(chunk, observedRawFinishReason)
            ) {
              logger.warn('Gateway upstream finished with empty output before stream commitment', {
                ...logContext,
                streamId,
                finishReason: chunk.type === 'finish' ? chunk.finishReason : undefined,
                rawFinishReason: observedRawFinishReason
              })
              throw emptyUpstreamResponseError()
            }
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
            if (rejectEmptyAnthropicResponse && startupState === 'pending') {
              const emptyError = emptyUpstreamResponseError()
              logger.warn('Gateway upstream completed with no output before stream commitment', {
                ...logContext,
                streamId
              })
              fail(emptyError)
              try {
                onError?.(emptyError)
              } finally {
                safeClose()
              }
              return
            }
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
  // Terminal barrier: resolved on done/paused, rejected on error.
  let resolveDone!: () => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  let aborted = false
  let adapterFailed = false
  let callbackError: SerializedError | undefined
  const onAbort = () => {
    aborted = true
    aiStreamManager.abort(streamId, 'gateway client disconnected')
    resolveDone()
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const listener: StreamListener = {
    id: `gateway:${streamId}`,
    onChunk: (chunk) => {
      if (adapterFailed) return
      try {
        adapter.transformChunk(chunk)
      } catch (error) {
        adapterFailed = true
        rejectDone(error)
        aiStreamManager.abort(streamId, 'gateway adapter rejected upstream output')
      }
    },
    onDone: () => resolveDone(),
    onPaused: () => {
      // Pause = idle-timeout / abort, not a clean completion. If the client
      // disconnected (`aborted`), the response is moot and `done` is already
      // resolved by `onAbort`; otherwise surface a 504 so a truncated reply is
      // not returned as a successful 200.
      if (aborted) {
        resolveDone()
        return
      }
      logger.warn('Gateway non-streaming request paused before completion (idle timeout)', {
        ...logContext,
        streamId
      })
      rejectDone(streamInterruptedError())
    },
    onError: (result, originalError) => {
      callbackError = result.error
      rejectDone(internal ? internalGatewayError(originalError, result.error) : result.error)
    },
    isAlive: () => !aborted && !adapterFailed
  }

  try {
    if (!aborted) {
      aiStreamManager.streamPrompt({
        ...promptOptions,
        streamId,
        listener
      })
    }

    await done

    // Flush the adapter's finalize step, then emit the accumulated response.
    adapter.finalizeEvents()

    const responseBody = adapter.buildNonStreamingResponse()
    if (!aborted && rejectEmptyAnthropicResponse && isEmptyAnthropicMessage(responseBody)) {
      logger.warn('Gateway non-streaming upstream returned an empty Anthropic message', {
        ...logContext,
        streamId
      })
      throw emptyUpstreamResponseError()
    }

    if (!aborted) {
      logger.info('Message completed', { ...logContext, streaming: false })
      onComplete?.()
    }

    return new Response(JSON.stringify(responseBody), {
      headers: { 'Content-Type': 'application/json' }
    })
  } catch (error) {
    logger.error('Error in message processing', error as Error, logContext)
    onError?.(callbackError ?? error)
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    release?.()
  }
}
