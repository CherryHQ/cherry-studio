import * as z from 'zod'

import { collectGenUiIssues, type GenUiInput, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import type { ViewRequest } from '@cherrystudio/plugin-sdk/gen-ui/worker'

const maxMounts = 8
const maxFrameLength = 256 * 1024
let mounts = 0

const address = z.object({ mountId: z.string(), revision: z.int().positive(), frame: z.int().positive() })
const output = address
  .extend({
    events: z.array(z.strictObject({ id: z.string(), eventId: z.int().positive() })).max(1024),
    elements: z
      .array(
        z.strictObject({
          id: z.string(),
          type: z.string(),
          props: z.record(z.string(), z.unknown()),
          children: z.array(z.string()).optional()
        })
      )
      .max(1024)
  })
  .strict()

interface Reading {
  revision: number
  fallback: GenUiInput
  refs: readonly string[]
  props: Record<string, unknown>
}

export interface SurfaceFrame {
  revision: number
  input: GenUiInput
  local: ReadonlyMap<string, number>
  current(): boolean
  click(eventId: number): void
}

// Bind only this contribution. Rich business buttons must also display the approved number, title and icon.
function project(frame: z.infer<typeof output>, reading: Reading) {
  if (new Set(frame.elements.map(({ id }) => id)).size !== frame.elements.length) throw new Error('Duplicate node')
  const approved = new Map(reading.fallback.elements.map((element) => [element.id, element]))
  const refs = new Set(reading.refs)
  const ids = new Map(frame.events.map(({ id, eventId }) => [id, eventId]))
  if (ids.size !== frame.events.length || new Set(ids.values()).size !== ids.size) throw new Error('Duplicate event')
  const local = new Map<string, number>()
  const elements: unknown[] = []
  for (const node of frame.elements) {
    if (node.type !== 'Button') {
      elements.push(node)
      continue
    }
    const event = ids.get(node.id)
    const original = approved.get(node.id)
    if (event !== undefined) {
      if (original?.type === 'Button' || 'actionRef' in node.props || 'message' in node.props)
        throw new Error('Mixed button effects')
      ids.delete(node.id)
      const ref = [frame.mountId, frame.revision, frame.frame, event].join('/')
      if (refs.has(ref)) throw new Error('Ambiguous action')
      local.set(ref, event)
      elements.push({ ...node, props: { ...node.props, actionRef: ref } })
      continue
    }
    if (
      original?.type !== 'Button' ||
      !original.props.actionRef ||
      original.props.actionRef !== node.props.actionRef ||
      original.props.label !== node.props.label ||
      !refs.has(original.props.actionRef) ||
      'message' in node.props ||
      node.children !== undefined
    )
      throw new Error('Unbound business action')
    elements.push({ ...original, props: { ...original.props, ...node.props } })
    for (const id of original.children ?? []) elements.push(approved.get(id))
  }
  if (ids.size) throw new Error('Unbound event')
  const input = genUiInputSchema.parse({ elements })
  if (collectGenUiIssues(input, { localImages: false }).length) throw new Error('Invalid view')
  return { input, local }
}

/** One private channel per mounted contribution. Never send a window, page target or server context. */
export class SurfaceWorker {
  private worker?: Worker
  private url?: string
  private mountId = ''
  private reading?: Reading
  private sent = 0
  private frame = 0
  private deadline?: ReturnType<typeof setTimeout>
  private burst = 0
  private since = 0

  constructor(private readonly publish: (frame?: SurfaceFrame) => void) {}

  update(source: string, reading: Reading) {
    this.reading = reading
    if (!this.worker) {
      if (mounts >= maxMounts) return
      try {
        this.mountId = crypto.randomUUID()
        this.burst = 0
        this.since = performance.now()
        this.url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
        const worker = new Worker(this.url, { type: 'module', name: 'cherry-plugin-view' })
        this.worker = worker
        mounts++
        worker.onmessage = (event) => {
          if (this.worker === worker) this.receive(event)
        }
        worker.onmessageerror = worker.onerror = () => {
          if (this.worker === worker) this.fail()
        }
      } catch {
        this.fail()
        return
      }
    }
    // Coalesce replacements while the Worker is busy. Never queue a click for another frame.
    if (!this.deadline) this.render(reading)
  }

  private render({ revision, props }: Reading) {
    this.sent = revision
    this.frame = 0
    this.send({ kind: 'render', mountId: this.mountId, revision, props })
  }

  private send(message: ViewRequest) {
    try {
      this.deadline = setTimeout(this.fail, 3000)
      this.worker!.postMessage(message)
    } catch {
      this.fail()
    }
  }

  private receive({ data }: MessageEvent<unknown>) {
    const reading = this.reading
    const worker = this.worker
    if (!worker || !reading) return
    try {
      if (typeof data !== 'string' || data.length > maxFrameLength) throw new Error('Invalid frame size')
      const now = performance.now()
      if (now - this.since >= 1000) {
        this.since = now
        this.burst = 0
      }
      if (++this.burst > 60) throw new Error('Frame budget exceeded')
      const raw: unknown = JSON.parse(data)
      const { mountId, revision, frame } = address.parse(raw)
      if (mountId !== this.mountId || revision !== this.sent || frame <= this.frame) return
      clearTimeout(this.deadline)
      this.deadline = undefined
      if (reading.revision !== revision) {
        this.render(reading)
        return
      }
      const view = project(output.parse(raw), reading)
      this.frame = frame
      const current = () => this.worker === worker && this.reading === reading && this.frame === frame
      this.publish({
        ...view,
        revision,
        current,
        click: (eventId) => {
          if (current() && !this.deadline) this.send({ kind: 'click', mountId, revision, frame, eventId })
        }
      })
    } catch {
      this.fail()
    }
  }

  private readonly fail = () => {
    this.dispose()
    this.publish()
  }

  dispose() {
    clearTimeout(this.deadline)
    this.deadline = undefined
    this.reading = undefined
    if (this.worker) {
      this.worker.onmessage = this.worker.onmessageerror = this.worker.onerror = null
      this.worker.terminate()
      this.worker = undefined
      mounts--
    }
    if (this.url) URL.revokeObjectURL(this.url)
    this.url = undefined
  }
}
