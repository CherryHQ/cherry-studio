import { describe, expect, it } from 'vitest'

import { findRenderUiIssues, type RenderUiElement } from '../renderUi'

const tab = (id: string, children: string[] = []): RenderUiElement => ({
  id,
  type: 'Tab',
  props: { label: id },
  children
})
const text = (id: string): RenderUiElement => ({ id, type: 'Text', props: { text: id } })

// The reader shows only Tab children of a Tabs, so a misplaced element must go back to the model.
describe('findRenderUiIssues tabs', () => {
  it('accepts Tab children holding any content', () => {
    expect(
      findRenderUiIssues([{ id: 'tabs', type: 'Tabs', props: {}, children: ['a'] }, tab('a', ['t']), text('t')])
    ).toBeUndefined()
  })

  it('rejects content placed directly in a Tabs', () => {
    expect(
      findRenderUiIssues([{ id: 'tabs', type: 'Tabs', props: {}, children: ['a', 't'] }, tab('a'), text('t')])
    ).toContain('Tabs "tabs" child "t" must be a Tab.')
  })

  it('rejects a Tab outside a Tabs', () => {
    expect(findRenderUiIssues([{ id: 'stack', type: 'Stack', props: {}, children: ['a'] }, tab('a')])).toContain(
      'Tab "a" must be a child of a Tabs.'
    )
    expect(findRenderUiIssues([tab('b')])).toContain('Tab "b" must be a child of a Tabs.')
  })
})
