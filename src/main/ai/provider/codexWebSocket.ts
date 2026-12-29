import { createHash } from 'node:crypto'
import { buffer } from 'node:stream/consumers'

import { createWebSocketFetch } from '@vercel/ai-sdk-openai-websocket-fetch'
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
  fetch?: ReturnType<typeof createWebSocketFetch>
  proxyRoute?: string
  created: number
  handshake: string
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
  slot.fetch?.close()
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

// Keep idle timers outside the turn closure so the pool releases large prompts.
function park(key: string, slot: Slot) {
  slots.set(key, slot)
  slot.idle = setTimeout(discard, IDLE_MS, key, slot)
  slot.idle.unref()
}

const CONNECTION_LIMIT = 'websocket_connection_limit_reached'

async function send(url: URL, init: RequestInit, appliedProxyKey: string | null) {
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
  const handshake = createHash('sha256')
    .update(JSON.stringify([...headers]))
    .digest('hex')
  for (let attempt = 0; attempt < 2; attempt++) {
    let slot = slots.get(key)
    // Concurrent turns and a recent failed upgrade both use sticky HTTP.
    if (slot && (slot.cancel || !slot.fetch)) return undefined
    if (slot && (slot.handshake !== handshake || Date.now() - slot.created >= MAX_AGE_MS)) {
      discard(key, slot)
      slot = undefined
    }
    slot ??= { created: Date.now(), handshake }
    slots.set(key, slot)
    clearTimeout(slot.idle)
    const response = await exchange(key, slot, target, headers, init)
    if (response !== CONNECTION_LIMIT) return response
  }
  return undefined
}

function exchange(
  key: string,
  slot: Slot,
  target: URL,
  headers: Headers,
  init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot }
) {
  const result = Promise.withResolvers<Response | undefined | typeof CONNECTION_LIMIT>()
  const controller = new AbortController()
  let route: string | undefined
  let phase: 'connecting' | 'new' | 'reused' | 'streaming' = 'connecting'
  let pending: WebSocket | undefined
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
    if (keep && slots.get(key) === slot) park(key, slot)
    else discard(key, slot)
  }

  function fail(error: Error, cancelled = false) {
    if (slot.cancel !== abort) return
    const cooldown = slots.get(key) === slot
    finish()
    controller.abort(error)
    pending?.terminate()
    if (phase === 'streaming') return
    if (cancelled) return result.reject(error)
    if (cooldown && phase === 'connecting') coolDownUpgrade(upgradeKey(target, proxyKey, route))
    else if (cooldown && phase === 'new') {
      slot.fetch = undefined
      park(key, slot)
    }
    result.resolve(undefined)
  }

  async function start() {
    route = await resolveRoute(target)
    if (slot.cancel !== abort) return
    if (slot.proxyRoute !== route) {
      slot.fetch?.close()
      slot.fetch = undefined
      slot.proxyRoute = route
    }
    if (!slot.fetch && upgradeCooldowns.has(upgradeKey(target, proxyKey, route))) {
      finish()
      result.resolve(undefined)
      return
    }
    const agent = await proxyAgentFromRoute(route)
    if (slot.cancel !== abort) return
    slot.fetch ??= createWebSocketFetch({ url: target.href })
    // The adapter resolves at send time. Hold the HTTP fallback boundary until its first event.
    const response = slot.fetch(target, {
      ...init,
      signal: controller.signal,
      createSocket(url) {
        slot.created = Date.now()
        const options = {
          [SKIP_GLOBAL_NODE_PROXY]: true,
          headers: Object.fromEntries(headers),
          agent
        }
        const socket = new WebSocket(url, options)
        pending = socket
        socket.once('unexpected-response', async (_req, res) => {
          const status = res.statusCode
          if (status !== 401 && status !== 429) {
            res.destroy()
            return fail(new Error('WebSocket upgrade rejected'))
          }
          // An authoritative rejection must survive even a truncated response body.
          clearTimeout(timer)
          timer = setTimeout(() => res.destroy(), HANDSHAKE_MS)
          const body = await buffer(res).catch(() => null)
          if (slot.cancel !== abort) return
          finish()
          result.resolve(new Response(body, { status, headers: res.headers as Record<string, string> }))
          socket.terminate()
        })
        return socket
      },
      onEvent(event, done) {
        if (typeof event.type !== 'string' || !event.type) throw new Error('Invalid Codex response')
        const failed = event.type === 'error' || event.type === 'response.failed'
        if (phase !== 'streaming' && failed) {
          const error = event.error ?? event.response?.error ?? event
          if (error.code === CONNECTION_LIMIT || event.code === CONNECTION_LIMIT) {
            finish()
            result.resolve(CONNECTION_LIMIT)
            return
          }
          const status = event.status ?? event.status_code ?? error.status
          if (Number.isInteger(status) && status >= 400 && status <= 599) {
            finish()
            result.resolve(Response.json({ error }, { status, headers: extractErrorHeaders(event, error) }))
            return
          }
        }
        if (phase !== 'streaming') {
          phase = 'streaming'
          clearTimeout(timer)
          result.resolve(response)
        }
        if (done) finish(!failed)
      },
      onError(error) {
        const failure = new ProviderTransportError('stream', error)
        fail(failure)
        return failure
      }
    })
    await response
    if (slot.cancel !== abort) return
    phase = pending ? 'new' : 'reused'
    pending?.removeAllListeners('unexpected-response')
    pending = undefined
    clearTimeout(timer)
    timer = setTimeout(timeout, FIRST_EVENT_MS)
    const trace = init[HTTP_TRACE_FINAL_BODY_SLOT]
    if (trace) trace.body = init.body
  }
  void start().catch((error) => fail(error))
  return result.promise
}

export const codexWebSocketPool = { send, closeAll }
