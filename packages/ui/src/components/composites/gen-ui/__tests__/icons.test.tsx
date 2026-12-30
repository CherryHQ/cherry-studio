import { render, waitFor } from '@testing-library/react'
import { Construction, File, GitBranch } from 'lucide-react'
import { describe, expect, it } from 'vitest'

// @vitest-environment jsdom
import { GEN_UI_ICON_NAMES, GEN_UI_LUCIDE_ICONS } from '@cherrystudio/gen-ui-protocol'

import { GenUiRenderer } from '../gen-ui-renderer'
import { genUiIcons } from '../icons'

// Mobile draws the same Lucide icons, so a different glyph here would show a different symbol there.
describe('desktop icons', () => {
  it('resolves a local symbol outside the catalog and restores the portable glyph for unknown symbols', async () => {
    const icon = (symbol: string) => (
      <GenUiRenderer
        interactive={false}
        input={{ elements: [{ id: 'state', type: 'Icon', props: { name: 'code', symbol } }] }}
      />
    )
    const { container, rerender } = render(icon('git-branch'))
    const drawing = (root: HTMLElement) => root.querySelector('svg')?.innerHTML
    const branch = render(<GitBranch />)
    const work = render(<Construction />)
    await waitFor(() => expect(drawing(container)).toEqual(drawing(branch.container)))
    rerender(icon('construction'))
    await waitFor(() => expect(drawing(container)).toEqual(drawing(work.container)))
    const file = render(<File />)
    rerender(icon('file'))
    await waitFor(() => expect(drawing(container)).toEqual(drawing(file.container)))
    rerender(icon('constructor'))
    await waitFor(() => expect(container.querySelector('.lucide-code')).not.toBeNull())
  })

  it.each(GEN_UI_ICON_NAMES)('draws %s with the Lucide icon the protocol names', (name) => {
    const Glyph = genUiIcons[name]
    const { container } = render(<Glyph />)
    expect(container.querySelector('svg')?.classList).toContain(`lucide-${GEN_UI_LUCIDE_ICONS[name]}`)
  })
})
