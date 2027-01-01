import * as z from 'zod'

import {
  collectGenUiIssues,
  type GenUiDocument,
  type GenUiFieldNode,
  readGenUi,
  type GenUiInput,
  type GenUiInputElement,
  genUiInputSchema
} from '@cherrystudio/gen-ui-protocol'
import type { ViewForm, ViewRequest } from '@cherrystudio/plugin-sdk/gen-ui/worker'
import { acceptsFieldValue, commandFields } from '@shared/utils/surfaceForm'

const maxMounts = 8
const maxFrameLength = 256 * 1024
let mounts = 0

const address = z.object({ mountId: z.string(), revision: z.int().positive(), frame: z.int().positive() })
const output = address
  .extend({
    events: z
      .array(
        z.strictObject({
          id: z.string(),
          eventId: z.int().positive(),
          value: z.union([z.string().max(16384), z.array(z.string()).max(1024)]).optional()
        })
      )
      .max(1024),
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

type Value = string | string[]
interface Edit {
  field: GenUiFieldNode
  value: Value
}
interface FieldEvent extends Edit {
  eventId: number
}

interface Reading {
  revision: number
  fallback: GenUiInput
  refs: readonly string[]
  props: Record<string, unknown>
  form?: ViewForm
  document?: GenUiDocument
}

export interface SurfaceFrame {
  revision: number
  input: GenUiInput
  local: ReadonlyMap<string, number>
  disabled: ReadonlySet<string>
  fields: ReadonlyMap<string, FieldEvent>
  editing: boolean
  current(): boolean
  click(eventId: number): void
}

type NodeIndex = ReadonlyMap<string, GenUiInputElement>
type BoundButton = Extract<GenUiInputElement, { type: 'Button' }>

// Both inputs have already passed the graph checks, including the nesting limit.
function* descendants(nodes: NodeIndex, node: GenUiInputElement): Generator<GenUiInputElement> {
  if (!('children' in node)) return
  for (const id of node.children ?? []) {
    const child = nodes.get(id)!
    yield child
    yield* descendants(nodes, child)
  }
}

function facts(nodes: NodeIndex, button: BoundButton) {
  return [...descendants(nodes, button)].filter((node) => node.type !== 'Stack' && node.type !== 'Grid')
}

function restoreFacts(approved: NodeIndex, projected: NodeIndex, button: BoundButton) {
  const original = approved.get(button.id)
  if (original?.type !== 'Button') throw new Error('Unbound action')
  const source = facts(approved, original)
  const visible = facts(projected, button)
  if (!source.length || source.length !== visible.length) throw new Error('Missing button content')
  for (const [index, node] of visible.entries()) {
    const fact = source[index]
    if (node.id !== fact.id || node.type !== fact.type) throw new Error('Changed button content')
    if (node.type === 'Text' && fact.type === 'Text') {
      const { align, alignSelf, basis, grow, shrink, ...props } = node.props
      if (
        props.text !== fact.props.text ||
        (props.tone !== undefined && props.tone !== (fact.props.tone ?? 'default')) ||
        (props.truncate && !fact.props.truncate) ||
        (props.lineClamp !== undefined && props.lineClamp !== fact.props.lineClamp)
      )
        throw new Error('Changed button text')
      node.props = { ...fact.props, align, alignSelf, basis, grow, shrink }
    } else if (node.type === 'Badge' && fact.type === 'Badge') {
      if (node.props.label !== fact.props.label || (node.props.tone ?? 'neutral') !== (fact.props.tone ?? 'neutral'))
        throw new Error('Changed badge')
      node.props = fact.props
    } else if (node.type === 'Icon' && fact.type === 'Icon') {
      if (
        node.props.name !== fact.props.name ||
        node.props.symbol !== fact.props.symbol ||
        (node.props.tone ?? 'default') !== (fact.props.tone ?? 'default')
      )
        throw new Error('Changed icon')
      node.props = fact.props
    } else throw new Error('Unexpected button content')
  }
}

// Layout can change, but an approved field must not move behind a disclosure or a filter.
function fieldVisibility(document: GenUiDocument) {
  const contexts = new Map<string, string>()
  function visit(id: string, context: string) {
    const node = document.nodes[id]
    if (
      node.type === 'Popover' ||
      node.type === 'Tab' ||
      (node.type === 'List' && node.props.preview) ||
      (node.type === 'Table' && node.props.filter)
    ) {
      context += JSON.stringify([node.id, node.type, node.props])
    }
    if (node.type === 'Tabs') context += JSON.stringify([node.id, node.children[0]])
    if (node.type === 'Table' && node.props.filter)
      context += JSON.stringify(document.fields.get(node.props.filter.field))
    if (context) contexts.set(id, context)
    for (const [index, child] of node.children.entries()) {
      let visibility = context
      if (node.type === 'List' && node.props.preview && index >= node.props.preview.count) visibility += '/more'
      if (node.type === 'Table' && node.props.filter) {
        const row = document.nodes[child]
        if (row.type === 'TableRow') visibility += JSON.stringify([row.id, row.props.data?.[node.props.filter.key]])
      }
      visit(child, visibility)
    }
  }
  visit(document.root, '')
  return contexts
}

// Bind only this contribution. A Worker can group approved facts, never choose another target.
function project(frame: z.infer<typeof output>, reading: Reading) {
  if (new Set(frame.elements.map(({ id }) => id)).size !== frame.elements.length) throw new Error('Duplicate node')
  const approved = new Map(reading.fallback.elements.map((element) => [element.id, element]))
  const refs = new Set(reading.refs)
  const ids = new Map(frame.events.map((event) => [event.id, event]))
  const disabled = new Set<string>()
  if (ids.size !== frame.events.length || new Set(frame.events.map((event) => event.eventId)).size !== ids.size)
    throw new Error('Duplicate event')
  const local = new Map<string, number>()
  const elements: unknown[] = []
  const regrouped = new Set<string>()
  for (const node of frame.elements) {
    if (node.type !== 'Button') {
      elements.push(node)
      continue
    }
    if ('disabled' in node.props) {
      if (typeof node.props.disabled !== 'boolean') throw new Error('Invalid disabled state')
      if (node.props.disabled) disabled.add(node.id)
      delete node.props.disabled
    }
    const event = ids.get(node.id)
    const original = approved.get(node.id)
    if (event !== undefined) {
      if (
        event.value !== undefined ||
        original?.type === 'Button' ||
        'actionRef' in node.props ||
        'message' in node.props
      )
        throw new Error('Mixed button effects')
      ids.delete(node.id)
      const ref = [frame.mountId, frame.revision, frame.frame, event.eventId].join('/')
      if (refs.has(ref)) throw new Error('Ambiguous action')
      local.set(ref, event.eventId)
      elements.push({ ...node, props: { ...node.props, actionRef: ref } })
      continue
    }
    if (
      original?.type !== 'Button' ||
      !original.props.actionRef ||
      original.props.actionRef !== node.props.actionRef ||
      original.props.label !== node.props.label ||
      !refs.has(original.props.actionRef) ||
      'message' in node.props
    )
      throw new Error('Unbound business action')
    const props = { ...original.props, ...node.props }
    if (node.children?.length) {
      regrouped.add(node.id)
      elements.push({ ...node, props })
    } else {
      elements.push({ ...original, props }, ...descendants(approved, original))
    }
  }
  const input = genUiInputSchema.parse({ elements })
  if (collectGenUiIssues(input, { localImages: false }).length) throw new Error('Invalid view')
  if (regrouped.size) {
    const projected = new Map(input.elements.map((node) => [node.id, node]))
    for (const node of input.elements)
      if (node.type === 'Button' && regrouped.has(node.id)) restoreFacts(approved, projected, node)
  }
  const fields = new Map<string, FieldEvent>()
  if (ids.size || reading.form) {
    const document = readGenUi(input)
    if (!document) throw new Error('Missing fields')
    for (const [name, field] of document.fields) {
      const event = ids.get(field.id)
      if (!event) continue
      if (event.value === undefined || !acceptsFieldValue(field, event.value)) throw new Error('Invalid control')
      fields.set(name, { field, eventId: event.eventId, value: event.value })
      ids.delete(field.id)
    }
    if (reading.form && reading.document) {
      const before = fieldVisibility(reading.document)
      const after = fieldVisibility(document)
      for (const field of commandFields(document, Object.keys(reading.form.values))) {
        const issued = reading.document.fields.get(field.props.name)
        if (!issued || !sameField(issued, field) || before.get(issued.id) !== after.get(field.id))
          throw new Error('Changed command field')
      }
    }
    if (ids.size) throw new Error('Unbound event')
  }
  return { input, local, fields, disabled }
}

function sameField(first: GenUiFieldNode, second: GenUiFieldNode) {
  return (
    first.id === second.id && first.type === second.type && JSON.stringify(first.props) === JSON.stringify(second.props)
  )
}

/** One private channel per mounted contribution. Never send a window, page target or server context. */
export class SurfaceWorker {
  private worker?: Worker
  private url?: string
  private mountId = ''
  private reading?: Reading
  private readonly edits = new Map<string, Edit>()
  private fields = new Map<string, FieldEvent>()
  private pending = false
  private sentPending = false
  private sent = 0
  private frame = 0
  private deadline?: ReturnType<typeof setTimeout>
  private burst = 0
  private since = 0

  constructor(private readonly publish: (frame?: SurfaceFrame) => void) {}

  update(source: string, reading: Reading) {
    this.reading = reading
    this.pending = reading.form?.pending ?? false
    this.edits.clear()
    this.fields.clear()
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

  private render({ revision, props, form }: Reading) {
    this.sent = revision
    this.frame = 0
    this.sentPending = form?.pending ?? false
    this.send({ kind: 'render', mountId: this.mountId, revision, props, ...(form && { form }) })
  }

  setPending(pending: boolean) {
    this.pending = pending
    this.flush()
  }

  change(field: GenUiFieldNode, value: Value) {
    if (!this.worker || !this.reading) return false
    const { name } = field.props
    if (this.reading.form && Object.hasOwn(this.reading.form.values, name))
      this.reading.form = { ...this.reading.form, values: { ...this.reading.form.values, [name]: value } }
    if (this.frame && !this.fields.has(name)) return false
    this.edits.set(name, { field, value })
    this.flush()
    return true
  }

  private flush() {
    if (!this.worker || this.deadline || !this.frame) return
    const address = { mountId: this.mountId, revision: this.sent, frame: this.frame }
    for (const [name, edit] of this.edits) {
      this.edits.delete(name)
      const handler = this.fields.get(name)
      if (!handler || !sameField(handler.field, edit.field)) continue
      this.send({ ...address, kind: 'change', eventId: handler.eventId, value: edit.value })
      return
    }
    if (this.reading?.form && this.pending !== this.sentPending) {
      this.sentPending = this.pending
      this.send({ kind: 'pending', mountId: this.mountId, revision: this.sent, pending: this.pending })
    }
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
      this.fields = view.fields
      for (const [name, expected] of Object.entries(reading.form?.values ?? {})) {
        const handler = view.fields.get(name)
        if (handler && !this.edits.has(name) && JSON.stringify(expected) !== JSON.stringify(handler.value))
          throw new Error('Unacknowledged command value')
      }
      this.flush()
      const current = () => this.worker === worker && this.reading === reading && this.frame === frame
      this.publish({
        ...view,
        editing: !!this.deadline,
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
    this.fields.clear()
    this.edits.clear()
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
