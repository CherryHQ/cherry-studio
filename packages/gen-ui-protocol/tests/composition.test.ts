import { describe, expect, it } from 'vitest'

import tasks from '../fixtures/tasks.json'
import { collectGenUiIssues, genUiInputSchema, genUiTableOrder, genUiToMarkdown, readGenUi } from '../src'

it('rejects nested controls on write and cannot relabel an interactive child as an outer action on replay', () => {
  const input = genUiInputSchema.parse({
    elements: [
      { id: 'outer', type: 'Button', props: { label: 'Outer', actionRef: 'run' }, children: ['inner'] },
      { id: 'inner', type: 'Button', props: { label: 'Inner', message: 'Send a reply' } }
    ]
  })
  expect(collectGenUiIssues(input)).toContainEqual({
    code: 'invalid_composition',
    id: 'outer',
    reason: 'buttonContent'
  })
  const document = readGenUi(input)!
  expect(document.nodes.outer.children).toEqual([])
  expect(document.nodes.inner).toBeUndefined()
})

describe('composed collections', () => {
  it('keeps the readable cells of a known row when an unknown row unwraps', () => {
    const input = {
      elements: tasks.elements.map((item) => (item.id === 'test' ? { ...item, type: 'FutureRow' } : item))
    }
    const doc = readGenUi(input)!
    expect(genUiToMarkdown(doc)).toMatch(/Build[\s\S]*Failed[\s\S]*Test[\s\S]*Passed/)
    expect(doc.nodes.build?.type !== 'TableRow' || doc.nodes.tasks?.children.includes('build')).toBe(true)
  })

  it('does not shift a rich cell under a different header when a column is unreadable', () => {
    const input = {
      elements: [
        { id: 't', type: 'Table', props: { columns: [null, { key: 'status', label: 'Status' }] }, children: ['r'] },
        { id: 'r', type: 'TableRow', props: {}, children: ['a', 'b'] },
        { id: 'a', type: 'Text', props: { text: 'Build' } },
        { id: 'b', type: 'Badge', props: { label: 'Failed' } }
      ]
    }
    const output = genUiToMarkdown(readGenUi(input)!)
    expect(output).toMatch(/Build[\s\S]*Failed/)
    expect(output).not.toContain('| Status |\n| --- |\n| Build |')
  })

  it('does not shift a status into the first column when a saved cell reference is malformed', () => {
    const elements = tasks.elements.map((item) =>
      item.id === 'build' ? { ...item, children: [null, 'buildState', 'buildTime', 'buildAction'] } : item
    )
    expect(genUiToMarkdown(readGenUi({ elements })!)).toContain('|  | Failed | 12 |')
  })

  it('rejects a filter that can hide its own control', () => {
    const input = genUiInputSchema.parse({
      elements: [
        {
          id: 't',
          type: 'Table',
          props: { columns: [{ key: 'state', label: 'State' }], filter: { key: 'state', field: 'f', all: 'All' } },
          children: ['r']
        },
        { id: 'r', type: 'TableRow', props: { data: { state: 'Failed' } }, children: ['wrap'] },
        { id: 'wrap', type: 'Stack', props: {}, children: ['f'] },
        {
          id: 'f',
          type: 'RadioGroup',
          props: { name: 'f', label: 'Status', options: ['All', 'Passed'], defaultValue: 'All' }
        }
      ]
    })
    expect(collectGenUiIssues(input)).toContainEqual({ code: 'invalid_composition', id: 't', reason: 'filter' })
  })

  it('escapes nested table content only once at the enclosing Markdown boundary', () => {
    const nested = Array.from({ length: 16 }, (_, i) => [
      { id: 't' + i, type: 'Table', props: { columns: [{ key: 'c', label: 'Column' }] }, children: ['r' + i] },
      { id: 'r' + i, type: 'TableRow', props: {}, children: ['t' + (i + 1)] }
    ]).flat()
    const input = { elements: [...nested, { id: 't16', type: 'Text', props: { text: 'a\\b|c' } }] }
    const markdown = genUiToMarkdown(readGenUi(input)!)
    expect(markdown.length).toBeLessThan(256)
    expect(markdown).toContain('a\\\\b\\|c')
  })

  it('indents all paragraphs of one ordered list item under its marker', () => {
    const elements = [
      { id: 'list', type: 'List', props: { ordered: true }, children: ['item'] },
      { id: 'item', type: 'Stack', props: {}, children: ['a', 'b'] },
      { id: 'a', type: 'Text', props: { text: 'A' } },
      { id: 'b', type: 'Text', props: { text: 'B' } }
    ]
    expect(genUiToMarkdown(readGenUi({ elements })!)).toBe('1. A\n\n   B')
  })

  it('preserves column order, missing cells and rich list items when replaying an older snapshot', () => {
    const input = {
      elements: tasks.elements.map((item) => (item.id === 'buildState' ? { ...item, type: 'FutureStatus' } : item))
    }
    const doc = readGenUi(input)!
    expect(genUiToMarkdown(doc)).toContain('| Build |  | 12 |  |\n| Test | Passed | 2 |  |')
    expect(genUiToMarkdown(doc)).toContain('- Timings exclude queue time.')
    expect(doc.nodes.build.children[2]).toBe('buildTime')
    expect(input.elements.find(({ id }) => id === 'buildState')?.type).toBe('FutureStatus')
  })

  it('accepts each rich cell exactly once and refuses malformed writes', () => {
    const valid = genUiInputSchema.safeParse(tasks)
    expect(valid.success).toBe(true)
    if (!valid.success) return
    expect(collectGenUiIssues(valid.data)).toEqual([])
    const [card, filter, table, row, ...rest] = valid.data.elements
    const rejected = (replacement: unknown) => {
      const result = genUiInputSchema.safeParse({ elements: [card, filter, table, replacement, ...rest] })
      return !result.success || collectGenUiIssues(result.data).length > 0
    }
    expect(rejected({ ...row, children: ['buildTitle'] })).toBe(true)
    for (const child of ['absent', 'buildTitle', 'build', 'card']) {
      expect(rejected({ ...row, children: ['buildTitle', child, 'buildTime', 'buildAction'] }), child).toBe(true)
    }
    expect(rejected({ ...row, type: 'Stack', props: {} })).toBe(true)
    expect(rejected({ ...row, props: { data: { time: '12', state: 'Failed', title: 'Build' } } })).toBe(true)
  })

  it('rejects mixed representations and ambiguous effects while reading old buttons as inert', () => {
    const mixed = { id: 'b', type: 'Button', props: { label: 'Go', actionRef: 'open', message: 'send' } }
    for (const element of [
      mixed,
      { id: 't', type: 'Table', props: { columns: [{ key: 'a', label: 'A' }], rows: [] }, children: ['a'] },
      { id: 'l', type: 'List', props: { items: ['one'] }, children: ['a'] }
    ]) {
      expect(genUiInputSchema.safeParse({ elements: [element] }).success).toBe(false)
    }
    expect(readGenUi({ elements: [mixed] })?.nodes.b.props).toEqual({ label: 'Go', variant: 'primary' })
  })
})

