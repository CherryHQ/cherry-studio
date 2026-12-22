import { createHash } from 'node:crypto'

import { session } from 'electron'
import WebSocket from 'ws'

import { SKIP_GLOBAL_NODE_PROXY } from '@main/services/proxy/proxyRouting'

import { HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot, ProviderTransportError } from '../utils/customFetch'
import { buildCodexWebSocketHeaders } from './codex'

const IDLE_MS = 5 * 60_000
const MAX_AGE_MS = 45 * 60_000
const HANDSHAKE_MS = 5_000
const FIRST_EVENT_MS = 15_000

async function resolveRoute(target: URL) {
  return (await session.defaultSession.resolveProxy(target.href)).split(';')[0].trim()
}

async function proxyAgentFromRoute(route: string) {
  const [kind, address] = route.split(/\s+/)
  if (kind === 'DIRECT') return undefined
  if (!address) throw new Error('Missing Codex WebSocket proxy address')
  if (kind === 'PROXY' || kind === 'HTTPS') {
    const { HttpsProxyAgent } = await import('https-proxy-agent')
    return new HttpsProxyAgent((kind === 'HTTPS' ? 'https://' : 'http://') + address)
  }
  if (kind === 'SOCKS' || kind === 'SOCKS4' || kind === 'SOCKS5') {
    const { SocksProxyAgent } = await import('socks-proxy-agent')
    return new SocksProxyAgent((kind === 'SOCKS5' ? 'socks5h://' : 'socks4://') + address)
  }
  throw new Error('Unsupported Codex WebSocket proxy')
}

function extractErrorHeaders(
  event: { headers?: unknown; response?: { headers?: unknown } },
  error: { headers?: unknown }
) {
  const headers = new Headers()
  for (const source of [error.headers, event.response?.headers, event.headers]) {
    // ai-retry prefers milliseconds, so take both forms only from the first source with valid advice.
    const hasRetryAdvice = headers.has('retry-after') || headers.has('retry-after-ms')
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue
    for (const [name, value] of Object.entries(source)) {
      if (/^(content-type|content-length|transfer-encoding)$/i.test(name)) continue
      const values = Array.isArray(value) ? value : [value]
      if (!values.length || !values.every((v) => ['string', 'number', 'boolean'].includes(typeof v))) continue
      const text = values.join(', ').trim()
      if (/^retry-after(-ms)?$/i.test(name)) {
        if (hasRetryAdvice || !text) continue
        const delay = Number(text)
        if (Number.isNaN(delay)) {
          if (name.toLowerCase() !== 'retry-after' || Number.isNaN(Date.parse(text))) continue
        } else if (!Number.isFinite(delay) || delay < 0) continue
      }
      try {
        if (!headers.has(name)) headers.set(name, text)
      } catch {
        // A malformed upstream field must not turn an API error into a transport replay.
      }
    }
  }
  return headers
}

interface Slot {
  socket?: WebSocket
  proxyRoute?: string
  created: number
  credential: string
  proxyKey: string | null
  idle?: NodeJS.Timeout
  cancel?: () => void
}
const slots = new Map<string, Slot>()
const upgradeCooldowns = new Map<string, NodeJS.Timeout>()
const retiring = new Set<Slot>()
let proxyKey: string | null = null

function discard(key: string, slot: Slot) {
  if (slots.get(key) === slot) slots.delete(key)
  clearTimeout(slot.idle)
  slot.socket?.terminate()
}

function upgradeKey(target: URL, config: string | null, route = '') {
  return JSON.stringify([target.origin + target.pathname, config, route])
}

function coolDownUpgrade(id: string) {
  clearTimeout(upgradeCooldowns.get(id))
  upgradeCooldowns.set(id, setTimeout(() => upgradeCooldowns.delete(id), IDLE_MS).unref())
}

function clearCooldowns() {
  for (const timer of upgradeCooldowns.values()) clearTimeout(timer)
  upgradeCooldowns.clear()
}

