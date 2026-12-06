import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import { renderUiComponents, type RenderUiInput } from '@shared/ai/renderUi'

import { buildToolResponseFromPart } from '../../toolResponse'
import { buildRenderUiView, isRenderUiToolResponse } from '../renderUiResult'

// Tool inputs as a shipped version stores them. Never edit one to fit a schema change: a fixture
// that stops rendering means the same UI in users' chat histories stops rendering too.
const fixtures = import.meta.glob<RenderUiInput>('./fixtures/*.json', { eager: true, import: 'default' })

function renderedIds(input: RenderUiInput): Set<string> {
  const response = buildToolResponseFromPart({
    type: 'tool-render_ui',
    toolCallId: 'call-1',
    state: 'output-available',
    input,
    output: { rendered: true }
  })
  if (!response || !isRenderUiToolResponse(response)) throw new Error('Stored part is not read as render_ui')
  const view = buildRenderUiView(response)
  const reached = new Set<string>()
  const visit = (id: string) => {
    const element = view?.spec.elements[id]
    if (!element || reached.has(id)) return
    reached.add(id)
    element.children.forEach(visit)
  }
  if (view) visit(view.spec.root)
  return reached
}

describe('render_ui stored messages', () => {
  it.each(Object.entries(fixtures))('%s renders every element', (_, input) => {
    const reached = renderedIds(input)
    expect(input.elements.map((element) => element.id).filter((id) => !reached.has(id))).toEqual([])
  })

  // A component or token value with no fixture could be renamed or removed without any test noticing.
  it('covers every component and token value', () => {
    const seen = new Set(
      Object.values(fixtures).flatMap((input) =>
        input.elements.flatMap((element) => [
          element.type,
          ...Object.entries(element.props).map(([key, value]) => `${element.type}.${key}=${String(value)}`)
        ])
      )
    )
    const shipped = Object.entries(renderUiComponents).flatMap(([type, { props }]) => [
      type,
      ...Object.entries(props.shape).flatMap(([key, schema]) => {
        const inner = schema instanceof z.ZodOptional ? schema.unwrap() : schema
        return inner instanceof z.ZodEnum ? inner.options.map((option) => `${type}.${key}=${String(option)}`) : []
      })
    ])
    expect(shipped.filter((entry) => !seen.has(entry))).toEqual([])
  })
})
