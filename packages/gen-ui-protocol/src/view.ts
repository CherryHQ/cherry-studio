import { type GenUiField, isGenUiField } from './form'
import { type GenUiElement, readElement, type ReadElement } from './read'
import { decodeGenUiElements } from './schema'

export interface GenUiView {
  /** The element to render first: the single top-level element, or a synthetic Stack or Card around several. */
  root: string
  /** Every element that renders, by ID. Unreadable elements are already replaced by their children. */
  elements: Readonly<Record<string, GenUiElement>>
  /** Form fields by name, for Buttons to fill messages and check required fields. */
  fields: ReadonlyMap<string, GenUiField>
  /** The element written last. While the input streams, its values may be cut short, such as half an Image URL. */
  last?: string
}

function storedElements(input: unknown): unknown[] {
  const elements = typeof input === 'object' && input !== null ? (input as { elements?: unknown }).elements : undefined
  if (typeof elements === 'string') return decodeGenUiElements(elements) ?? []
  return Array.isArray(elements) ? elements : []
}

/**
 * Builds the render tree from a stored or still-streaming `render_ui` input, reading it leniently. An element
 * this reader cannot render gives way to its children, and one that has nothing to render is skipped, so one
 * unreadable element never blanks the rest. Returns undefined until some element can render.
 */
export function buildGenUiView(input: unknown): GenUiView | undefined {
  const read = new Map<string, ReadElement>()
  let last: string | undefined
  for (const raw of storedElements(input)) {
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

  const fields = new Map<string, GenUiField>()
  for (const element of elements.values()) {
    if (isGenUiField(element) && !fields.has(element.props.name)) fields.set(element.props.name, element)
  }
  // A form the model left loose still reads as one unit; any Card means it grouped things itself.
  const hasCard = [...elements.values()].some((element) => element.type === 'Card')
  const wrapper = fields.size > 0 && !hasCard ? 'Card' : topLevel.length > 1 ? 'Stack' : undefined
  if (!wrapper) return { root: topLevel[0], elements: Object.fromEntries(elements), fields, last }

  let root = '$root'
  while (read.has(root)) root = `$${root}`
  const synthetic = readElement({ id: root, type: wrapper, props: {}, children: topLevel })?.element
  if (synthetic) elements.set(root, synthetic)
  return { root, elements: Object.fromEntries(elements), fields, last }
}
