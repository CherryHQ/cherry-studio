import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import WebSocket from 'ws'

import {
  attachRelayStream,
  RelayAccessGrantError,
  respondToRelayProbe,
  type RelayConnectOptions,
  type RelayStream
} from '@cherrystudio/relay-client'
import {
  accessGrantProtocols,
  parseServerControl,
  relaySubprotocol,
  targetKeyDomain
} from '@cherrystudio/relay-protocol'
import type { RelayEndpoint } from '@cherrystudio/remote-protocol'
import { loggerService } from '@logger'

import { type OfficialRelayRoute, RelayAdmissionError, type RelayAdmissionFailure } from './relayAdmission'

const logger = loggerService.withContext('RemoteRelay')

interface RelayConnectionOptions {
  origin: string
  official?: OfficialRelayRoute | null
  hostKey: string
  signal: AbortSignal
  log: RelayConnectOptions['log']
  onStatus: (status: 'connecting' | 'connected' | RelayAdmissionFailure, endpoint: RelayEndpoint) => void
  onStream: (stream: RelayStream) => void
}

class RelayGrantRefused extends Error {}

// Only allowlisted classifications and numeric codes are safe to log from a socket failure.
class RelayListenerError extends Error {
  constructor(
    readonly reason: string,
    readonly codes?: { closeCode?: number; closeReason?: string; httpStatus?: number }
  ) {
    super(reason)
  }
}

async function admit<T>(
  route: OfficialRelayRoute | null | undefined,
  signal: AbortSignal,
  open: (grant?: string) => Promise<T>
): Promise<T> {
  if (!route) return open()
  const grant = await route.getAccessGrant(signal)
  signal.throwIfAborted()
  try {
    return await open(grant)
  } catch (error) {
    if (!(error instanceof RelayGrantRefused)) throw error
    logger.info('Relay upgrade refused, refreshing grant', { httpStatus: 401 })
    route.invalidateAccessGrant(grant)
    const renewed = await route.getAccessGrant(signal)
    signal.throwIfAborted()
    try {
      return await open(renewed)
    } catch (retryError) {
      if (!(retryError instanceof RelayGrantRefused)) throw retryError
      route.invalidateAccessGrant(renewed)
      throw new RelayAdmissionError('unavailable', 'grant_refused')
    }
  }
}

/** One configuration lifetime; RemoteAccessService cancels it on disable, origin change or shutdown. */
export async function maintainRelayConnection(options: RelayConnectionOptions): Promise<void> {
  const endpoint = {
    origin: options.origin,
    targetId: createHash('sha256')
      .update(targetKeyDomain + options.hostKey)
      .digest('hex')
  }
  if (options.official && options.origin !== options.official.origin) {
    logger.info('Relay listener stopped', { reason: 'origin_mismatch' })
    options.onStatus('unavailable', endpoint)
    return
  }
  let backoff = 1000
  let retries = 0
  let offlineSince = Date.now()
  let connectedAt: number | undefined
  while (!options.signal.aborted) {
    logger.info('Relay listener connecting', { retries })
    options.onStatus('connecting', endpoint)
    try {
      await admit(options.official, options.signal, (grant) =>
        listen(
          options,
          endpoint,
          () => {
            connectedAt = Date.now()
            if (retries) {
              logger.info('Relay listener recovered', { retries, downtimeMs: connectedAt - offlineSince })
            } else {
              logger.info('Relay listener connected')
            }
            retries = 0
            backoff = 1000
          },
          grant
        )
      )
    } catch (error) {
      if (options.signal.aborted) break
      // Only account actions should suspend the listener until the route changes.
      if (error instanceof RelayAdmissionError && error.status !== 'unavailable') {
        logger.info('Relay listener suspended', { reason: error.status })
        options.onStatus(error.status, endpoint)
        return
      }
      const now = Date.now()
      if (connectedAt !== undefined) offlineSince = now
      logger.warn(connectedAt === undefined ? 'Relay listener connection failed' : 'Relay listener disconnected', {
        reason:
          error instanceof RelayListenerError || error instanceof RelayAdmissionError
            ? error.reason
            : 'connection_failed',
        ...(error instanceof RelayListenerError ? error.codes : undefined),
        connectedMs: connectedAt === undefined ? undefined : now - connectedAt,
        retryAfterMs: backoff
      })
      connectedAt = undefined
    }
    if (options.signal.aborted) break
    retries++
    options.onStatus('unavailable', endpoint)
    await delay(backoff, undefined, { signal: options.signal }).catch(() => {})
    backoff = Math.min(backoff * 2, 30_000)
  }
  logger.info('Relay listener stopped', { reason: 'cancelled' })
}

