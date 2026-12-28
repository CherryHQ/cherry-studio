import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { projectGenUiPartForCopy } from '../genUiToolParts'

function renderUiPart(props: Record<string, unknown>): CherryMessagePart {
  return {
    type: 'tool-render_ui',
    toolCallId: 'call-1',
    state: 'output-available',
    input: { elements: [{ id: 'metric', type: 'Metric', props, children: [] }] },
    output: {}
  } as unknown as CherryMessagePart
}

describe('projectGenUiPartForCopy – Metric', () => {
  it('keeps the rise direction of a metric change in copied text', () => {
    const copied = projectGenUiPartForCopy(
      renderUiPart({ label: 'Visitors', value: '1,250', delta: '4%', trend: 'up' })
    )
    expect(copied).toEqual({ type: 'text', text: 'Visitors: 1,250 (▲ 4%)' })
  })

  it('keeps the fall direction of a metric change in copied text', () => {
    const copied = projectGenUiPartForCopy(
      renderUiPart({ label: 'Visitors', value: '1,250', delta: '4%', trend: 'down' })
    )
    expect(copied).toEqual({ type: 'text', text: 'Visitors: 1,250 (▼ 4%)' })
  })

  it('leaves a flat or unmarked change without an arrow', () => {
    expect(
      projectGenUiPartForCopy(renderUiPart({ label: 'Visitors', value: '1,250', delta: '0%', trend: 'flat' }))
    ).toEqual({ type: 'text', text: 'Visitors: 1,250 (0%)' })
    expect(projectGenUiPartForCopy(renderUiPart({ label: 'Visitors', value: '1,250', delta: '4%' }))).toEqual({
      type: 'text',
      text: 'Visitors: 1,250 (4%)'
    })
  })
})
