import { describe, expect, it } from 'vitest'

import { buildGenUiView, composeGenUiMessage, genUiMetricTone, isGenUiToolName } from '../src'

const { fields } = buildGenUiView({
  elements: [
    { id: 'card', type: 'Card', props: {}, children: ['city', 'pace', 'picks', 'note'] },
    { id: 'city', type: 'Input', props: { name: 'city', required: true } },
    { id: 'pace', type: 'RadioGroup', props: { name: 'pace', options: ['Slow', 'Fast'], defaultValue: 'Slow' } },
    { id: 'picks', type: 'CheckboxGroup', props: { name: 'picks', options: ['Food', 'Art', 'Hiking'] } },
    { id: 'note', type: 'Input', props: { name: 'note' } }
  ]
})!

describe('Button messages', () => {
  it.each([undefined, '', '   ', '\n\t'])('cannot send an empty optional answer (%j)', (answer) => {
    const { fields } = buildGenUiView({
      elements: [{ id: 'answer', type: 'Input', props: { name: 'answer' } }]
    })!
    expect(composeGenUiMessage('{answer}', fields, () => answer)).toBeUndefined()
  })

  it('allows an optional answer once it contains text', () => {
    const { fields } = buildGenUiView({
      elements: [{ id: 'answer', type: 'Input', props: { name: 'answer' } }]
    })!
    expect(composeGenUiMessage('{answer}', fields, () => ' Kyoto ')).toBe('Kyoto')
  })

  it('cannot send a message containing only whitespace', () => {
    expect(composeGenUiMessage(' \n\t', new Map(), () => undefined)).toBeUndefined()
  })

  it('fills placeholders, joins checkbox picks and falls back to defaults', () => {
    const values: Record<string, unknown> = { city: ' Kyoto ', picks: ['Food', 'Hiking'] }
    expect(composeGenUiMessage('Plan {city}: {pace}, {picks}. {note}', fields, (name) => values[name])).toBe(
      'Plan Kyoto: Slow, Food, Hiking. '
    )
  })

  it('cannot send when a placeholder names a missing field', () => {
    expect(composeGenUiMessage('{city} on {date}', fields, () => 'Kyoto')).toBeUndefined()
  })

  it('preserves braces in a field value', () => {
    expect(composeGenUiMessage('Visit {city}', fields, () => '{Kyoto}')).toBe('Visit {Kyoto}')
  })

  it('cannot send while a required field is empty or the message is missing', () => {
    expect(composeGenUiMessage('Go', fields, (name) => (name === 'city' ? '  ' : undefined))).toBeUndefined()
    expect(composeGenUiMessage(undefined, fields, () => 'Kyoto')).toBeUndefined()
  })

  it('lets a cleared field stay empty instead of restoring its default', () => {
    const values: Record<string, unknown> = { city: 'Kyoto', pace: '' }
    expect(composeGenUiMessage('{city} {pace}', fields, (name) => values[name])).toBe('Kyoto ')
  })
})

describe('Metric trend colors', () => {
  it.each([
    ['up', 'success'],
    ['down', 'error'],
    ['flat', 'neutral'],
    [undefined, 'neutral']
  ] as const)('shows %s as %s', (trend, tone) => {
    expect(genUiMetricTone({ trend })).toBe(tone)
  })

  it('uses its own tone', () => {
    expect(genUiMetricTone({ trend: 'up', tone: 'error' })).toBe('error')
    expect(genUiMetricTone({ trend: 'down', tone: 'success' })).toBe('success')
    expect(genUiMetricTone({ trend: 'down', tone: 'neutral' })).toBe('neutral')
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
