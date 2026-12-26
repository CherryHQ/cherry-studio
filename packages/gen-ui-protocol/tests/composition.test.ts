import { describe, expect, it } from 'vitest'

import tasks from '../fixtures/tasks.json'
import { collectGenUiIssues, genUiInputSchema, genUiTableOrder, genUiToMarkdown, readGenUi } from '../src'

describe('composed collections', () => {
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
