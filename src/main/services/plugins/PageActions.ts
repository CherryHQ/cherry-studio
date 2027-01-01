import { randomUUID } from 'node:crypto'

import * as z from 'zod'

import type { EventPayload, InputFor } from '@shared/ipc/types'
import { pageActionPreviewLimit } from '@shared/utils/pluginSurfaces'

import type { SurfacePublication } from './SurfacePublication'

type Page = Awaited<ReturnType<SurfacePublication['openPage']>>
type Reply = { status: 'cancelled' | 'error' } | { status: 'done'; data?: unknown }
type HostAction = EventPayload<'plugin.page.action'>['action']

type Decision = { token: string; finish: (reply: Reply) => void; settled: Promise<Reply> }

// Allow full review bodies and inline comments. Quotes and read-only requests keep their smaller limits.
const maxCommandBytes = 512 * 1024
const intentSchema = z.strictObject({ modelId: z.uuid(), intent: z.json() })

async function readIntent(request: Request, limit = 32 * 1024) {
  if (request.headers.get('content-type') !== 'application/json' || !request.body)
    throw new Error('Missing page intent')
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let body = ''
  let left = limit
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      left -= value.length
      if (left < 0) throw new Error('Oversized page intent')
      body += decoder.decode(value, { stream: true })
    }
    return intentSchema.parse(JSON.parse(body + decoder.decode()))
  } finally {
    await reader.cancel()
  }
}

/** One model and at most one active gesture-gated action per attached guest. */
export class PageActions {
  private model?: { id: string; data: unknown }
  private active?: Decision & { result?: { data: unknown; workspace: boolean } }
  private revision = 0
  private cacheVersion = 0
  private sendVersion?: () => void
  private closeStream?: () => void
  private subscription?: AbortController
  private queued = false

  constructor(
    private readonly page: Page,
    private readonly dispatch: (payload: { token: string; action: HostAction }) => void,
    private readonly openLink: (url: string) => Promise<void>,
    private readonly refreshOnOpen = false
  ) {}

