import type { GenUiDocument, GenUiFieldNode } from '@cherrystudio/gen-ui-protocol'

import { surfaceValues } from './pluginSurfaces'

/** A local table filter cannot be submitted, even if a button lists it by name. */
export function commandFields(document: GenUiDocument, fields: readonly string[]) {
  const filters = new Set<string>()
  for (const node of Object.values(document.nodes))
    if (node.type === 'Table' && node.props.filter) filters.add(node.props.filter.field)
  return fields.map((name) => {
    const field = document.fields.get(name)
    if (!field || filters.has(name)) throw new Error('Unknown command field')
    return field
  })
}

export function acceptsFieldValue(field: GenUiFieldNode, value: unknown) {
  if (field.type === 'CheckboxGroup')
    return (
      Array.isArray(value) &&
      new Set(value).size === value.length &&
      value.every((item) => typeof item === 'string' && field.props.options.includes(item))
    )
  return typeof value === 'string' && (field.type === 'Input' || value === '' || field.props.options.includes(value))
}

export function validField(field: GenUiFieldNode, value: string | string[]) {
  return (
    acceptsFieldValue(field, value) &&
    (!field.props.required || !!(typeof value === 'string' ? value.trim() : value.length))
  )
}

export function validateSubmission(fields: GenUiFieldNode[], input: unknown) {
  const values = surfaceValues.parse(input)
  if (Object.keys(values).length !== fields.length) throw new Error('Unexpected command fields')
  for (const field of fields) {
    const value = values[field.props.name]
    if (!validField(field, value)) throw new Error('Invalid command value')
  }
  return values
}
