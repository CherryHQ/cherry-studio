import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Components } from '@cherrystudio/ui'
import type * as CherryStudioUi from '@cherrystudio/ui'

import { AppMarkdown } from '../AppMarkdown'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})

const components: Partial<Components> = {
  code: ({ children }) => <code>{children}</code>
}

describe('AppMarkdown inline code ending with a backslash', () => {
  it('closes the span at its backtick and appends no stray backtick while streaming', () => {
    const source = '`C:\\dir\\` and more'
    const staticView = render(<AppMarkdown id="backslash-static">{source}</AppMarkdown>)
    const staticText = staticView.container.textContent
    staticView.unmount()

    const view = render(
      <AppMarkdown id="backslash-stream" isStreaming components={components}>
        {source}
      </AppMarkdown>
    )

    expect(view.container.querySelector('code')).toHaveTextContent('C:\\dir\\')
    expect(view.container.textContent).toContain('and more')
    expect(view.container.textContent?.endsWith('`')).toBe(false)
    expect(view.container.textContent).toBe(staticText)
  })

  it('renders ordinary inline code and an escaped backtick identically while streaming', () => {
    const source = '`plain` tail \\`escaped'
    const staticView = render(<AppMarkdown id="plain-static">{source}</AppMarkdown>)
    const staticText = staticView.container.textContent
    staticView.unmount()

    const view = render(
      <AppMarkdown id="plain-stream" isStreaming components={components}>
        {source}
      </AppMarkdown>
    )
    expect(view.container.querySelector('code')).toHaveTextContent('plain')
    expect(view.container.textContent).toBe(staticText)
  })
})
