import type { IncomingMessage } from 'node:http'

import WebSocket from 'ws'
import * as z from 'zod'

import { loggerService } from '@logger'

import { type CloudLink, CloudLinkError, type LinkFailure, type LinkListener } from '../cloudLink'
import { FRAMES_PER_MS } from '../heldSound'
import { qwenFailure, type QwenProblem } from './qwenFailure'

const logger = loggerService.withContext('QwenSpeech')

const OPEN_LIMIT_MS = 10_000
const PING_MS = 1_000
const ANSWER_LIMIT_MS = 5_000
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_REFUSAL_BYTES = 64 * 1024

export interface QwenService {
  /** May name the model, but never the key. */
  readonly url: string
  readonly key: string
}

/** What the messages of a service can lead to. */
export interface QwenConnection {
  send(message: object | Buffer): void
  /** The service takes sound from now on. */
  ready(): void
  /** The service has completed everything. */
  finished(): void
  /** The service names a problem. It ends the connection unless the problem is unknown and `mayGoOn` is set. */
  report(problem: QwenProblem, mayGoOn?: boolean): void
}

/** The messages of one service. The connection around them is the same for all. */
export interface QwenProtocol {
  /** For a service that waits for the first message. */
  opened?(): void
  receive(message: string): void
  /** Mono 16 kHz, 16 bits. */
  sound(pcm: Buffer): object | Buffer
  readonly finish: object
  /** Called every second. */
  checkOverdue?(): void
}

/** Opens one connection and keeps an eye on it. It never connects again by itself. */
export function openQwenSocket(
  { url, key }: QwenService,
  speak: (connection: QwenConnection) => QwenProtocol,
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
  let isReady = false
  let isOver = false
  let sentMs = 0
  /** The last problem. The service closes the connection after it, often with less to say. */
  let problem: QwenProblem | undefined
  let unansweredSince: number | undefined
  let pings: NodeJS.Timeout | undefined

  const send = (message: object | Buffer) => {
    if (socket.readyState !== WebSocket.OPEN) return
    socket.send(Buffer.isBuffer(message) ? message : JSON.stringify(message))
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
    logger.warn('Connection ended', {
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
    protocol.checkOverdue?.()
  }

  const ready = () => {
    if (isReady || isOver) return
    isReady = true
    clearTimeout(openLimit)
    pings = setInterval(ping, PING_MS)
    opening.resolve({
      send(samples) {
        if (isOver) return
        send(protocol.sound(toPcm16(samples)))
        sentMs += samples.length / FRAMES_PER_MS
      },
      finish() {
        if (isOver) return
        send(protocol.finish)
        ping()
      }
    })
  }

  const protocol = speak({
    send,
    ready,
    finished: () => (isReady ? end() : fail('connection_lost')),
    report(reported, mayGoOn = false) {
      problem = reported
      // Before the settings are accepted, every problem is the answer to them.
      if (!mayGoOn || !isReady || qwenFailure(problem)) return fail('engine_failed')
      logger.warn('The service reported a problem', { code: safeCode(problem.code) })
    }
  })

  socket.on('open', () => {
    if (!isOver) protocol.opened?.()
  })
  socket.on('message', (data) => {
    if (!isOver) protocol.receive(data.toString())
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

export const warnUnreadable = (type?: string) => logger.warn('Unreadable message', { type: safeCode(type) })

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
