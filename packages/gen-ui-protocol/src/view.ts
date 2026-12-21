import { genUiCatalog, type GenUiComponentName } from './catalog'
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
  /** While the input streams, how many listed children of each Grid have nothing to show yet, by Grid ID. */
  waiting?: ReadonlyMap<string, number>
}

/** Components too short to grow in place: half of one shows a wrong number or an unstyled label. */
const DRAWN_WHOLE: ReadonlySet<string> = new Set<GenUiComponentName>([
  'Icon',
  'Metric',
  'Badge',
  'Progress',
  'Button',
  'Slider'
])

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
  if (DRAWN_WHOLE.has(type)) return { id: element.id, children: [] }
  if (type === 'Image' || type === 'Chart') {
    if (!hasKnownSize(type, props)) return { id: element.id, children: [] }
    return readElement({ id: element.id, type, props: { ...props, ...PLACEHOLDERS[type].unwrittenProps } })
  }
  return element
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
 *
 * With `streaming`, short components wait until they are complete, an Image or Chart is listed as soon as
 * its size is known so a placeholder can hold its space, and each Grid counts the children still to come.
 */
export function buildGenUiView(input: unknown, { streaming = false } = {}): GenUiView | undefined {
  const read = new Map<string, ReadElement>()
  const hidden = new Set<string>()
  const waiting = streaming ? new Map<string, number>() : undefined
  let last: string | undefined
  const stored = storedElements(input)
  for (const [index, raw] of stored.entries()) {
    const element = streaming && index === stored.length - 1 ? readUnfinished(raw) : readElement(raw)
    last = element?.id
    if (element && !read.has(element.id)) read.set(element.id, element)
    // PROTOTYPE: marked by applyGenUiState for a `when` that is false.
    if (element && (raw as { hidden?: unknown }).hidden === true) hidden.add(element.id)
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
    if (!entry || placed.has(id) || hidden.has(id)) return []
    placed.add(id)
    const slots = entry.children.map(place)
    const children = slots.flat()
    if (!entry.element) return children
    if (entry.element.type === 'Grid') waiting?.set(id, slots.filter((slot) => slot.length === 0).length)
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
  // Stacks draw nothing themselves, so a UI of Stacks alone would collapse the caller's placeholder.
  if (streaming && [...elements.values()].every((element) => element.type === 'Stack')) return undefined

  const fields = new Map<string, GenUiField>()
  for (const element of elements.values()) {
    if (isGenUiField(element) && !fields.has(element.props.name)) fields.set(element.props.name, element)
  }
  // A form the model left loose still reads as one unit; any Card means it grouped things itself.
  // Judged over hidden elements too, so switching views never adds or drops the wrapper.
  const all = [...read.values()].flatMap((entry) => (entry.element ? [entry.element] : []))
  const hasCard = all.some((element) => element.type === 'Card')
  const hasField = all.some(isGenUiField)
  const wrapper = hasField && !hasCard ? 'Card' : topLevel.length > 1 ? 'Stack' : undefined
  if (!wrapper) return { root: topLevel[0], elements: Object.fromEntries(elements), fields, last, waiting }

  let root = '$root'
  while (read.has(root)) root = `$${root}`
  const synthetic = readElement({ id: root, type: wrapper, props: {}, children: topLevel })?.element
  if (synthetic) elements.set(root, synthetic)
  return { root, elements: Object.fromEntries(elements), fields, last, waiting }
}
