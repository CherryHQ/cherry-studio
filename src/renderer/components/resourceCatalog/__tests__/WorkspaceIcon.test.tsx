import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { WorkspaceIcon } from '../WorkspaceIcon'

describe('WorkspaceIcon', () => {
  afterEach(() => {
    cleanup()
  })

  it.each([14, 16, 18])('enforces consistent inline width and height across all icon kinds at size=%i', (size) => {
    const px = `${size}px`

    // 1. Default folder icon (no icon specified)
    const defaultView = render(<WorkspaceIcon size={size} />)
    const defaultSvg = defaultView.container.querySelector('svg.lucide-folder')
    expect(defaultSvg).toBeInTheDocument()
    expect(defaultSvg).toHaveStyle({ width: px, height: px })
    defaultView.unmount()

    // 2. Named lucide icon
    const lucideView = render(<WorkspaceIcon icon="lucide:rocket" size={size} />)
    const lucideSvg = lucideView.container.querySelector('svg.lucide-rocket')
    expect(lucideSvg).toBeInTheDocument()
    expect(lucideSvg).toHaveStyle({ width: px, height: px })
    lucideView.unmount()

    // 3. Emoji icon
    const emojiView = render(<WorkspaceIcon icon="emoji:🚀" size={size} />)
    const emojiSpan = emojiView.container.querySelector('[data-workspace-icon-emoji="🚀"]')
    expect(emojiSpan).toBeInTheDocument()
    expect(emojiSpan).toHaveStyle({ width: px, height: px })
    emojiView.unmount()

    // 4. Remote url icon (plus error fallback to matching Folder icon)
    const urlView = render(<WorkspaceIcon icon="url:https://avatars.githubusercontent.com/u/1?s=64" size={size} />)
    const img = urlView.container.querySelector('img')
    expect(img).toBeInTheDocument()
    expect(img).toHaveStyle({ width: px, height: px })

    fireEvent.error(img!)
    const fallbackSvg = urlView.container.querySelector('svg.lucide-folder')
    expect(fallbackSvg).toBeInTheDocument()
    expect(fallbackSvg).toHaveStyle({ width: px, height: px })
  })
})
