import { GEN_UI_FIELD_TYPES, type GenUiFieldType } from './catalog'
import type { GenUiElement } from './read'

export type GenUiField = Extract<GenUiElement, { type: GenUiFieldType }>

export function isGenUiField(element: GenUiElement): element is GenUiField {
  return (GEN_UI_FIELD_TYPES as readonly string[]).includes(element.type)
}

const PLACEHOLDER = /\{([^{}]+)\}/g

/** Field names a Button message references as `{name}`. */
export function genUiPlaceholders(message: string): string[] {
  return [...message.matchAll(PLACEHOLDER)].map(([, name]) => name)
}

/** The text a field value contributes to a message; undefined when empty. CheckboxGroup joins its picks. */
export function formatGenUiFieldValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : undefined
  if (typeof value === 'number') return String(value)
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Builds the message a Button sends. Returns undefined for an absent message, an empty required field,
 * or a reference to a missing field. `valueOf` returns a field's current value, undefined if untouched.
 */
export function composeGenUiMessage(
  message: string | undefined,
  fields: ReadonlyMap<string, GenUiField>,
  valueOf: (name: string) => unknown
): string | undefined {
  if (!message) return undefined
  const text = (field: GenUiField) => formatGenUiFieldValue(valueOf(field.props.name) ?? field.props.defaultValue)
  for (const field of fields.values()) {
    if (field.props.required && text(field) === undefined) return undefined
  }
  let hasMissingField = false
  // Empty optional fields fill in as nothing. A missing field blocks the entire message.
  const filled = message.replace(PLACEHOLDER, (_placeholder, name: string) => {
    const field = fields.get(name)
    if (!field) {
      hasMissingField = true
      return ''
    }
    return text(field) ?? ''
  })
  return hasMissingField ? undefined : filled
}
