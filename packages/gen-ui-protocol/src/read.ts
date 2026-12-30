import * as z from 'zod'

import { genUiCatalog, type GenUiComponentName, type GenUiProps } from './catalog'

/** An element as readers render it: defaults filled in and children always listed. */
export type GenUiElement = {
  [T in GenUiComponentName]: { id: string; type: T; props: GenUiProps<T>; children: string[] }
}[GenUiComponentName]

/** A stored element after lenient reading; `element` is absent when this reader cannot render it. */
export interface ReadElement {
  id: string
  children: string[]
  element?: GenUiElement
}

type Read = { ok: true; value: unknown } | { ok: false }

const FAILED: Read = { ok: false }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checked(schema: z.ZodType, value: unknown): Read {
  const parsed = schema.safeParse(value)
  return parsed.success ? { ok: true, value: parsed.data } : FAILED
}

/**
 * Reads a value against the catalog leniently: unknown keys are dropped, an invalid optional value
 * falls back to its default, and invalid array items or record entries are skipped.
 */
function readValue(schema: z.ZodType, value: unknown): Read {
  if (schema instanceof z.ZodDefault) {
    const read = value === undefined ? FAILED : readValue(schema.unwrap() as z.ZodType, value)
    return read.ok ? read : { ok: true, value: schema.def.defaultValue }
  }
  if (schema instanceof z.ZodOptional) {
    const read = value === undefined ? FAILED : readValue(schema.unwrap() as z.ZodType, value)
    return read.ok ? read : { ok: true, value: undefined }
  }
  if (schema instanceof z.ZodObject) {
    if (!isRecord(value)) return FAILED
    const entries: Array<[string, unknown]> = []
    for (const [key, field] of Object.entries(schema.shape)) {
      const read = readValue(field as z.ZodType, value[key])
      if (!read.ok) return FAILED
      if (read.value !== undefined) entries.push([key, read.value])
    }
    return { ok: true, value: Object.fromEntries(entries) }
  }
  if (schema instanceof z.ZodArray) {
    if (!Array.isArray(value)) return FAILED
    const items = value.flatMap((item) => {
      const read = readValue(schema.element as z.ZodType, item)
      return read.ok ? [read.value] : []
    })
    return checked(schema, items)
  }
  if (schema instanceof z.ZodRecord) {
    if (!isRecord(value)) return FAILED
    const entries = Object.entries(value).filter(([, item]) => readValue(schema.valueType as z.ZodType, item).ok)
    return { ok: true, value: Object.fromEntries(entries) }
  }
  return checked(schema, value)
}

function isComponentName(type: string): type is GenUiComponentName {
  return Object.hasOwn(genUiCatalog, type)
}

/** Reads one stored element. Returns undefined for input that has no ID or type yet, as while it streams. */
export function readElement(raw: unknown): ReadElement | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.type !== 'string') return undefined
  // An empty id never resolves, so a malformed cell keeps its slot without matching a real element.
  const children = Array.isArray(raw.children)
    ? raw.children.flatMap((child) => (typeof child === 'string' ? [child] : raw.type === 'TableRow' ? [''] : []))
    : []
  if (!isComponentName(raw.type)) return { id: raw.id, children }
  const props = readValue(genUiCatalog[raw.type].props, raw.props ?? {})
  if (!props.ok) return { id: raw.id, children }
  const ownChildren = genUiCatalog[raw.type].container ? children : []
  const element = { id: raw.id, type: raw.type, props: props.value, children: ownChildren } as GenUiElement
  // Rich cells are positional. Dropping a malformed column would label its value with the next header.
  if (
    element.type === 'Table' &&
    !element.props.rows &&
    isRecord(raw.props) &&
    Array.isArray(raw.props.columns) &&
    raw.props.columns.length !== element.props.columns.length
  )
    return { id: raw.id, children }
  // A malformed host action must never fall back to sending a message.
  if (
    element.type === 'Button' &&
    isRecord(raw.props) &&
    Object.hasOwn(raw.props, 'actionRef') &&
    Object.hasOwn(raw.props, 'message')
  ) {
    delete element.props.message
    delete element.props.actionRef
  }
  return { id: raw.id, children: ownChildren, element }
}
