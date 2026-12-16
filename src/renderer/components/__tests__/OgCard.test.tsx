import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { OgCard } from '../OgCard'

const mocks = vi.hoisted(() => ({
  parseMetadata: vi.fn(),
  useMetaDataParser: vi.fn()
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

  it('keeps short metadata below the image in a clickable card without hover hints', async () => {
    const user = userEvent.setup()
    render(<OgCard link="https://example.com/article" show />)

    const link = screen.getByRole('link')
    expect(link.tagName).toBe('A')
    expect(link).toHaveAttribute('href', 'https://example.com/article')
    expect(link).toHaveAttribute('target', '_blank')

    const image = screen.getByRole('img', { name: 'Example image' })
    expect(link).toContainElement(image)
    expect(image).toHaveAttribute('src', 'https://example.com/image.png')
    const title = screen.getByText('Example title')
    const description = screen.getByText('Example description')
    expect(image.compareDocumentPosition(title)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(image.compareDocumentPosition(description)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    await user.hover(title)
    expect(screen.queryByTitle('Example title')).not.toBeInTheDocument()
    await user.hover(description)
    expect(screen.queryByTitle('Example description')).not.toBeInTheDocument()
  })

  it('offers the complete Open Graph title and description when each is clipped', async () => {
    const user = userEvent.setup()
    const title = 'Cherry Studio · Keep the entire Open Graph title readable in chat link previews'
    const description =
      'A GitHub link preview can show a description longer than two lines. The preview should let readers see the entire description on hover without opening the linked page or expanding the card.'
    mocks.useMetaDataParser.mockReturnValue({
      metadata: { 'og:title': title, 'og:description': description },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://github.com/CherryHQ/cherry-studio" show />)
    const titleText = screen.getByText(title)
    const descriptionText = screen.getByText(description)

    // JSDOM has no layout. Use the clipped dimensions measured in #26122.
    Object.defineProperties(titleText, { clientWidth: { value: 374 }, scrollWidth: { value: 401 } })
    Object.defineProperties(descriptionText, { clientHeight: { value: 32 }, scrollHeight: { value: 48 } })

    await user.hover(titleText)
    expect(titleText).toHaveAttribute('title', title)
    await user.hover(descriptionText)
    expect(descriptionText).toHaveAttribute('title', description)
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

  it('requests preview images with anonymous CORS, no-referrer, and standard og:image:alt', () => {
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {
        'og:title': 'Extended thinking',
        'og:description': 'Docs description',
        'og:image': 'https://platform.claude.com/web-api/og/docs/en/build-with-claude/extended-thinking?design-rev=5',
        'og:image:alt': 'Standard alt text',
        'og:imageAlt': 'Legacy alt text'
      },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    render(<OgCard link="https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking" show />)

    const image = screen.getByRole('img', { name: 'Standard alt text' })
    expect(image).toHaveAttribute('crossorigin', 'anonymous')
    expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
  })

  it('retries once without crossOrigin on error, degrades to text-only, and resets on a new image URL', () => {
    mocks.useMetaDataParser.mockReturnValue({
      metadata: {
        'og:title': 'Extended thinking',
        'og:description': 'Docs description',
        'og:image': 'https://example.com/broken.png'
      },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    const { rerender } = render(<OgCard link="https://example.com/a" show />)

    const initialImage = screen.getByRole('img', { name: 'Extended thinking' })
    expect(initialImage).toHaveAttribute('crossorigin', 'anonymous')
    expect(initialImage).toHaveAttribute('referrerpolicy', 'no-referrer')

    fireEvent.error(initialImage)

    const retriedImage = screen.getByRole('img', { name: 'Extended thinking' })
    expect(retriedImage).not.toBe(initialImage)
    expect(retriedImage).not.toHaveAttribute('crossorigin')
    expect(retriedImage).toHaveAttribute('referrerpolicy', 'no-referrer')

    fireEvent.error(retriedImage)

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByText('Extended thinking')).toBeInTheDocument()
    expect(screen.getByText('Docs description')).toBeInTheDocument()

    mocks.useMetaDataParser.mockReturnValue({
      metadata: {
        'og:title': 'Another page',
        'og:description': 'Another description',
        'og:image': 'https://example.com/next.png'
      },
      isLoading: false,
      parseMetadata: mocks.parseMetadata
    })

    rerender(<OgCard link="https://example.com/b" show />)

    const nextImage = screen.getByRole('img', { name: 'Another page' })
    expect(nextImage).toHaveAttribute('src', 'https://example.com/next.png')
    expect(nextImage).toHaveAttribute('crossorigin', 'anonymous')
    expect(nextImage).toHaveAttribute('referrerpolicy', 'no-referrer')
  })
})