function closeAll() {
  clearCooldowns()
  for (const slot of retiring) slot.cancel?.()
  for (const [key, slot] of slots) {
    if (slot.cancel) slot.cancel()
    else discard(key, slot)
  }
}

// Keep idle listeners and timers outside the turn closure so the pool releases large prompts.
function park(key: string, slot: Slot) {
  slots.set(key, slot)
  slot.idle = setTimeout(discard, IDLE_MS, key, slot)
  slot.idle.unref()
}

function watchSocket(key: string, slot: Slot, socket: WebSocket) {
  socket.on('error', () => socket.terminate())
  socket.once('close', () => {
    if (slot.socket === socket && !slot.cancel) discard(key, slot)
  })
}

const CONNECTION_LIMIT = 'websocket_connection_limit_reached'

async function send(url: URL, init: RequestInit, body: Record<string, unknown>, appliedProxyKey: string | null) {
  init.signal?.throwIfAborted()
  if (proxyKey !== appliedProxyKey) {
    clearCooldowns()
    for (const [key, slot] of slots) {
      if (slot.cancel) {
        slots.delete(key)
        retiring.add(slot)
      } else discard(key, slot)
    }
    proxyKey = appliedProxyKey
  }
  const target = new URL(url)
  target.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  if (upgradeCooldowns.has(upgradeKey(target, proxyKey))) return undefined
  const headers = buildCodexWebSocketHeaders(init.headers!)
  const key = JSON.stringify([headers.get('chatgpt-account-id'), headers.get('session-id'), url.href])
  const credential = createHash('sha256').update(headers.get('authorization')!).digest('hex')
  for (let attempt = 0; attempt < 2; attempt++) {
    let slot = slots.get(key)
    // Concurrent turns and a recent failed upgrade both use sticky HTTP.
    if (slot && (slot.cancel || !slot.socket)) return undefined
    if (
      slot &&
      (slot.socket?.readyState !== WebSocket.OPEN ||
        slot.credential !== credential ||
        Date.now() - slot.created >= MAX_AGE_MS)
    ) {
      discard(key, slot)
      slot = undefined
    }
    slot ??= { created: Date.now(), credential, proxyKey }
    slots.set(key, slot)
    clearTimeout(slot.idle)
    const response = await exchange(key, slot, target, headers, init, body)
    if (response !== CONNECTION_LIMIT) return response
  }
  return undefined
}