  readonly invalidate = () => {
    this.cacheVersion++
    if (this.queued) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      this.sendVersion?.()
    })
  }

  private reader() {
    if (!this.subscription) return
    const signal = this.subscription.signal
    return {
      signal,
      changed: () => {
        if (!signal.aborted) this.invalidate()
      }
    }
  }

  dispose() {
    this.closeStream?.()
    this.subscription?.abort()
    this.model = undefined
    this.cancel()
  }

  // The guest gets no event names, payloads, credentials or other pages' model identifiers.
  changes(signal: AbortSignal) {
    if (this.sendVersion || signal.aborted) return new Response(null, { status: 409 })
    if (this.subscription?.signal.aborted) {
      this.subscription = new AbortController()
      // The page must re-read its visible queries after reconnecting, even if no event was queued.
      this.cacheVersion++
    }
    const subscription = this.subscription
    let detach: () => void
    let sent = -1
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = () => {
          if (this.active || sent === this.cacheVersion || !controller.desiredSize) return
          sent = this.cacheVersion
          controller.enqueue(new TextEncoder().encode('data: ' + sent + '\n\n'))
        }
        this.sendVersion = send
        const close = () => {
          detach()
          controller.close()
        }
        this.closeStream = close
        const timer = setInterval(this.invalidate, 60_000)
        detach = () => {
          clearInterval(timer)
          signal.removeEventListener('abort', close)
          if (this.sendVersion === send) {
            this.sendVersion = undefined
            this.closeStream = undefined
            subscription?.abort()
          }
        }
        signal.addEventListener('abort', close, { once: true })
        send()
      },
      pull: () => this.sendVersion?.(),
      cancel: () => detach()
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
  }

  cancel() {
    const action = this.active
    if (!action) return
    this.active = undefined
    action.finish({ status: 'cancelled' })
  }

  async read(signal: AbortSignal, query?: string) {
    const revision = ++this.revision
    // An in-flight command may have already reached the remote; wait for it to settle before replacing the model.
    if (this.active) await this.active.settled
    signal.throwIfAborted()
    if (this.revision !== revision) throw new Error('Superseded model')
    this.model = undefined
    this.cancel()
    const cacheVersion = this.cacheVersion
    this.subscription?.abort()
    const subscription = new AbortController()
    this.subscription = subscription
    const data = await this.page
      .read(signal, query, revision === 1 && this.refreshOnOpen, this.reader())
      .catch((error) => {
        subscription.abort()
        throw error
      })
    if (this.revision !== revision) throw new Error('Superseded model')
    const modelId = randomUUID()
    this.model = { id: modelId, data }
    return { modelId, data, cacheVersion, previewLimit: pageActionPreviewLimit }
  }

  async bindQuery(request: Request) {
    const { modelId, intent } = await readIntent(request)
    const model = this.model
    if (!model || model.id !== modelId) throw new Error('Stale model')
    return async (signal: AbortSignal) => {
      const data = await this.page.query(model.data, intent, signal, this.reader())
      if (this.model !== model) throw new Error('Superseded model')
      return data
    }
  }

  async refresh(request: Request, signal: AbortSignal) {
    const { modelId, intent } = await readIntent(request)
    if (intent !== null && typeof intent !== 'string') throw new Error('Invalid page focus')
    if (this.model?.id !== modelId || this.active) throw new Error('Stale model')
    await this.page.revalidate(signal)
    if (this.model?.id !== modelId || this.active) throw new Error('Stale model')
    const version = this.cacheVersion
    await this.page.refresh(this.model.data, intent ?? undefined)
    // An observed refresh may already have delivered the changed result.
    if (version === this.cacheVersion) this.invalidate()
  }

  async execute(request: Request, signal: AbortSignal) {
    const { modelId, intent } = await readIntent(request, maxCommandBytes)
    const model = this.model
    if (!model || model.id !== modelId || this.active) throw new Error('Stale model')
    const action = await this.page.prepare(model.data, intent, signal)
    const { kind, preview } = action
    if (
      this.model !== model ||
      this.active ||
      (kind === 'quote'
        ? typeof preview !== 'string' ||
          !preview.trim() ||
          preview.length > pageActionPreviewLimit ||
          !this.page.request.scope
        : kind !== 'command' ||
          typeof action.run !== 'function' ||
          (preview !== undefined && (typeof preview !== 'string' || Buffer.byteLength(preview) > maxCommandBytes)))
    )
      throw new Error('Invalid page action')
    const token = randomUUID()
    const { promise, resolve } = Promise.withResolvers<Reply>()
    const current: Decision & { result?: { data: unknown; workspace: boolean } } = {
      token,
      finish: resolve,
      settled: promise
    }
    this.active = current
    try {
      await this.page.revalidate(signal)
      if (this.model !== model || this.active !== current) throw new Error('Expired page model')
      if (action.kind === 'quote') {
        current.result = { data: undefined, workspace: false }
        this.dispatch({
          token,
          action: { kind: 'quote', sessionId: this.page.request.scope!.sessionId, selectedText: action.preview }
        })
        return { result: promise.finally(() => this.sendVersion?.()) }
      }
      const reply = await action.run(signal)
      signal.throwIfAborted()
      const window = reply && (await this.page.revalidate(signal, reply.window))
      if (this.model !== model || this.active !== current) throw new Error('Expired page model')
      if (window?.kind === 'link') {
        await this.openLink(window.url)
        signal.throwIfAborted()
        if (this.model !== model || this.active !== current) throw new Error('Expired page model')
        this.active = undefined
        resolve({ status: 'done', data: reply?.data })
        return { result: promise.finally(() => this.sendVersion?.()) }
      }
      if (window) {
        current.result = { data: reply?.data, workspace: window.kind === 'workspace' }
        this.dispatch({ token, action: { kind: 'window', action: window } })
        return { result: promise.finally(() => this.sendVersion?.()) }
      }
      this.active = undefined
      resolve({ status: 'done', data: reply?.data })
      return { result: promise.finally(() => this.sendVersion?.()) }
    } catch {
      if (this.active === current) this.active = undefined
      resolve({ status: 'error' })
      return { result: promise.finally(() => this.sendVersion?.()) }
    }
  }

  complete({ token, status, workspaceId }: InputFor<'plugin.page.complete'>) {
    const active = this.active
    if (!active?.result || active.token !== token) throw new Error('Expired page response')
    if (status === 'done' && active.result.workspace !== Boolean(workspaceId)) throw new Error('Invalid page response')
    this.active = undefined
    active.finish(
      status === 'done' ? { status, data: workspaceId ? { id: workspaceId } : active.result.data } : { status }
    )
  }
}
