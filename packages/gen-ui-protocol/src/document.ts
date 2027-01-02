import { parse as parsePartialJson } from 'partial-json'

import {
  GEN_UI_FIELD_TYPES,
  genUiCatalog,
  type GenUiComponentName,
  type GenUiFieldType,
  type GenUiProps,
  isButtonContent
} from './catalog'
import { genUiImageSource, type GenUiImageSource } from './image'
import { type GenUiElement, readElement, type ReadElement } from './read'
import { decodeGenUiElements, MAX_DEPTH, MAX_ELEMENTS } from './schema'
import { displayLines } from './text'
import { genUiMetricTone, type GenUiMetricTone } from './trend'

/** What a reader would otherwise decide for itself, decided once for every platform. */
interface Decided {
  /** `source` is absent for an address no reader may load; `pending` holds the space while it may be half written. */
  Image: GenUiProps<'Image'> & { source?: GenUiImageSource; pending: boolean }
  /** `pending` holds the space while the series may be half written, since a Chart redraws for every value. */
  Chart: GenUiProps<'Chart'> & { pending: boolean }
  /** How many listed children have nothing to show yet; always 0 once the input is complete. */
  Grid: GenUiProps<'Grid'> & { waiting: number }
  /** The color of the change. */
  Metric: GenUiProps<'Metric'> & { tone: GenUiMetricTone }
}

export type GenUiNodeProps<T extends GenUiComponentName> = T extends keyof Decided ? Decided[T] : GenUiProps<T>

/** A node as every reader renders it: defaults filled in, children that render, and platform-neutral decisions made. */
export type GenUiNode = {
  [T in GenUiComponentName]: { id: string; type: T; props: GenUiNodeProps<T>; children: string[] }
}[GenUiComponentName]

export type GenUiFieldNode = Extract<GenUiNode, { type: GenUiFieldType }>