function listen(
  options: RelayConnectionOptions,
  endpoint: RelayEndpoint,
  connected: () => void,
  grant?: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `${options.origin.replace(/^https:/, 'wss:')}/v1/relay`,
      grant ? [...accessGrantProtocols(grant)] : [],
      {
        followRedirects: false,
        perMessageDeflate: false,
        handshakeTimeout: 5000,
        maxPayload: 4096
      }
    )
    let admitted = false
    let finished = false
    let alive = true
    const sessions = new Map<string, { controller: AbortController; ready: boolean }>()
    const timer = setTimeout(() => finish(new RelayListenerError('handshake_timeout')), 5000)
    const heartbeat = setInterval(() => {
      if (!alive) return finish(new RelayListenerError('heartbeat_timeout'))
      if (socket.readyState === WebSocket.OPEN) {
        alive = false
        socket.ping()
      }
    }, 30_000)
    const abort = () => finish()
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearInterval(heartbeat)
      options.signal.removeEventListener('abort', abort)
      for (const session of sessions.values()) if (!session.ready) session.controller.abort()
      socket.terminate()
      if (error) reject(error)
      else resolve()
    }
    const cancel = (sessionId: string) => {
      try {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ v: 1, type: 'cancel', sessionId }))
      } catch {
        finish(new RelayListenerError('cancel_failed'))
      }
    }
    socket.on('error', () => finish(new RelayListenerError('socket_error')))
    socket.on('unexpected-response', (_request, response) => {
      response.resume()
      finish(
        grant && response.statusCode === 401
          ? new RelayGrantRefused()
          : new RelayListenerError('upgrade_failed', { httpStatus: response.statusCode })
      )
    })
    socket.on('close', (closeCode, reason) => {
      const closeReason = reason?.toString()
      const knownReason = ['RESOURCE_EXHAUSTED', 'TARGET_BUSY', 'RELAY_UNAVAILABLE', 'CANCELLED', 'STALLED'].includes(
        closeReason
      )
      finish(new RelayListenerError('socket_closed', { closeCode, ...(knownReason ? { closeReason } : {}) }))
    })
    socket.on('pong', () => {
      alive = true
    })
    socket.on('open', () => {
      if (grant && socket.protocol !== relaySubprotocol)
        return finish(new RelayAdmissionError('unavailable', 'protocol_mismatch'))
      if (!finished) socket.send(JSON.stringify({ v: 1, type: 'listen', hostKey: options.hostKey }))
    })
    socket.on('message', (data, binary) => {
      if (finished) return
      try {
        if (binary) throw new Error('Expected Relay control')
        const text = data.toString()
        if (respondToRelayProbe(socket, text)) return
        const message = parseServerControl(text)
        if (!admitted) {
          if (message.type !== 'listening' || message.targetId !== endpoint.targetId)
            throw new Error('Invalid Relay target')
          admitted = true
          epoch = message.ownerEpoch
          clearTimeout(timer)
          connected()
          options.onStatus('connected', endpoint)
          return
        }
        if (message.type === 'session_closed') {
          sessions.get(message.sessionId)?.controller.abort()
          return
        }
        if (message.type !== 'offer' || message.ownerEpoch !== epoch || sessions.has(message.sessionId)) {
          throw new Error('Invalid Relay offer')
        }
        if (sessions.size >= 32) {
          cancel(message.sessionId)
          return
        }
        const controller = new AbortController()
        const session = { controller, ready: false }
        const abortSession = () => controller.abort()
        const deadline = options.official ? setTimeout(abortSession, message.expiresInMs) : undefined
        deadline?.unref()
        options.signal.addEventListener('abort', abortSession, { once: true })
        if (options.signal.aborted) controller.abort()
        const cleanup = () => {
          clearTimeout(deadline)
          options.signal.removeEventListener('abort', abortSession)
          sessions.delete(message.sessionId)
        }
        sessions.set(message.sessionId, session)
        void admit(options.official, controller.signal, async (accessGrant) => {
          let upgradeRefused = false
          try {
            return await attachRelayStream(message, {
              origin: options.origin,
              accessGrant,
              createSocket: (url, protocols) => {
                const dataSocket = new WebSocket(url, [...(protocols ?? [])], {
                  followRedirects: false,
                  perMessageDeflate: false,
                  handshakeTimeout: 5000,
                  maxPayload: 65_560
                })
                // Closing before open makes ws emit 'error' on the next tick, after relay-client removes its listeners.
                dataSocket.on('error', () => {})
                dataSocket.on('unexpected-response', (_request, response) => {
                  upgradeRefused = response.statusCode === 401
                  response.resume()
                  dataSocket.terminate()
                })
                return dataSocket
              },
              signal: controller.signal,
              log: options.log
            })
          } catch (error) {
            if (accessGrant && upgradeRefused) throw new RelayGrantRefused()
            if (error instanceof RelayAccessGrantError && error.reason === 'protocols_not_forwarded')
              throw new RelayAdmissionError('unavailable', 'protocol_mismatch')
            throw error
          }
        })
          .then((stream) => {
            clearTimeout(deadline)
            if (controller.signal.aborted || stream.status !== 'open') {
              stream.abort(new Error('Relay cancelled'))
              cleanup()
              return
            }
            session.ready = true
            stream.addEventListener('close', cleanup, { once: true })
            try {
              options.onStream(stream)
            } catch (error) {
              stream.abort(error instanceof Error ? error : new Error('Relay admission failed'))
              throw error
            }
          })
          .catch((error: unknown) => {
            cleanup()
            cancel(message.sessionId)
            if (error instanceof RelayAdmissionError && !controller.signal.aborted) finish(error)
          })
      } catch {
        finish(new RelayListenerError('invalid_control'))
      }
    })
    let epoch: string | undefined
    options.signal.addEventListener('abort', abort, { once: true })
    if (options.signal.aborted) abort()
  })
}
