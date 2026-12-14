import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import {
  checkGenUi,
  genUiCatalog,
  genUiCatalogIndex,
  type GenUiInput,
  genUiInputSchema,
  genUiToMarkdown,
  readGenUi
} from '../src'

// Tool inputs as a shipped version stores them. Never edit one to fit a schema change: a fixture that
// stops rendering means the same UI in users' conversations stops rendering too.
const directory = join(import.meta.dirname, '../fixtures')
const fixtures = readdirSync(directory)
  .filter((file) => file.endsWith('.json'))
  .map((file) => [file, JSON.parse(readFileSync(join(directory, file), 'utf8')) as GenUiInput] as const)

function reachable(input: GenUiInput): Set<string> {
  const document = readGenUi(input)
  const reached = new Set<string>()
  const visit = (id: string) => {
    if (reached.has(id)) return
    reached.add(id)
    document?.nodes[id]?.children.forEach(visit)
  }
  if (document) visit(document.root)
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
    const document = readGenUi(input)
    const reached = reachable(input)
    for (const element of input.elements) {
      expect(reached.has(element.id), element.id).toBe(true)
      const props: Record<string, unknown> = { ...element.props }
      // These props reach readers already decided: Tab labels, ordered cells.
      if (element.type === 'Tabs' || element.type === 'Table') continue
      expect(document?.nodes[element.id]?.props, element.id).toMatchObject(props)
    }
  })

  it.each(fixtures)('%s is a valid tool input', (_, input) => {
    expect(genUiInputSchema.parse(input)).toEqual(input)
    expect(checkGenUi(input, { localImages: true })).toEqual([])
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

// Strings a reader shows as content, which the Markdown form must keep.
function shownValues(element: GenUiInput['elements'][number]): string[] {
  switch (element.type) {
    case 'Text':
      return [element.props.text]
    case 'Metric':
      return [element.props.label, element.props.value, element.props.delta ?? ''].filter(Boolean)
    case 'Progress':
      return [`${element.props.value}%`, element.props.label ?? ''].filter(Boolean)
    case 'Alert':
      return [element.props.text, element.props.title ?? ''].filter(Boolean)
    case 'Table':
      return [
        ...element.props.columns.map((column) => column.label),
        ...element.props.rows.flatMap((row) => Object.values(row).map((value) => String(value ?? '')))
      ].filter(Boolean)
    case 'List':
      return element.props.items
    case 'Chart':
      return [
        ...element.props.categories,
        ...element.props.series.flatMap(({ name, values }) => [name, ...values.map(String)])
      ]
    default:
      return []
  }
}

describe('Markdown form', () => {
  // Catches a copy or export that silently drops what the UI showed.
  it.each(fixtures)('%s keeps every value it shows', (_, input) => {
    const markdown = genUiToMarkdown(readGenUi(input)!)
    for (const element of input.elements) {
      for (const value of shownValues(element)) expect(markdown, `${element.id}: ${value}`).toContain(value)
    }
  })

  it.each(fixtures)('%s leaves out fields and Buttons', (_, input) => {
    const markdown = genUiToMarkdown(readGenUi(input)!)
    for (const element of input.elements) {
      if (element.type === 'Button') expect(markdown).not.toContain(element.props.message)
      if ('options' in element.props && element.props.label) expect(markdown).not.toContain(element.props.label)
    }
  })
})

describe('catalog index', () => {
  // Catches a component or prop the prompt never tells the model about.
  it('lists every component with every prop', () => {
    const lines = genUiCatalogIndex().split('\n')
    for (const [type, { props }] of Object.entries(genUiCatalog)) {
      const line = lines.find((entry) => entry.startsWith(`- ${type} `))
      expect(line, type).toBeDefined()
      for (const key of Object.keys(props.shape)) expect(line, `${type}.${key}`).toMatch(new RegExp(`[{ ]${key}\\??:`))
    }
  })
})
