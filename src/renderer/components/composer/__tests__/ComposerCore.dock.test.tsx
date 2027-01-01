import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ComposerContextProvider, type ComposerOverride } from '../ComposerContext'
import ComposerCore from '../ComposerCore'
import { DecisionDock } from '../variants/shared/DecisionDock'

describe('ComposerCore dock', () => {
  it.each([
    [undefined, '75vh', 'calc(75vh - 118px)'],
    [494, '494px', '376px']
  ])('leaves room for a dock that appears above a decision (max height: %s)', (maxHeight, withoutDock, withDock) => {
    const offsetHeight = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-composer-dock') ? 118 : 0
      })
    try {
      const decision: ComposerOverride = {
        id: 'question',
        render: () => (
          <DecisionDock title="Question" actions={null} maxHeight={maxHeight}>
            Which scope?
          </DecisionDock>
        )
      }
      const composer = (dock?: ReactNode) => (
        <ComposerContextProvider value={{ overrides: [decision] }}>
          <ComposerCore fallback={null} dock={dock} />
        </ComposerContextProvider>
      )
      const view = render(composer())
      const panel = screen.getByText('Which scope?').closest<HTMLElement>('[data-composer-decision]')!
      expect(panel.style.maxHeight).toBe(withoutDock)

      view.rerender(composer(<button type="button">End call</button>))
      expect(panel.style.maxHeight).toBe(withDock)

      view.rerender(composer())
      expect(panel.style.maxHeight).toBe(withoutDock)
    } finally {
      offsetHeight.mockRestore()
    }
  })
})
