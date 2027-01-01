import type { IncomingMessage } from 'node:http'

import WebSocket from 'ws'
import * as z from 'zod'

import { loggerService } from '@logger'

import { type CloudLink, CloudLinkError, type LinkFailure, type LinkListener } from '../cloudLink'
import { FRAMES_PER_MS } from '../heldSound'
import { readQwenMessage } from './qwenEvents'
import { qwenFailure, type QwenProblem } from './qwenFailure'
import { QwenTranscript } from './QwenTranscript'

const logger = loggerService.withContext('QwenLiveTranslate')

const OPEN_LIMIT_MS = 10_000
const PING_MS = 1_000
const ANSWER_LIMIT_MS = 5_000
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_REFUSAL_BYTES = 64 * 1024

export interface QwenService {
  /** Includes the model, but never the key. */
  readonly url: string
  readonly key: string
}

/** One connection of Qwen LiveTranslate, which translates everything it hears into one language. */
export function openQwenLink(
  { url, key }: QwenService,
  target: string,
  listener: LinkListener,
  signal: AbortSignal
): Promise<CloudLink> {
  const opening = Promise.withResolvers<CloudLink>()
  let socket: WebSocket
  try {
    socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${key}` },
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false
    })
  } catch {
    // No header can carry this key. The address was checked before.
    return Promise.reject(new CloudLinkError('key_invalid'))
  }
  const transcript = new QwenTranscript((utterance) => listener.utterance(utterance))
  let isReady = false
  let isOver = false
  let sentMs = 0
  /** The last error event. The service closes the connection after it, often with less to say. */
  let problem: QwenProblem | undefined
  let unansweredSince: number | undefined
  let pings: NodeJS.Timeout | undefined

  const send = (message: object) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  const end = (failure?: LinkFailure) => {
    isOver = true
    clearTimeout(openLimit)
    clearInterval(pings)
    signal.removeEventListener('abort', abort)
    // Closing politely could take half a minute on a broken line.
    socket.terminate()
    if (isReady) listener.ended(failure)
    else opening.reject(new CloudLinkError(failure ?? 'connection_lost'))
  }

  const fail = (fallback: LinkFailure, details: QwenProblem & { readonly closeCode?: number } = {}) => {
    if (isOver) return
    const failure = qwenFailure(details) ?? (problem && qwenFailure(problem)) ?? fallback
    // Only codes: a message of the service may repeat the key or what was said.
    logger.warn('Connection to live translation ended', {
      failure,
      isReady,
      status: details.status,
      closeCode: details.closeCode,
      code: safeCode(details.code ?? problem?.code)
    })
    end(failure)
  }

  const abort = () => end()
  const openLimit = setTimeout(() => fail('connection_lost'), OPEN_LIMIT_MS)
  signal.addEventListener('abort', abort, { once: true })

  const ping = () => {
    if (unansweredSince !== undefined && performance.now() - unansweredSince >= ANSWER_LIMIT_MS) {
      return fail('connection_lost')
    }
    unansweredSince ??= performance.now()
    socket.ping(`${sentMs}`)
    transcript.checkOverdue()
  }

  const ready = () => {
    isReady = true
    clearTimeout(openLimit)
    pings = setInterval(ping, PING_MS)
    opening.resolve({
      send(samples) {
        if (isOver) return
        send({ type: 'input_audio_buffer.append', audio: toPcm16(samples).toString('base64') })
        sentMs += samples.length / FRAMES_PER_MS
      },
      finish() {
        if (isOver) return
        send({ type: 'session.finish' })
        ping()
      }
    })
  }

  socket.on('message', (data) => {
    if (isOver) return
    const message = readQwenMessage(data.toString())
    if (message.kind === 'broken')
      logger.warn('Unreadable event from live translation', { type: safeCode(message.type) })
    if (message.kind !== 'event') return
    const { event } = message
    switch (event.type) {
      case 'session.created':
        return send(sessionUpdate(target))
      case 'session.updated':
        return isReady ? undefined : ready()
      case 'session.finished':
        return isReady ? end() : fail('connection_lost')
      case 'error':
        problem = { code: event.error.code ?? undefined, message: event.error.message ?? undefined }
        // Before the settings are accepted, every error is the answer to them.
        if (!isReady || qwenFailure(problem)) return fail('engine_failed')
        logger.warn('Live translation reported an error', { code: safeCode(problem.code) })
        return
      default:
        transcript.apply(event)
    }
  })
  socket.on('pong', (data) => {
    if (isOver) return
    unansweredSince = undefined
    const ms = Number(data.toString())
    if (Number.isFinite(ms)) listener.answered(ms)
  })
  socket.on('unexpected-response', (_request, response) => {
    void readRefusal(response).then((refusal) => fail('engine_failed', { ...refusal, status: response.statusCode }))
  })
  socket.on('close', (closeCode, reason) => fail('connection_lost', { closeCode, message: reason.toString() }))
  // A `close` may not follow when the connection was never made.
  socket.on('error', (error: NodeJS.ErrnoException) => fail('connection_lost', { code: error.code }))

  return opening.promise
}

const sessionUpdate = (target: string) => ({
  type: 'session.update',
  session: {
    input_modalities: ['audio'],
    output_modalities: ['text'],
    audio: {
      input: {
        format: { type: 'pcm', sample_rate: 16_000 },
        turn_detection: { type: 'speaker_detection', threshold: 0.5 }
      }
    },
    translation: { language: target }
  }
})

function toPcm16(samples: Float32Array): Buffer {
  const pcm = Buffer.allocUnsafe(samples.length * 2)
  samples.forEach((sample, index) => {
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), index * 2)
  })
  return pcm
}

const problemSchema = z.object({ code: z.string().optional(), message: z.string().optional() })
/** A refused connection explains itself in one of two shapes. */
const refusalSchema = z.union([z.object({ error: problemSchema }).transform(({ error }) => error), problemSchema])

async function readRefusal(response: IncomingMessage): Promise<QwenProblem> {
  const parts: Buffer[] = []
  let size = 0
  try {
    for await (const part of response as AsyncIterable<Buffer>) {
      size += part.length
      if (size > MAX_REFUSAL_BYTES) return {}
      parts.push(part)
    }
    return refusalSchema.parse(JSON.parse(Buffer.concat(parts).toString()))
  } catch {
    return {}
  }
}

/** Codes are names of letters. Anything else could be a key, and is not written to the log. */
const safeCode = (code?: string) => (code && /^[a-z_.]{1,64}$/i.test(code) ? code : undefined)
