import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryUI from '@cherrystudio/ui'
import type { AbsoluteFilePath } from '@shared/types/file'

import { FileComposerToken } from '../tokenView'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryUI>())

function renderAttachment() {
  render(
    <FileComposerToken
      readOnly
      readOnlyFilePreview={{
        url: 'file:///tmp/managed.md',
        mediaType: 'text/markdown',
        originalPath: ('/Users/alice/' + 'long-directory/'.repeat(100) + 'end.md') as AbsoluteFilePath
      }}
      token={{ id: 'file:long-path', kind: 'file', label: 'report.md' }}
    />
  )
}

describe('attachment path keyboard paging', () => {
  it('lets a focused attachment scroll its open tooltip without moving focus', async () => {
    renderAttachment()
    const trigger = screen.getByLabelText('report.md')
    await userEvent.tab()
    expect(trigger).toHaveFocus()
    const viewport = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
      expect(element).not.toBeNull()
      return element!
    })
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, value: 900 },
      clientHeight: { configurable: true, value: 200 }
    })
    fireEvent.keyDown(trigger, { key: 'PageDown' })
    expect(viewport.scrollTop).toBe(200)
    fireEvent.keyDown(trigger, { key: 'PageUp' })
    expect(viewport.scrollTop).toBe(0)
    expect(trigger).toHaveFocus()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
  })
})
