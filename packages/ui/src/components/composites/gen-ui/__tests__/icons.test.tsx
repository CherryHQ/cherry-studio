import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

// @vitest-environment jsdom
import { GEN_UI_ICON_NAMES, readGenUi } from '@cherrystudio/gen-ui-protocol'

import { genUiIcons } from '../icons'

// Mobile draws the same Lucide icons, so a different glyph here would show a different symbol there.
describe('desktop icons', () => {
  it.each(GEN_UI_ICON_NAMES)('draws %s with the Lucide icon the protocol names', (name) => {
    const node = readGenUi({ elements: [{ id: 'icon', type: 'Icon', props: { name } }] })?.nodes.icon
    if (node?.type !== 'Icon') throw new Error(`Icon ${name} does not read`)
    const Glyph = genUiIcons[node.props.lucide]
    const { container } = render(<Glyph />)
    expect(container.querySelector('svg')?.classList).toContain(`lucide-${node.props.lucide}`)
  })
})
