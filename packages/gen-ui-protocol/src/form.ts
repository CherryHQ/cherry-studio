import type { GenUiDocument, GenUiFieldNode } from './document'

const PLACEHOLDER = /\{([^{}]+)\}/g

/** Field names a Button message references as `{name}`. */
export function genUiPlaceholders(message: string): string[] {
  return [...message.matchAll(PLACEHOLDER)].map(([, name]) => name)
}

/** The text a field value contributes to a message; undefined when empty. CheckboxGroup joins its picks. */
function formatValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : undefined
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export interface GenUiButtonState {
  /** The message a click sends; absent while the Button is disabled, including when the filled message is blank. */
  message?: string
  /** Whether the message references a field the form lacks, so no value can ever enable the Button. */
  missingField: boolean
}

export interface GenUiFormState {
  /** Each field's value as shown: the user's value, or its default while untouched. */
  values: ReadonlyMap<string, unknown>
  /** Each Button's state, by node ID. */
  buttons: ReadonlyMap<string, GenUiButtonState>
}

function buttonState(
  message: string | undefined,
  fields: ReadonlyMap<string, GenUiFieldNode>,
  values: ReadonlyMap<string, unknown>
): GenUiButtonState {
  if (!message) return { missingField: false }
  let missingField = false
  let incomplete = false
  // Empty optional fields fill in as nothing; only the required fields this message references must have a value.
  const filled = message.replace(PLACEHOLDER, (_placeholder, name: string) => {
    const field = fields.get(name)
    if (!field) {
      missingField = true
      return ''
    }
    const text = formatValue(values.get(name))
    if (text === undefined && field.props.required) incomplete = true
    return text ?? ''
  })
  // A message of only empty optional fields would send a blank user turn.
  return missingField || incomplete || !filled.trim() ? { missingField } : { message: filled, missingField: false }
}

/**
 * Resolves the form a document holds against the values the user has entered, by field name. A value that is
 * undefined counts as untouched, so the field's default applies; an emptied field stays empty.
 */
export function resolveGenUiForm(document: GenUiDocument, entered: ReadonlyMap<string, unknown>): GenUiFormState {
  const values = new Map<string, unknown>()
  for (const [name, field] of document.fields) values.set(name, entered.get(name) ?? field.props.defaultValue)
  const buttons = new Map<string, GenUiButtonState>()
  for (const node of Object.values(document.nodes)) {
    if (node.type === 'Button') buttons.set(node.id, buttonState(node.props.message, document.fields, values))
  }
  return { values, buttons }
}
