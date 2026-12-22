import { createHash } from 'node:crypto'

import { session } from 'electron'
import WebSocket from 'ws'

import { HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot } from '../utils/customFetch'
import { buildCodexWebSocketHeaders } from './codex'

const IDLE_MS = 5 * 60_000
const MAX_AGE_MS = 45 * 60_000
const FIRST_EVENT_MS = 15_000

async function proxyAgent(url: URL) {
  const route = await session.defaultSession.resolveProxy(url.href)
  const [kind, address] = route.split(';')[0].trim().split(/\s+/)
  if (kind === 'DIRECT') return undefined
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

interface Slot {
  socket?: WebSocket
  created: number
  credential: string
  proxyKey: string | null
  idle?: NodeJS.Timeout
  cancel?: () => void
}
const slots = new Map<string, Slot>()
const retiring = new Set<Slot>()
let proxyKey: string | null = null

function discard(key: string, slot: Slot) {
  if (slots.get(key) === slot) slots.delete(key)
  clearTimeout(slot.idle)
  slot.socket?.terminate()
}

function closeAll() {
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
    if (!slot.cancel) discard(key, slot)
  })
}

const CONNECTION_LIMIT = 'websocket_connection_limit_reached'

async function send(url: URL, init: RequestInit, body: Record<string, unknown>, appliedProxyKey: string | null) {
  init.signal?.throwIfAborted()
  if (proxyKey !== appliedProxyKey) {
    for (const [key, slot] of slots) {
      if (slot.cancel) {
        slots.delete(key)
        retiring.add(slot)
      } else discard(key, slot)
    }
    proxyKey = appliedProxyKey
  }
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
    const response = await exchange(key, slot, url, headers, init, body)
    if (response !== CONNECTION_LIMIT) return response
  }
  return undefined
}

function exchange(
  key: string,
  slot: Slot,
  url: URL,
  headers: Headers,
  init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot },
  body: Record<string, unknown>
) {
  return new Promise<Response | undefined | typeof CONNECTION_LIMIT>((resolve, reject) => {
    const reused = Boolean(slot.socket)
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined
    const timer = setTimeout(() => fail(new Error('Codex WebSocket timed out')), FIRST_EVENT_MS)
    const abort = () => fail(init.signal?.reason ?? new DOMException('Codex session closed', 'AbortError'), true)
    slot.cancel = abort
    init.signal?.addEventListener('abort', abort, { once: true })

    function finish(keep = false) {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', abort)
      retiring.delete(slot)
      slot.cancel = undefined
      slot.socket?.off('message', message)
      slot.socket?.off('close', closed)
      if (keep && slot.proxyKey === proxyKey && slots.get(key) === slot) park(key, slot)
      else discard(key, slot)
    }

    function closed() {
      fail(new Error('Codex WebSocket closed before completion'))
    }

    function fail(error: unknown, cancelled = false) {
      if (slot.cancel !== abort) return
      const cooldown = !reused && slots.get(key) === slot
      finish()
      if (stream) stream.error(error)
      else if (cancelled) reject(error)
      else {
        if (cooldown) park(key, { created: Date.now(), credential: slot.credential, proxyKey })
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
            resolve(Response.json({ error }, { status }))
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
      const trace = init[HTTP_TRACE_FINAL_BODY_SLOT]
      if (trace) trace.body = init.body
      socket.send(JSON.stringify({ ...body, type: 'response.create' }), (error) => {
        if (error) fail(error)
      })
    }

    async function start() {
      if (!slot.socket) {
        const agent = await proxyAgent(url)
        if (slot.cancel !== abort) return
        const target = new URL(url)
        target.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        const socket = new WebSocket(target, {
          headers: Object.fromEntries(headers),
          agent,
          handshakeTimeout: FIRST_EVENT_MS
        })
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
      slot.socket.once('close', closed)
      slot.socket.on('message', message)
      if (slot.socket.readyState === WebSocket.OPEN) write(slot.socket)
    }
    void start().catch(fail)
  })
}

export const codexWebSocketPool = { send, closeAll }
