import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { ProcessGroupMediaStrip } from '../ProcessGroupMediaStrip'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/components/ImageViewer', () => ({
  default: ({
    src,
    alt,
    preview,
    className
  }: {
    src: string
    alt?: string
    preview?: { items?: Array<{ src: string }> }
    className?: string
  }) => (
    <img
      src={src}
      alt={alt ?? ''}
      className={className}
      data-preview-count={preview?.items?.length ?? 1}
      data-testid="strip-image"
    />
  )
}))

function mcpPart(toolCallId: string, toolName: string, content: unknown[]): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state: 'output-available',
    input: {},
    output: { content }
  } as unknown as CherryMessagePart
}

describe('ProcessGroupMediaStrip', () => {
  it('renders nothing when process group contains only assistant-only screenshots or plain resources', () => {
    const parts = [
      mcpPart('call-1', 'mcp__playwright__screenshot', [
        { type: 'image', data: 'QVNTSVNU', mimeType: 'image/png', annotations: { audience: ['assistant'] } }
      ]),
      mcpPart('call-2', 'mcp__docs__fetch', [
        { type: 'resource', resource: { uri: 'file:///tmp/spec.pdf', mimeType: 'application/pdf', blob: 'JVBERg==' } },
        { type: 'resource_link', uri: 'https://example.com/docs', name: 'Docs' }
      ])
    ]

    const { container } = render(<ProcessGroupMediaStrip parts={parts} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders a compact thumbnail for a single unannotated MCP image', () => {
    const parts = [
      mcpPart('call-1', 'mcp__charts__render', [{ type: 'image', data: 'UE5HMQ==', mimeType: 'image/png' }])
    ]

    render(<ProcessGroupMediaStrip parts={parts} />)
    expect(screen.getByTestId('process-group-media-strip')).toBeInTheDocument()
    const imgs = screen.getAllByTestId('strip-image')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]).toHaveAttribute('src', 'data:image/png;base64,UE5HMQ==')
  })

  it('caps high-frequency screenshots into a bounded chronological filmstrip with +N expansion and full lightbox gallery', () => {
    const parts = Array.from({ length: 8 }, (_, index) =>
      mcpPart(`shot-${index + 1}`, 'mcp__playwright__screenshot', [
        { type: 'image', data: `U0hPVA==${index + 1}`, mimeType: 'image/png' }
      ])
    )

    render(<ProcessGroupMediaStrip parts={parts} />)

    // Shows +2 overflow pill plus the latest 6 screenshots in chronological order.
    const moreButton = screen.getByTestId('process-group-media-strip-more')
    expect(moreButton).toHaveTextContent('+2')

    const initialImages = screen.getAllByTestId('strip-image')
    expect(initialImages).toHaveLength(6)
    expect(initialImages[0]).toHaveAttribute('src', 'data:image/png;base64,U0hPVA==3')
    expect(initialImages[5]).toHaveAttribute('src', 'data:image/png;base64,U0hPVA==8')
    // Lightbox gallery still includes all 8 screenshots.
    expect(initialImages[5]).toHaveAttribute('data-preview-count', '8')

    // Clicking +2 reveals all 8 frames horizontally.
    fireEvent.click(moreButton)
    expect(screen.queryByTestId('process-group-media-strip-more')).toBeNull()
    expect(screen.getAllByTestId('strip-image')).toHaveLength(8)
  })

  it('renders audio players in the strip when unannotated MCP audio is produced inside a process group', async () => {
    const parts = [
      mcpPart('call-audio', 'mcp__tts__speak', [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }])
    ]

    const { container } = render(<ProcessGroupMediaStrip parts={parts} />)
    await waitFor(() => expect(container.querySelector('audio')).toBeTruthy())
  })
})
