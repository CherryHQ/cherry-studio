import { randomUUID } from 'node:crypto'

import * as z from 'zod'

import type { SurfacePageAction } from '@cherrystudio/plugin-sdk/server'
import type { EventPayload, OutputFor } from '@shared/ipc/types'
import { pageActionPreviewLimit } from '@shared/utils/pluginSurfaces'

import type { SurfacePublication } from './SurfacePublication'

type Page = Awaited<ReturnType<SurfacePublication['openPage']>>
type Notice = EventPayload<'plugin.page.pending'>['action']

const intentSchema = z.strictObject({ modelId: z.uuid(), intent: z.json() })

async function readIntent(request: Request) {
  if (request.headers.get('content-type') !== 'application/json' || !request.body)
    throw new Error('Missing page intent')
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let body = ''
  let left = 32768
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

/** One model and at most one pending confirmation per attached guest. */
export class PageActions {
  private model?: { id: string; data: unknown }
  private pending?: { token: string; action: SurfacePageAction }
  private revision = 0

  constructor(
    private readonly page: Page,
    private readonly notify: (notice: Notice) => void
  ) {}

  async read(signal: AbortSignal, query?: string) {
    const revision = ++this.revision
    this.model = undefined
    if (this.pending) {
      this.pending = undefined
      this.notify(null)
    }
    const data = await this.page.read(signal, query)
    if (this.revision !== revision) throw new Error('Superseded model')
    const modelId = randomUUID()
    this.model = { id: modelId, data }
    return { modelId, data, previewLimit: pageActionPreviewLimit }
  }

  async propose(request: Request, signal: AbortSignal) {
    const { modelId, intent } = await readIntent(request)
    const model = this.model
    if (!model || model.id !== modelId || this.pending) throw new Error('Stale model')
    const action = await this.page.prepare(model.data, intent, signal)
    const { kind, preview } = action
    if (
      this.model !== model ||
      this.pending ||
      typeof preview !== 'string' ||
      !preview.trim() ||
      preview.length > pageActionPreviewLimit ||
      (kind === 'quote' ? !this.page.request.scope : kind !== 'command' || typeof action.run !== 'function')
    )
      throw new Error('Invalid page proposal')
    const token = randomUUID()
    this.pending = { token, action }
    this.notify({ token, kind, preview })
  }

  async decide(token: string, accept: boolean, signal: AbortSignal): Promise<OutputFor<'plugin.page.decide'>> {
    if (!this.pending || this.pending.token !== token) throw new Error('Expired page action')
    const { action } = this.pending
    this.pending = undefined
    if (accept) {
      const model = this.model
      await this.page.revalidate(signal)
      if (this.model !== model) throw new Error('Expired page model')
      if (action.kind === 'quote')
        return { kind: 'quote', sessionId: this.page.request.scope!.sessionId, selectedText: action.preview }
      await action.run(signal)
    }
    return { kind: 'done' }
  }
}
