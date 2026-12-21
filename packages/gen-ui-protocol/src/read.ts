import * as z from 'zod'

import { genUiCatalog, type GenUiComponentName, type GenUiProps } from './catalog'
import { format } from './expression'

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
  // PROTOTYPE: a whole "{expression}" yields its value; a text prop shows it as text.
  if (schema instanceof z.ZodString && typeof value === 'number') return checked(schema, format(value))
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

// Props a component can render without are optional on read.
const readSchemas = Object.fromEntries(
  Object.entries(genUiCatalog).map(([type, definition]) => {
    const degradable: readonly string[] = 'degradesWithout' in definition ? definition.degradesWithout : []
    const loosened = degradable.map((key) => [
      key,
      (definition.props.shape as Record<string, z.ZodType>)[key].optional()
    ])
    return [type, loosened.length > 0 ? definition.props.extend(Object.fromEntries(loosened)) : definition.props]
  })
) as Record<GenUiComponentName, z.ZodObject>

function isComponentName(type: string): type is GenUiComponentName {
  return Object.hasOwn(genUiCatalog, type)
}

/** Reads one stored element. Returns undefined for input that has no ID or type yet, as while it streams. */
export function readElement(raw: unknown): ReadElement | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.type !== 'string') return undefined
  const children = Array.isArray(raw.children)
    ? raw.children.filter((child): child is string => typeof child === 'string')
    : []
  if (!isComponentName(raw.type)) return { id: raw.id, children }
  const props = readValue(readSchemas[raw.type], raw.props ?? {})
  if (!props.ok) return { id: raw.id, children }
  const ownChildren = genUiCatalog[raw.type].container ? children : []
  const element = { id: raw.id, type: raw.type, props: props.value, children: ownChildren } as GenUiElement
  return { id: raw.id, children: ownChildren, element }
}