it('keeps a filtered numeric sort local and exports the full original snapshot', () => {
  const doc = readGenUi(tasks)!
  const table = doc.nodes.tasks
  if (table.type !== 'Table') throw new Error('Table missing')
  const sort = { key: 'time', direction: 'ascending' } as const
  expect(genUiTableOrder(table, doc.nodes, new Map(), sort)).toEqual([1, 0])
  expect(genUiTableOrder(table, doc.nodes, new Map([['status', 'Failed']]), sort)).toEqual([0])
  expect(genUiToMarkdown(doc)).toContain('| Build | Failed | 12 |  |\n| Test | Passed | 2 |  |')
})

it('degrades an excessively deep history to plain content without its actions', () => {
  const elements = Array.from({ length: 65 }, (_, index) => ({
    id: String(index),
    type: 'Stack',
    props: {},
    children: [String(index + 1)]
  }))
  const input = {
    elements: [
      ...elements,
      { id: '65', type: 'Text', props: { text: 'Old value' } },
      { id: 'go', type: 'Button', props: { label: 'Send', message: 'Proceed' } }
    ]
  }
  expect(collectGenUiIssues(genUiInputSchema.parse(input))).toContainEqual(expect.objectContaining({ reason: 'depth' }))
  const doc = readGenUi(input)!
  expect(genUiToMarkdown(doc)).toBe('Old value')
  expect(doc.nodes.go).toBeUndefined()
})

it('keeps surrogate pairs intact when truncating oversized fallback text', () => {
  const elements = Array.from({ length: 65 }, (_, index) => ({
    id: String(index),
    type: 'Stack',
    props: {},
    children: [String(index + 1)]
  }))
  const doc = readGenUi({
    elements: [...elements, { id: '65', type: 'Text', props: { text: `${'x'.repeat(65_535)}🚀` } }]
  })!
  const markdown = genUiToMarkdown(doc)
  expect(markdown).toHaveLength(65_535)
  expect(markdown.at(-1)).toBe('x')
})

it('preserves legacy list, table and metric readings past the depth limit without enabling effects', () => {
  const stacks = Array.from({ length: 48 }, (_, index) => ({
    id: String(index),
    type: 'Stack',
    props: {},
    children: [String(index + 1)]
  }))
  const doc = readGenUi({
    elements: [
      ...stacks,
      { id: '48', type: 'List', props: { items: ['Widget'] } },
      {
        id: 't',
        type: 'Table',
        props: { columns: [{ key: 'status', label: 'Result' }], rows: [{ status: 'Passed' }] }
      },
      { id: 'm', type: 'Metric', props: { label: 'Time', value: '12s' } },
      { id: 'go', type: 'Button', props: { label: 'Send', message: 'Proceed' } }
    ]
  })
  expect(doc).toBeDefined()
  expect(genUiToMarkdown(doc!)).toMatch(/Widget[\s\S]*Result[\s\S]*Passed[\s\S]*Time: 12s/)
  expect(doc!.nodes.go).toBeUndefined()
})
