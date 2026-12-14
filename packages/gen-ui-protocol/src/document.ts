import { parse as parsePartialJson } from 'partial-json'

import { GEN_UI_FIELD_TYPES, type GenUiComponentName, type GenUiFieldType, type GenUiProps } from './catalog'
import { GEN_UI_LUCIDE_ICONS, type GenUiLucideIcon } from './icons'
import { genUiImageSource, type GenUiImageSource } from './image'
import { type GenUiElement, readElement, type ReadElement } from './read'
import { genUiMetricTone, type GenUiMetricTone } from './trend'

/** The language of the fenced code block a reply draws a UI in. */
export const GEN_UI_FENCE_LANGUAGE = 'gen-ui'

export type GenUiCell = string | number | null

/** What a reader would otherwise decide for itself, decided once for every platform. */
interface Decided {
  /** The label of each Tab child, in order. */
  Tabs: { labels: string[] }
  /** `source` is absent for an address no reader may load; `pending` holds the space while it may be half written. */
  Image: GenUiProps<'Image'> & { source?: GenUiImageSource; pending: boolean }
  /** One row of cells per data row, in column order. */
  Table: Omit<GenUiProps<'Table'>, 'rows'> & { cells: GenUiCell[][] }
  /** The color of the change. */
  Metric: GenUiProps<'Metric'> & { tone: GenUiMetricTone }
  /** The kebab-case Lucide icon Desktop and Mobile draw. */
  Icon: GenUiProps<'Icon'> & { lucide: GenUiLucideIcon }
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
  if (Array.isArray(value)) return value
  return isRecord(value) && Array.isArray(value.elements) ? value.elements : []
}

function isField(node: GenUiNode): node is GenUiFieldNode {
  return (GEN_UI_FIELD_TYPES as readonly string[]).includes(node.type)
}

function decide(element: GenUiElement, elements: ReadonlyMap<string, GenUiElement>, pending: boolean): GenUiNode {
  switch (element.type) {
    case 'Tabs': {
      const labels = element.children.map((id) => {
        const tab = elements.get(id)
        return tab?.type === 'Tab' ? tab.props.label : ''
      })
      return { ...element, props: { labels } }
    }
    case 'Image':
      return { ...element, props: { ...element.props, source: genUiImageSource(element.props.src), pending } }
    case 'Table': {
      const { rows, ...rest } = element.props
      const cells = rows.map((row) =>
        rest.columns.map((column) => (Object.hasOwn(row, column.key) ? (row[column.key] ?? null) : null))
      )
      return { ...element, props: { ...rest, cells } }
    }
    case 'Metric':
      return { ...element, props: { ...element.props, tone: genUiMetricTone(element.props) } }
    case 'Icon':
      return { ...element, props: { ...element.props, lucide: GEN_UI_LUCIDE_ICONS[element.props.name] } }
    default:
      return element
  }
}

/**
 * Reads a UI leniently into the document every reader renders. `source` is a fence body or tool arguments as
 * text, or a stored input object; `{ elements }` and a bare element array are both accepted. Text that is not
 * `complete` is read as far as it has arrived. An element this reader cannot render gives way to its children,
 * and one that has nothing to render is skipped, so one unreadable element never blanks the rest. Returns
 * undefined until some element can render, and for complete text that does not parse.
 */
export function readGenUi(
  source: unknown,
  { complete = true }: { complete?: boolean } = {}
): GenUiDocument | undefined {
  const read = new Map<string, ReadElement>()
  let last: string | undefined
  for (const raw of storedElements(source, complete)) {
    const element = readElement(raw)
    last = element?.id
    if (element && !read.has(element.id)) read.set(element.id, element)
  }
  const listed = new Set([...read.values()].flatMap((element) => element.children))
  const elements = new Map<string, GenUiElement>()
  const placed = new Set<string>()
  const removeSubtree = (id: string): void => {
    const removed = elements.get(id)
    if (!removed) return
    elements.delete(id)
    for (const child of removed.children) removeSubtree(child)
  }
  // The IDs that take a reference's place. Each element renders once, which also breaks cycles.
  const place = (id: string): string[] => {
    const entry = read.get(id)
    if (!entry || placed.has(id)) return []
    placed.add(id)
    const children = entry.children.flatMap(place)
    if (!entry.element) return children
    let own = children
    if (entry.element.type === 'Tabs') {
      own = []
      for (const child of children) {
        if (elements.get(child)?.type === 'Tab') own.push(child)
        else removeSubtree(child)
      }
    }
    elements.set(id, { ...entry.element, children: own })
    return [id]
  }
  const topLevel = [...read.keys()].filter((id) => !listed.has(id)).flatMap(place)
  if (topLevel.length === 0) return undefined

  const nodes = new Map<string, GenUiNode>()
  for (const element of elements.values()) {
    nodes.set(element.id, decide(element, elements, !complete && element.id === last))
  }
  const fields = new Map<string, GenUiFieldNode>()
  for (const node of nodes.values()) {
    if (isField(node) && !fields.has(node.props.name)) fields.set(node.props.name, node)
  }
  // A form the model left loose still reads as one unit; any Card means it grouped things itself.
  const hasCard = [...nodes.values()].some((node) => node.type === 'Card')
  const wrapper = fields.size > 0 && !hasCard ? 'Card' : topLevel.length > 1 ? 'Stack' : undefined
  let root = topLevel[0]
  if (wrapper) {
    root = '$root'
    while (read.has(root)) root = `$${root}`
    const synthetic = readElement({ id: root, type: wrapper, props: {}, children: topLevel })?.element
    if (synthetic) nodes.set(root, decide(synthetic, elements, false))
  }
  return { root, nodes: Object.fromEntries(nodes), fields }
}
