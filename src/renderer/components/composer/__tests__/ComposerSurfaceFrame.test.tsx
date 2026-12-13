import { render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { ComposerSurfaceFrame } from '../ComposerSurfaceFrame'

vi.mock('@renderer/hooks/useMacTransparentWindow', () => ({ default: () => false }))

afterEach(() => vi.restoreAllMocks())

it('shows the model name when the toolbar has room and restores it when tools free up space', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(600)
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    if (!this.matches('[data-composer-fit-group]')) return this.clientWidth
    const frame = this.closest('[data-composer-inputbar]')
    const tools = Number(this.textContent)
    const picker = frame?.hasAttribute('data-composer-model-icon-only') ? 32 : 220
    return tools + picker + 100
  })

  const renderToolbar = (toolWidth: number) => (
    <ComposerSurfaceFrame>
      <div data-composer-actions="">
        <div data-composer-fit-group="">{toolWidth}</div>
        <button type="button" data-composer-model-picker="">
          Select model
        </button>
      </div>
    </ComposerSurfaceFrame>
  )

  const view = render(renderToolbar(245))
  const frame = view.container.querySelector('[data-composer-inputbar]')
  expect(frame).not.toHaveAttribute('data-composer-model-icon-only')
  view.rerender(renderToolbar(330))
  await waitFor(() => expect(frame).toHaveAttribute('data-composer-model-icon-only'))
  view.rerender(renderToolbar(245))
  await waitFor(() => expect(frame).not.toHaveAttribute('data-composer-model-icon-only'))
})
