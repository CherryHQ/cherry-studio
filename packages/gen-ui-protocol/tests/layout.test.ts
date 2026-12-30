import { expect, it } from 'vitest'

import layout from '../fixtures/layout.json'
import {
  collectGenUiIssues,
  genUiInputSchema,
  genUiToMarkdown,
  genUiToPlainText,
  readGenUi,
  resolveGenUiForm
} from '../src'

const outer = { id: 'action', type: 'Button', props: { label: 'Open report', message: 'Open it' }, children: ['row'] }
const row = { id: 'row', type: 'Stack', props: {}, children: ['inner'] }
const inner = { id: 'inner', type: 'Button', props: { label: 'Delete', message: 'Delete it' } }

it('keeps the complete text and source order of review and task rows with chat-only effects', () => {
  const input = genUiInputSchema.parse(layout)
  expect(collectGenUiIssues(input, { actionRefs: false })).toEqual([])
  const doc = readGenUi(layout)!
  expect(resolveGenUiForm(doc, new Map()).buttons.get('review')?.message).toBe('Open the review for #42')
  for (const text of [genUiToPlainText(doc), genUiToMarkdown(doc)]) {
    expect(text.split(/\n+/)).toEqual([
      'Restore the widget label',
      '#42',
      'Checks failed',
      'File report',
      'Friday',
      'All times are local.'
    ])
  }
})

it.each([
  ['Button', inner.props],
  ['Input', { name: 'secret' }],
  ['Scroll', {}],
  ['Stack', { height: 'sm' }],
  ['Grid', { height: 'md', columns: 1 }]
])('rejects %s below an action and restores its outer label on replay', (type, props) => {
  const input = genUiInputSchema.parse({ elements: [outer, row, { id: 'inner', type, props }] })
  expect(collectGenUiIssues(input)).toContainEqual({
    code: 'invalid_composition',
    id: 'action',
    reason: 'buttonContent'
  })
  const doc = readGenUi(input)!
  expect(doc.nodes.action.children).toEqual([])
  expect(doc.nodes.inner).toBeUndefined()
  expect(doc.fields.size).toBe(0)
})

it('never promotes a nested action through a broken, missing or unfinished parent', () => {
  const before = { id: 'before', type: 'Text', props: { text: 'Before' } }
  for (const parent of [outer, { ...outer, props: {} }, { ...outer, id: '' }]) {
    for (const group of [
      row,
      { ...row, type: 'FutureGroup' },
      { ...row, type: 'Text', props: { text: 'Not a group' } }
    ]) {
      for (const complete of [false, true]) {
        const doc = readGenUi({ elements: [before, inner, group, parent] }, { complete })!
        expect(doc.nodes.inner).toBeUndefined()
        expect(doc.nodes.before).toBeDefined()
      }
    }
  }
})

it('requires a body for a popover and keeps it out of actions', () => {
  const popover = { id: 'inner', type: 'Popover', props: { label: 'More' } }
  expect(genUiInputSchema.safeParse({ elements: [popover] }).success).toBe(false)
  const text = { id: 'text', type: 'Text', props: { text: 'Details' } }
  const input = genUiInputSchema.parse({ elements: [outer, row, { ...popover, children: ['text'] }, text] })
  expect(collectGenUiIssues(input)).toContainEqual({
    code: 'invalid_composition',
    id: 'action',
    reason: 'buttonContent'
  })
  expect(readGenUi({ elements: [{ ...popover, children: ['missing'] }, text] })?.nodes.inner).toBeUndefined()
})

it('keeps a field inside a popover from turning the whole slot into a form card', () => {
  const field = { id: 'note', type: 'Input', props: { name: 'note' } }
  const popup = { id: 'edit', type: 'Popover', props: { label: 'Edit' }, children: ['note'] }
  const root = { id: 'summary', type: 'Stack', props: {}, children: ['inner', 'edit'] }
  const doc = readGenUi({ elements: [root, inner, popup, field] })!
  expect(doc.root).toBe('summary')
  expect(doc.fields.get('note')?.id).toBe('note')
  const mixed = readGenUi({
    elements: [root, inner, popup, field, { id: 'email', type: 'Input', props: { name: 'email' } }]
  })!
  expect(mixed.nodes[mixed.root].type).toBe('Card')
})

it('keeps the label visible when a button has only empty layout wrappers', () => {
  const doc = readGenUi({ elements: [outer, row, { id: 'inner', type: 'Stack', props: { grow: true } }] })!
  expect(doc.nodes.action.children).toEqual([])
  expect(Object.keys(doc.nodes)).toEqual(['action'])
})

it('requires a nonempty menu of direct, labeled buttons', () => {
  const menu = { id: 'menu', type: 'Menu', props: { label: 'More' }, children: ['row'] }
  expect(collectGenUiIssues(genUiInputSchema.parse({ elements: [menu, row, inner] }))).toContainEqual({
    code: 'invalid_composition',
    id: 'menu',
    reason: 'menu'
  })
  expect(
    collectGenUiIssues(
      genUiInputSchema.parse({
        elements: [
          { ...menu, children: ['inner'] },
          { ...inner, props: { ...inner.props, label: '  ' } }
        ]
      })
    )
  ).not.toEqual([])
  expect(genUiInputSchema.safeParse({ elements: [{ ...menu, children: [] }] }).success).toBe(false)
})

it.each([
  ['Text', { text: 'Hello', truncate: true, lineClamp: 2 }],
  ['Text', { text: 'Hello', lineClamp: 4 }],
  ['Stack', { className: 'absolute' }],
  ['Grid', { columns: 1, style: { color: 'red' } }],
  ['Scroll', { maxHeight: '100vh' }],
  ['Stack', { margin: -1 }],
  ['Button', { ...outer.props, height: 'sm' }],
  ['Popover', { label: ' ' }]
])('rejects unsafe or conflicting %s tokens', (type, props) => {
  expect(genUiInputSchema.safeParse({ elements: [{ id: 'x', type, props }] }).success).toBe(false)
})