function exchange(
  key: string,
  slot: Slot,
  target: URL,
  headers: Headers,
  init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot },
  body: Record<string, unknown>
) {
  return new Promise<Response | undefined | typeof CONNECTION_LIMIT>((resolve, reject) => {
    let reused = Boolean(slot.socket)
    let opened = false
    let route: string | undefined
    let socketError: NodeJS.ErrnoException | undefined
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    const timeout = () => fail(new Error('Codex WebSocket timed out'))
    let timer = setTimeout(timeout, HANDSHAKE_MS)
    const abort = () => fail(init.signal?.reason ?? new DOMException('Codex session closed', 'AbortError'), true)
    slot.cancel = abort
    init.signal?.addEventListener('abort', abort, { once: true })

    function finish(keep = false) {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', abort)
      retiring.delete(slot)
      slot.cancel = undefined
      slot.socket?.off('error', rememberError)
      slot.socket?.off('message', message)
      slot.socket?.off('close', closed)
      if (keep && slot.proxyKey === proxyKey && slots.get(key) === slot) park(key, slot)
      else discard(key, slot)
    }

    function rememberError(error: Error) {
      socketError = error
    }

    function closed() {
      const cause = socketError?.code
        ? socketError
        : Object.assign(new Error('Codex WebSocket closed before completion'), { code: 'ECONNRESET' })
      fail(new ProviderTransportError('stream', cause))
    }

    function fail(error: unknown, cancelled = false) {
      if (slot.cancel !== abort) return
      const cooldown = slots.get(key) === slot
      finish()
      if (stream) stream.error(error)
      else if (cancelled) reject(error)
      else {
        if (cooldown && !opened) {
          coolDownUpgrade(upgradeKey(target, slot.proxyKey, route))
        } else if (cooldown && !reused) {
          park(key, { created: Date.now(), credential: slot.credential, proxyKey })
        }
        resolve(undefined)
      }
    }

    function message(raw: WebSocket.RawData) {
      try {
        const event = JSON.parse(raw.toString())
        if (typeof event?.type !== 'string' || !event.type) throw new Error('Invalid Codex response')
        const failed = event.type === 'error' || event.type === 'response.failed'
        if (!stream && failed) {
          const error = event.error ?? event.response?.error ?? event
          if (error.code === CONNECTION_LIMIT || event.code === CONNECTION_LIMIT) {
            finish()
            resolve(CONNECTION_LIMIT)
            return
          }
          const status = event.status ?? event.status_code ?? error.status
          if (Number.isInteger(status) && status >= 400 && status <= 599) {
            finish()
            resolve(Response.json({ error }, { status, headers: extractErrorHeaders(event, error) }))
            return
          }
        }
        if (!stream) {
          clearTimeout(timer)
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller
            },
            cancel: abort
          })
          resolve(new Response(readable, { headers: { 'content-type': 'text/event-stream' } }))
        }
        if (event.type === 'response.done') event.type = 'response.completed'
        stream!.enqueue(Buffer.from('data: ' + JSON.stringify(event) + '\n\n'))
        if (failed || event.type === 'response.completed' || event.type === 'response.incomplete') {
          stream!.close()
          finish(!failed)
        }
      } catch (error) {
        fail(error)
      }
    }

    function write(socket: WebSocket) {
      opened = true
      clearTimeout(timer)
      timer = setTimeout(timeout, FIRST_EVENT_MS)
      const trace = init[HTTP_TRACE_FINAL_BODY_SLOT]
      if (trace) trace.body = init.body
      socket.send(JSON.stringify({ ...body, type: 'response.create' }), (error) => {
        if (error) fail(error)
      })
    }

    async function start() {
      route = await resolveRoute(target)
      if (slot.cancel !== abort) return
      if (slot.socket && (slot.proxyRoute !== route || slot.socket.readyState !== WebSocket.OPEN)) {
        slot.socket.terminate()
        slot.socket = undefined
        reused = false
      }
      if (!slot.socket) {
        if (upgradeCooldowns.has(upgradeKey(target, slot.proxyKey, route))) {
          finish()
          resolve(undefined)
          return
        }
        const agent = await proxyAgentFromRoute(route)
        if (slot.cancel !== abort) return
        slot.proxyRoute = route
        slot.created = Date.now()
        const options = {
          [SKIP_GLOBAL_NODE_PROXY]: true,
          headers: Object.fromEntries(headers),
          agent,
          handshakeTimeout: HANDSHAKE_MS
        }
        const socket = new WebSocket(target, options)
        slot.socket = socket
        watchSocket(key, slot, socket)
        socket.once('unexpected-response', (_req, res) => {
          const status = res.statusCode
          if (status !== 401 && status !== 429) {
            res.destroy()
            fail(new Error('WebSocket upgrade rejected'))
            return
          }
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('error', fail)
          res.on('end', () => {
            if (slot.cancel !== abort) return
            finish()
            resolve(
              new Response(Buffer.concat(chunks), {
                status,
                headers: new Headers(
                  Object.entries(res.headers).flatMap(([name, value]) => (value ? [[name, String(value)]] : []))
                )
              })
            )
          })
        })
        socket.once('open', () => {
          socket.removeAllListeners('unexpected-response')
          write(socket)
        })
      }
      slot.socket.on('error', rememberError)
      slot.socket.once('close', closed)
      slot.socket.on('message', message)
      if (slot.socket.readyState === WebSocket.OPEN) write(slot.socket)
    }
    void start().catch(fail)
  })
}

export const codexWebSocketPool = { send, closeAll }
