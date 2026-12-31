import { describe, expect, it } from 'vitest'

import { isGenUiToolName, readGenUi, resolveGenUiForm } from '../src'

function form(buttons: Array<[id: string, message: string | undefined]>, values: Record<string, unknown> = {}) {
  const document = readGenUi({
    elements: [
      {
        id: 'card',
        type: 'Card',
        props: {},
        children: ['city', 'pace', 'picks', 'note', ...buttons.map(([id]) => id)]
      },
      { id: 'city', type: 'Input', props: { name: 'city', required: true } },
      { id: 'pace', type: 'RadioGroup', props: { name: 'pace', options: ['Slow', 'Fast'], defaultValue: 'Slow' } },
      { id: 'picks', type: 'CheckboxGroup', props: { name: 'picks', options: ['Food', 'Art', 'Hiking'] } },
      { id: 'note', type: 'Input', props: { name: 'note' } },
      ...buttons.map(([id, message]) => ({ id, type: 'Button', props: { label: id, message } }))
    ]
  })
  if (!document) throw new Error('Nothing renders')
  return resolveGenUiForm(document, new Map(Object.entries(values)))
}

describe('Button messages', () => {
  it('fills placeholders, joins checkbox picks and falls back to defaults', () => {
    const { buttons } = form([['go', 'Plan {city}: {pace}, {picks}. {note}']], {
      city: ' Kyoto ',
      picks: ['Food', 'Hiking']
    })
    expect(buttons.get('go')).toEqual({ message: 'Plan Kyoto: Slow, Food, Hiking. ', missingField: false })
  })

  it('cannot send when a placeholder names a missing field, and says so', () => {
    expect(form([['go', '{city} on {date}']], { city: 'Kyoto' }).buttons.get('go')).toEqual({ missingField: true })
  })

  it('preserves braces in a field value', () => {
    expect(form([['go', 'Visit {city}']], { city: '{Kyoto}' }).buttons.get('go')?.message).toBe('Visit {Kyoto}')
  })

  it('cannot send while a required field it references is empty, or without a message', () => {
    const { buttons } = form(
      [
        ['go', 'Go to {city}'],
        ['future', undefined]
      ],
      { city: '  ' }
    )
    expect(buttons.get('go')).toEqual({ missingField: false })
    expect(buttons.get('future')).toEqual({ missingField: false })
  })

  // Catches a Skip button that stays disabled until the user fills in the question it skips.
  it('sends a message that references no required field while a required field is empty', () => {
    const { buttons } = form([
      ['skip', 'Skip this, pick for me.'],
      ['slow', 'Go {pace}']
    ])
    expect(buttons.get('skip')?.message).toBe('Skip this, pick for me.')
    expect(buttons.get('slow')?.message).toBe('Go Slow')
  })

  // Catches an optional comment box whose submit Button sends a blank user turn while the box is empty.
  it('cannot send a message that fills in blank', () => {
    expect(form([['send', '{note}']]).buttons.get('send')).toEqual({ missingField: false })
    expect(form([['send', ' {note} ']], { note: '' }).buttons.get('send')).toEqual({ missingField: false })
    expect(form([['send', '{note}']], { note: 'Quieter, please' }).buttons.get('send')?.message).toBe('Quieter, please')
  })

  it('lets a cleared field stay empty instead of restoring its default', () => {
    const { values, buttons } = form([['go', '{city} {pace}']], { city: 'Kyoto', pace: '' })
    expect(values.get('pace')).toBe('')
    expect(buttons.get('go')?.message).toBe('Kyoto ')
  })

  it('shows defaults for untouched fields', () => {
    expect(Object.fromEntries(form([]).values)).toEqual({
      city: undefined,
      pace: 'Slow',
      picks: undefined,
      note: undefined
    })
  })
})

describe('tool names', () => {
  it.each([
    ['render_ui', undefined, true],
    ['mcp__gen-ui__render_ui', undefined, true],
    ['mcp__gen_ui__render_ui', undefined, true],
    ['mcp__cherry-tools__render_ui', undefined, true],
    ['mcp__cherry_tools__render_ui', undefined, true],
    ['mcp__other__render_ui', undefined, false],
    ['render_ui', 'gen-ui', true],
    ['render_ui', 'gen_ui', true],
    ['render_ui', 'cherry-tools', true],
    ['render_ui', 'someone-else', false],
    ['render_uix', undefined, false]
  ] as const)('%s on %s is %s', (name, server, expected) => {
    expect(isGenUiToolName(name, server)).toBe(expected)
  })
})
