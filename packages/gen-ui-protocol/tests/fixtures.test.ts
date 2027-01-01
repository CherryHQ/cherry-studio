import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { collectGenUiIssues, genUiCatalog, type GenUiInput, genUiInputSchema, genUiToMarkdown, readGenUi } from '../src'
import { GEN_UI_FIELD_TYPES } from '../src/catalog'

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
      expect(document?.nodes[element.id]?.props, element.id).toMatchObject(element.props)
    }
  })

  it.each(fixtures)('%s is a valid tool input', (_, input) => {
    expect(genUiInputSchema.parse(input)).toEqual(input)
    expect(collectGenUiIssues(input)).toEqual([])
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
    case 'Badge':
      return [element.props.label]
    case 'Metric':
      return [element.props.label, element.props.value, element.props.delta ?? ''].filter(Boolean)
    case 'Progress':
      return [`${element.props.value}%`, element.props.label ?? ''].filter(Boolean)
    case 'Alert':
      return [element.props.text, element.props.title ?? ''].filter(Boolean)
    case 'Table':
      return [
        ...element.props.columns.map((column) => column.label),
        ...(element.props.rows ?? []).flatMap((row) => Object.values(row).map((value) => String(value ?? '')))
      ].filter(Boolean)
    case 'List':
      return element.props.items ?? []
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
      if (element.type === 'Button') expect(markdown).not.toContain(element.props.message ?? element.props.actionRef)
      const isField = (GEN_UI_FIELD_TYPES as readonly string[]).includes(element.type)
      if (isField && 'label' in element.props && element.props.label) {
        expect(markdown, element.id).not.toContain(element.props.label)
      }
    }
  })
  const markdownOf = (elements: unknown[]) => genUiToMarkdown(readGenUi({ elements })!)

  // Catches a cell value splitting into two cells and pushing the rest of its row out of the table.
  it('keeps each Table value in its own cell', () => {
    const markdown = markdownOf([
      {
        id: 'table',
        type: 'Table',
        props: {
          columns: [
            { key: 'a', label: 'A' },
            { key: 'b', label: 'B' }
          ],
          rows: [
            { a: 'one\\|two', b: 17 },
            { a: 'line\rbreak', b: 'x' }
          ]
        }
      }
    ])
    expect(markdown).toBe('| A | B |\n| --- | --- |\n| one\\\\\\|two | 17 |\n| line break | x |')
  })

  // Catches a column keyed "__proto__" filling its cell with the row's prototype.
  it('leaves a "__proto__" column empty instead of reading the prototype', () => {
    const text =
      '{"elements":[{"id":"table","type":"Table","props":{"columns":[{"key":"name","label":"Name"},' +
      '{"key":"__proto__","label":"__proto__"}],"rows":[{"name":"Own","__proto__":"null"}]}}]}'
    expect(genUiToMarkdown(readGenUi(text)!)).toBe('| Name | __proto__ |\n| --- | --- |\n| Own |  |')
  })

  // Catches an image cut short at a parenthesis in its address or a bracket in its alt text.
  it('writes an Image whose address and alt text contain Markdown delimiters', () => {
    const markdown = markdownOf([
      { id: 'img', type: 'Image', props: { src: 'https://example.org/a)b (1).png', alt: 'Revenue ] by [month]' } }
    ])
    expect(markdown).toBe('![Revenue \\] by \\[month\\]](https://example.org/a%29b%20%281%29.png)')
  })

  it('escapes alternative text when an Image is not embedded', () => {
    const markdown = markdownOf([
      { id: 'img', type: 'Image', props: { src: 'diagram.png', alt: '[Revenue](https://example.org)' } }
    ])
    expect(markdown).toBe('\\[Revenue\\](https://example.org)')
  })
})
