import { render, waitFor } from '@testing-library/react'
import { Construction, File, FileDiff, GitBranch } from 'lucide-react'
import { describe, expect, it } from 'vitest'

// @vitest-environment jsdom
import { GEN_UI_ICON_NAMES, GEN_UI_LUCIDE_ICONS } from '@cherrystudio/gen-ui-protocol'
import { DEFAULT_ICON_STROKE_WIDTH } from '@cherrystudio/ui/components/primitives/icon'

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
    expect(container.querySelector('svg')?.getAttribute('stroke-width')).toBe(String(DEFAULT_ICON_STROKE_WIDTH))
    rerender(icon('construction'))
    await waitFor(() => expect(drawing(container)).toEqual(drawing(work.container)))
    const file = render(<File />)
    rerender(icon('file'))
    await waitFor(() => expect(drawing(container)).toEqual(drawing(file.container)))
    rerender(icon('constructor'))
    await waitFor(() => expect(container.querySelector('.lucide-code')).not.toBeNull())
    expect(container.querySelector('svg')?.getAttribute('stroke-width')).toBe(String(DEFAULT_ICON_STROKE_WIDTH))
  })

  it('applies the host Icon stroke weight, size scale, and muted tone to inline GenUI icons', async () => {
    const expected = render(<FileDiff />)
    const { container } = render(
      <GenUiRenderer
        interactive={false}
        layout="inline"
        input={{
          elements: [
            { id: 'diff', type: 'Icon', props: { name: 'code', symbol: 'file-diff', size: 'sm', tone: 'muted' } }
          ]
        }}
      />
    )

    await waitFor(() =>
      expect(container.querySelector('svg')?.innerHTML).toEqual(expected.container.querySelector('svg')?.innerHTML)
    )
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('width')).toBe('14')
    expect(svg?.getAttribute('height')).toBe('14')
    expect(svg?.getAttribute('stroke-width')).toBe(String(DEFAULT_ICON_STROKE_WIDTH))
    expect(svg?.getAttribute('class')).toContain('size-3.5')
    expect(svg?.getAttribute('class')).toContain('lucide-custom')
    expect(svg?.getAttribute('class')).toContain('text-muted-foreground')
  })

  it.each(GEN_UI_ICON_NAMES)('draws %s with the Lucide icon the protocol names', (name) => {
    const Glyph = genUiIcons[name]
    const { container } = render(<Glyph />)
    expect(container.querySelector('svg')?.classList).toContain(`lucide-${GEN_UI_LUCIDE_ICONS[name]}`)
  })
})
