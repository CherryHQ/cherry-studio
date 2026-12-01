import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { OgCard } from '../OgCard'

const mocks = vi.hoisted(() => ({
  parseMetadata: vi.fn(),
  useMetaDataParser: vi.fn()
}))

vi.mock('@cherrystudio/ui', () => ({
  Skeleton: ({ className }: { className?: string }) => <div data-testid="skeleton" className={className} />
}))

vi.mock('@renderer/hooks/useMetaDataParser', () => ({
  useMetaDataParser: mocks.useMetaDataParser
}))

describe('OgCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {
        'og:title': 'Example title',
        'og:description': 'Example description',
        'og:image': 'https://example.com/image.png',
        'og:imageAlt': 'Example image'
      },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })
  })

  it('renders metadata as a link that opens the page in a new tab', () => {
    render(<OgCard link="https://example.com/article" show />)

    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', 'https://example.com/article')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveTextContent('Example title')
    expect(link).toHaveTextContent('Example description')

    const image = screen.getByRole('img', { name: 'Example image' })
    expect(image).toHaveAttribute('src', 'https://example.com/image.png')
  })

  it('uses hostname and omits the image when metadata has no image', () => {
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {},
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://example.com/article" show />)
    expect(screen.getByText('example.com')).toBeInTheDocument()
    expect(screen.getByText('https://example.com/article')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('exposes the full title and description when hovering over the preview text', () => {
    const title = 'A long article title that continues beyond the first line of the link preview'
    const description = 'A description spanning more than two lines in the compact preview. '.repeat(3).trim()
    mocks.useMetaDataParser.mockReturnValue({
      metadata: { 'og:title': title, 'og:description': description },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://example.com/article" show />)

    expect(screen.getByText(title)).toHaveAttribute('title', title)
    expect(screen.getByText(description)).toHaveAttribute('title', description)
  })

  it('uses document fallback metadata when Open Graph fields are absent', () => {
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {
        title: 'Fallback title',
        description: 'Fallback description',
        image: 'https://example.com/fallback.png'
      },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://example.com/article" show />)

    expect(screen.getByText('Fallback title')).toBeInTheDocument()
    expect(screen.getByText('Fallback description')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Fallback title' })).toHaveAttribute(
      'src',
      'https://example.com/fallback.png'
    )
  })

  it('keeps lazy metadata parsing behavior', () => {
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {},
      isLoading: true,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://example.com/article" show />)
    expect(mocks.parseMetadata).toHaveBeenCalledOnce()
  })
})
