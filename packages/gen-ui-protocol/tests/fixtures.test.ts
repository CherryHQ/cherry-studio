import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { buildGenUiView, findGenUiIssues, genUiCatalog, type GenUiInput, genUiInputSchema } from '../src'

// Tool inputs as a shipped version stores them. Never edit one to fit a schema change: a fixture that
// stops rendering means the same UI in users' conversations stops rendering too.
const directory = join(import.meta.dirname, '../fixtures')
const fixtures = readdirSync(directory)
  .filter((file) => file.endsWith('.json'))
  .map((file) => [file, JSON.parse(readFileSync(join(directory, file), 'utf8')) as GenUiInput] as const)

function reachable(input: GenUiInput): Set<string> {
  const view = buildGenUiView(input)
  const reached = new Set<string>()
  const visit = (id: string) => {
    if (reached.has(id)) return
    reached.add(id)
    view?.elements[id]?.children.forEach(visit)
  }
  if (view) visit(view.root)
  return reached
}

// Enum values as `Type.prop=value`; nested objects in arrays add their key, as in `Table.columns.align=end`.
function tokenValues(type: string, schema: z.ZodType, path: string): string[] {
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional)
    return tokenValues(type, schema.unwrap() as z.ZodType, path)
  if (schema instanceof z.ZodEnum) return schema.options.map((option) => `${type}.${path}=${String(option)}`)
  if (schema instanceof z.ZodArray) return tokenValues(type, schema.element as z.ZodType, path)
  if (schema instanceof z.ZodObject) {
    return Object.entries(schema.shape).flatMap(([key, field]) =>
      tokenValues(type, field as z.ZodType, path ? `${path}.${key}` : key)
    )
  }
  return []
}

function usedValues(type: string, value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => usedValues(type, item, path))
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => usedValues(type, item, path ? `${path}.${key}` : key))
  }
  return [`${type}.${path}=${String(value)}`]
}

describe('stored fixtures', () => {
  it.each(fixtures)('%s renders every element as written', (_, input) => {
    const view = buildGenUiView(input)
    const reached = reachable(input)
    for (const element of input.elements) {
      expect(reached.has(element.id), element.id).toBe(true)
      expect(view?.elements[element.id]?.props, element.id).toMatchObject(element.props)
    }
  })

  it.each(fixtures)('%s is a valid tool input', (_, input) => {
    expect(genUiInputSchema.parse(input)).toEqual(input)
    expect(findGenUiIssues(input)).toEqual([])
  })

  // A component or token value with no fixture could be renamed or removed without any test noticing.
  it('cover every component and token value', () => {
    const used = new Set(
      fixtures.flatMap(([, input]) =>
        input.elements.flatMap((element) => [element.type, ...usedValues(element.type, element.props, '')])
      )
    )
    const shipped = Object.entries(genUiCatalog).flatMap(([type, { props }]) => [type, ...tokenValues(type, props, '')])
    expect(shipped.filter((entry) => !used.has(entry))).toEqual([])
  })
})