export interface GenUiDocument {
  /** The node to render first: the single top-level element, or a synthetic Stack or Card around several. */
  root: string
  /** Every node that renders, by ID. */
  nodes: Readonly<Record<string, GenUiNode>>
  /** Form fields by name; the first field of a name wins. */
  fields: ReadonlyMap<string, GenUiFieldNode>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parse(text: string, complete: boolean): unknown {
  try {
    return complete ? JSON.parse(text) : parsePartialJson(text)
  } catch {
    return undefined
  }
}

function storedElements(source: unknown, complete: boolean): unknown[] {
  const value = typeof source === 'string' ? parse(source, complete) : source
  if (!isRecord(value)) return []
  // Some runtimes keep the model's arguments as written, including an elements array encoded as a string.
  if (typeof value.elements === 'string') return decodeGenUiElements(value.elements) ?? []
  return Array.isArray(value.elements) ? value.elements : []
}

/** Components too short to grow in place: half of one shows a wrong number or an unstyled label. */
const DRAWN_WHOLE: ReadonlySet<string> = new Set<GenUiComponentName>(['Icon', 'Metric', 'Badge', 'Progress', 'Button'])

function keysAfter<T extends object>(shape: T, key: keyof T & string) {
  const keys = Object.keys(shape)
  return keys.slice(keys.indexOf(key) + 1)
}

const PLACEHOLDERS = {
  Image: {
    sizeProp: 'size',
    sizeSchema: genUiCatalog.Image.props.shape.size.unwrap(),
    afterSize: keysAfter(genUiCatalog.Image.props.shape, 'size'),
    unwrittenProps: { src: '', alt: '' }
  },
  Chart: {
    sizeProp: 'height',
    sizeSchema: genUiCatalog.Chart.props.shape.height.unwrap(),
    afterSize: keysAfter(genUiCatalog.Chart.props.shape, 'height'),
    unwrittenProps: { categories: [''], series: [{ name: '', values: [] }] }
  }
} satisfies Partial<Record<GenUiComponentName, object>>

function hasKnownSize(type: keyof typeof PLACEHOLDERS, props: Record<string, unknown> | undefined) {
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return false
  const { sizeProp, sizeSchema, afterSize } = PLACEHOLDERS[type]
  // A partial token would fall back to the wrong size. Wait for a valid token or a later catalog field.
  return (
    (Object.hasOwn(props, sizeProp) && sizeSchema.safeParse(props[sizeProp]).success) ||
    afterSize.some((key) => Object.hasOwn(props, key) && props[key] !== undefined)
  )
}

/** Reads the element the model is still writing. */
function readUnfinished(raw: unknown): ReadElement | undefined {
  const element = readElement(raw)
  if (!element) return undefined
  const { type, props } = raw as { type: string; props?: Record<string, unknown> }
  if (DRAWN_WHOLE.has(type) || type === 'Select' || type === 'RadioGroup') return { id: element.id, children: [] }
  if (type === 'Image' || type === 'Chart') {
    if (!hasKnownSize(type, props)) return { id: element.id, children: [] }
    return readElement({ id: element.id, type, props: { ...props, ...PLACEHOLDERS[type].unwrittenProps } })
  }
  return element
}

function isField(node: GenUiNode): node is GenUiFieldNode {
  return (GEN_UI_FIELD_TYPES as readonly string[]).includes(node.type)
}

// A popover owns its form. Its fields and cards must not change the surrounding layout.
function hasLooseForm(roots: string[], nodes: ReadonlyMap<string, GenUiNode>) {
  const pending = [...roots]
  let field = false
  while (pending.length) {
    const node = nodes.get(pending.pop()!)!
    if (node.type === 'Card') return false
    if (node.type === 'Popover') continue
    if (isField(node)) field = true
    pending.push(...node.children)
  }
  return field
}

// Follow even malformed edges before the tolerant reader unwraps unknown parents or drops a leaf's children.
function actionDescendants(stored: unknown[]) {
  const nested = new Set<string>()
  const edges = new Map<string, string[]>()
  let budget = MAX_ELEMENTS
  for (const raw of stored) {
    if (!isRecord(raw) || !Array.isArray(raw.children)) continue
    budget -= raw.children.length
    if (budget < 0) return undefined
    const children = raw.children.filter((id): id is string => typeof id === 'string')
    if (raw.type === 'Button') for (const id of children) nested.add(id)
    if (typeof raw.id === 'string') {
      const prior = edges.get(raw.id)
      if (prior) prior.push(...children)
      else edges.set(raw.id, children)
    }
  }
  for (const id of nested) for (const child of edges.get(id) ?? []) nested.add(child)
  return nested
}

function decide(element: GenUiElement, pending: boolean, waiting = 0): GenUiNode {
  switch (element.type) {
    case 'Image':
      return { ...element, props: { ...element.props, source: genUiImageSource(element.props.src), pending } }
    case 'Chart':
      return { ...element, props: { ...element.props, pending } }
    case 'Grid':
      return { ...element, props: { ...element.props, waiting } }
    case 'Metric':
      return { ...element, props: { ...element.props, tone: genUiMetricTone(element.props) } }
    default:
      return element
  }
}

/**
 * Reads a UI leniently into the document every reader renders. `source` is the tool arguments as text, or a
 * stored input object. An element this reader cannot render gives way to its children, and one that has nothing
 * to render is skipped, so one unreadable element never blanks the rest. Returns undefined until some element
 * can render, and for complete text that does not parse.
 *
 * An input that is not `complete` is read as far as it has arrived: short components wait until they are
 * complete, an Image or Chart is listed as soon as its size is known so a placeholder can hold its space, each
 * Grid counts the children still to come, and a UI of Stacks alone reads as nothing yet.
 */
export function readGenUi(
  source: unknown,
  { complete = true, wrapForm = true }: { complete?: boolean; wrapForm?: boolean } = {}
): GenUiDocument | undefined {
  const read = new Map<string, ReadElement>()
  let last: string | undefined
  const stored = storedElements(source, complete)
  const bounded = stored.slice(0, MAX_ELEMENTS)
  const nested = actionDescendants(bounded)
  let exceeded = stored.length > MAX_ELEMENTS || !nested
  for (const [index, raw] of bounded.entries()) {
    const element = !complete && index === stored.length - 1 ? readUnfinished(raw) : readElement(raw)
    last = element?.id
    if (!element || read.has(element.id)) continue
    read.set(element.id, element)
  }
  const listed = new Set([...read.values()].flatMap((element) => element.children))
  const elements = new Map<string, GenUiElement>()
  function hasButtonContent(id: string): boolean {
    const node = elements.get(id)!
    return node.type === 'Stack' || node.type === 'Grid' ? node.children.some(hasButtonContent) : true
  }
  const waiting = new Map<string, number>()
  const placed = new Set<string>()
  const removeSubtree = (id: string): void => {
    const removed = elements.get(id)
    if (!removed) return
    elements.delete(id)
    for (const child of removed.children) removeSubtree(child)
  }
  let cellIndex = 0
  const cell = (slot: string[]): string => {
    if (slot.length === 1) return slot[0]
    // Keep a missing or unknown cell in its original column, including while it streams.
    let id: string
    do id = `$cell${cellIndex++}`
    while (read.has(id))
    elements.set(id, { id, type: 'Stack', props: { direction: 'vertical', gap: 'sm' }, children: slot })
    return id
  }
  // Each element renders once, which also breaks cycles.
  const place = (id: string, depth: number, parent?: string): string[] => {
    const entry = read.get(id)
    if (!entry || placed.has(id)) return []
    if (depth > MAX_DEPTH) exceeded = true
    if (exceeded) return []
    placed.add(id)
    const inAction = nested?.has(id)
    if (inAction && (!entry.element || !isButtonContent(entry.element))) return []
    const slots = entry.children.map((child) => place(child, depth + 1, entry.element?.type))
    const children = slots.flat()
    if (!entry.element) return children
    if (entry.element.type === 'TableRow' && parent !== 'Table') return children
    if (entry.element.type === 'Table' && children.some((child) => elements.get(child)?.type !== 'TableRow')) {
      // A row cannot render outside the column context supplied by its table.
      return children.flatMap((child) => {
        const row = elements.get(child)
        if (row?.type !== 'TableRow') return [child]
        elements.delete(child)
        return row.children
      })
    }
    if (entry.element.type === 'Grid' && !complete) waiting.set(id, slots.filter((slot) => slot.length === 0).length)
    let own = entry.element.type === 'TableRow' ? slots.map(cell) : children
    if (entry.element.type === 'Popover' && !children.length) return []
    if (inAction || entry.element.type === 'Button') {
      // A partial label can identify a different target. Use the complete outer label until all facts are present.
      if (children.length !== entry.children.length || (!inAction && !children.some(hasButtonContent))) {
        children.forEach(removeSubtree)
        if (inAction) return []
        own = []
      }
    }
    if (entry.element.type === 'Tabs' || entry.element.type === 'Menu') {
      own = []
      for (const child of children) {
        const target = elements.get(child)
        if (
          entry.element.type === 'Tabs'
            ? target?.type === 'Tab'
            : target?.type === 'Button' && target.props.label.trim()
        )
          own.push(child)
        else removeSubtree(child)
      }
      if (entry.element.type === 'Menu' && !own.length) return []
    }
    elements.set(id, { ...entry.element, children: own })
    return [id]
  }
  const topLevel = [...read.keys()].filter((id) => !listed.has(id)).flatMap((id) => place(id, 1))
  if (exceeded) {
    // Oversized history remains readable without expanding the graph or enabling effects.
    let text = ''
    const limit = 64 * 1024
    fallback: for (const { element } of read.values()) {
      if (!element) continue
      for (const line of displayLines(element)) {
        if (!line) continue
        if (text) text += '\n'
        const end = Math.min(line.length, limit - text.length)
        const high = line.charCodeAt(end - 1)
        const low = line.charCodeAt(end)
        const boundary = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? end - 1 : end
        text += line.slice(0, boundary)
        if (boundary < line.length || text.length >= limit) break fallback
      }
    }
    return text ? readGenUi({ elements: [{ id: '$text', type: 'Text', props: { text } }] }) : undefined
  }
  if (topLevel.length === 0) return undefined
  // Stacks draw nothing themselves, so a UI of Stacks alone would collapse the reader's placeholder.
  if (!complete && [...elements.values()].every((element) => element.type === 'Stack')) return undefined

  const nodes = new Map<string, GenUiNode>()
  for (const element of elements.values()) {
    nodes.set(element.id, decide(element, !complete && element.id === last, waiting.get(element.id)))
  }
  const fields = new Map<string, GenUiFieldNode>()
  for (const node of nodes.values()) {
    if (isField(node) && !fields.has(node.props.name)) fields.set(node.props.name, node)
  }
  const wrapper =
    wrapForm && fields.size > 0 && hasLooseForm(topLevel, nodes) ? 'Card' : topLevel.length > 1 ? 'Stack' : undefined
  let root = topLevel[0]
  if (wrapper) {
    root = '$root'
    while (read.has(root)) root = `$${root}`
    const synthetic = readElement({ id: root, type: wrapper, props: {}, children: topLevel })?.element
    if (synthetic) nodes.set(root, decide(synthetic, false))
  }
  return { root, nodes: Object.fromEntries(nodes), fields }
}
