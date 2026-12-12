import { act, createEvent, fireEvent, render, screen } from '@testing-library/react'
import type { Element } from 'hast'
import type { ComponentType, ImgHTMLAttributes, MouseEvent, PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CAPTURE_PENDING_ATTRIBUTE, waitForCaptureAssets } from '@renderer/utils/image'

import { MarkdownHostProvider } from '../MarkdownHostProvider'
import { MarkdownLinkRenderer, useMarkdownComponents } from '../MarkdownRenderers'

vi.mock('@cherrystudio/ui', () => ({
  HoverCard: ({ children }: PropsWithChildren) => children,
  HoverCardContent: ({ children }: PropsWithChildren) => children,
  HoverCardTrigger: ({ children }: PropsWithChildren) => children
}))

vi.mock('@renderer/components/CodeBlockView/CodeBlockView', () => ({
  CodeBlockView: ({ children, showToolbar = true }: PropsWithChildren<{ showToolbar?: boolean }>) => (
    <div>
      {showToolbar ? <button type="button">Code actions</button> : null}
      <code>{children}</code>
    </div>
  )
}))

vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: () => <span data-testid="favicon" />
}))

const renderImage = vi.hoisted(() => vi.fn())
vi.mock('@renderer/components/ImageViewer', () => ({
  default: (props: ImgHTMLAttributes<HTMLImageElement>) => {
    renderImage(props.src)
    return <img {...props} />
  }
}))

vi.mock('@renderer/components/OgCard', () => ({
  OgCard: () => <span data-testid="metadata-card" />
}))

const imageNode = {
  type: 'element',
  tagName: 'img',
  properties: { alt: 'Broken chart', src: 'https://example.com/broken.png' },
  children: []
} as Element

const imageLinkNode = {
  type: 'element',
  tagName: 'a',
  properties: { href: 'https://example.com' },
  children: [imageNode]
} as Element

const bareUrlNode = {
  type: 'element',
  tagName: 'a',
  properties: { href: 'https://example.com/a/very/long/path' },
  children: [{ type: 'text', value: 'https://example.com/a/very/long/path' }]
} as Element

function Renderer({ name, ...props }: { name: 'a' | 'code' | 'img'; [key: string]: unknown }) {
  const components = useMarkdownComponents({ hasStyleElement: false })
  const Component = components[name] as ComponentType<Record<string, unknown>>
  return <Component {...props} />
}

describe('MarkdownRenderers', () => {
  it('keeps in-page anchors clickable', () => {
    const scrollIntoView = vi.fn()
    render(
      <div className="markdown">
        <Renderer name="a" href="#section-1">
          Go to section
        </Renderer>
        <h2
          id="heading-preview--section-1"
          ref={(element) => {
            if (element) element.scrollIntoView = scrollIntoView
          }}>
          Section 1
        </h2>
      </div>
    )

    const anchor = screen.getByRole('link', { name: 'Go to section' })
    expect(anchor).toHaveAttribute('href', '#section-1')
    expect(anchor).not.toHaveAttribute('target')
    fireEvent.click(anchor)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
  })

  it('does not put a favicon on its own line before a linked image', () => {
    render(
      <Renderer name="a" href="https://example.com" node={imageLinkNode}>
        <img alt="Badge" src="https://example.com/badge.svg" />
      </Renderer>
    )

    expect(screen.getByRole('link', { name: 'Badge' })).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
  })

  it('lets a bare URL wrap without an orphaned favicon', () => {
    render(
      <Renderer name="a" href="https://example.com/a/very/long/path" node={bareUrlNode}>
        https://example.com/a/very/long/path
      </Renderer>
    )

    expect(screen.getByRole('link', { name: 'https://example.com/a/very/long/path' })).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
  })

  it('replaces a broken fixed-size image with an aligned fallback', () => {
    render(
      <Renderer
        name="img"
        alt="Broken chart"
        src="https://example.com/broken.png"
        width={240}
        height={120}
        node={imageNode}
      />
    )

    fireEvent.error(screen.getByRole('img', { name: 'Broken chart' }))

    const fallback = screen.getByRole('img', { name: 'Broken chart' })
    expect(fallback.tagName).toBe('SPAN')
    expect(fallback).toHaveTextContent('Broken chart')
    expect(fallback).toHaveStyle({ width: '240px', height: '120px' })
  })

  it('names an unresolved relative image without issuing an image load', () => {
    render(
      <MarkdownHostProvider resolveImageSrc={() => null}>
        <Renderer name="img" src="images/missing.png" alt=" " />
      </MarkdownHostProvider>
    )
    const placeholder = screen.getByRole('img', { name: 'images/missing.png' })
    expect(placeholder).toHaveTextContent('images/missing.png')
    expect(placeholder.tagName).toBe('SPAN')
  })

  it('does not carry a failed image across different effective sources', () => {
    const view = render(
      <MarkdownHostProvider resolveImageSrc={() => 'file:///tmp/first/images/x.png'}>
        <Renderer name="img" src="images/x.png" alt="diagram" />
      </MarkdownHostProvider>
    )
    fireEvent.error(screen.getByRole('img', { name: 'diagram' }))
    expect(screen.getByRole('img', { name: 'diagram' }).tagName).toBe('SPAN')
    view.rerender(
      <MarkdownHostProvider resolveImageSrc={() => 'file:///tmp/second/images/x.png'}>
        <Renderer name="img" src="images/x.png" alt="diagram" />
      </MarkdownHostProvider>
    )
    expect(screen.getByRole('img', { name: 'diagram' })).toHaveAttribute('src', 'file:///tmp/second/images/x.png')
  })

  it('retains the empty-alt failure behavior for images the resolver leaves unchanged', () => {
    const { container } = render(
      <MarkdownHostProvider resolveImageSrc={(src) => src}>
        <Renderer name="img" src="https://example.com/missing.png" alt="" />
      </MarkdownHostProvider>
    )
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(container.textContent).toBe('')
  })

  it('preserves text nested in animation spans in inline code', () => {
    render(
      <Renderer name="code">
        <span>live</span>
        <span> code</span>
      </Renderer>
    )
    expect(screen.getByText('live')).toBeVisible()
    expect(screen.getByText('code')).toBeVisible()
    expect(document.body).not.toHaveTextContent('[object Object]')
  })
})

describe('application URL links', () => {
  it.each(['zotero://select/items/Note', 'obsidian://new?file=Note', 'siyuan://blocks/Note', 'vscode://file/tmp/note'])(
    'opens %s once without mounting web metadata',
    (href) => {
      const openExternalUrl = vi.fn()
      render(
        <MarkdownHostProvider openExternalUrl={openExternalUrl}>
          <Renderer name="a" href={href}>
            Application note
          </Renderer>
        </MarkdownHostProvider>
      )
      const anchor = screen.getByRole('link', { name: 'Application note' })
      const event = createEvent.click(anchor)
      fireEvent(anchor, event)
      expect(event.defaultPrevented).toBe(true)
      expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(href)
      expect(screen.queryByTestId('metadata-card')).not.toBeInTheDocument()
      expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
    }
  )
})

it.each(['http://example.test', 'https://example.test'])(
  'preserves web clicks, modifiers and caller cancellation for %s',
  (href) => {
    const openExternalUrl = vi.fn()
    const onClick = vi.fn()
    const view = render(
      <Renderer name="a" href={href} openExternalUrl={openExternalUrl} onClick={onClick}>
        Website
      </Renderer>
    )
    const anchor = screen.getByRole('link', { name: 'Website' })
    for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
      const event = createEvent.click(anchor, { [modifier]: true })
      fireEvent(anchor, event)
      expect(event.defaultPrevented).toBe(false)
    }
    const middleClick = createEvent.click(anchor, { button: 1 })
    fireEvent(anchor, middleClick)
    expect(middleClick.defaultPrevented).toBe(false)
    expect(openExternalUrl).not.toHaveBeenCalled()
    const event = createEvent.click(anchor)
    fireEvent(anchor, event)
    expect(event.defaultPrevented).toBe(true)
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(href)
    expect(onClick).toHaveBeenCalled()
    openExternalUrl.mockClear()
    view.rerender(
      <Renderer
        name="a"
        href={href}
        openExternalUrl={openExternalUrl}
        onClick={(click: MouseEvent) => click.preventDefault()}>
        Website
      </Renderer>
    )
    fireEvent.click(anchor)
    expect(openExternalUrl).not.toHaveBeenCalled()
  }
)

it('keeps file capability routing ahead of external URL routing', () => {
  const openFilePath = vi.fn()
  const openExternalUrl = vi.fn()
  render(
    <Renderer name="a" href="./notes.md" openFilePath={openFilePath} openExternalUrl={openExternalUrl}>
      File note
    </Renderer>
  )
  const anchor = screen.getByRole('link', { name: 'File note' })
  const event = createEvent.click(anchor)
  fireEvent(anchor, event)
  expect(event.defaultPrevented).toBe(true)
  expect(openFilePath).toHaveBeenCalledExactlyOnceWith('./notes.md')
  expect(openExternalUrl).not.toHaveBeenCalled()
})

describe('bare image URLs', () => {
  it('renders an autolinked network image URL as an image', () => {
    const url = 'https://example.com/pic.png?x=1'
    const A = MarkdownLinkRenderer
    render(<A href={url}>{url}</A>)
    expect(screen.getByRole('button')).toHaveAttribute('src', url)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a percent-encoded non-ASCII bare image URL as an image', () => {
    const A = MarkdownLinkRenderer
    render(<A href="https://example.com/%E5%9B%BE%E7%89%87.png">https://example.com/图片.png</A>)
    expect(screen.getByRole('button')).toHaveAttribute('src', 'https://example.com/%E5%9B%BE%E7%89%87.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('matches the label against a scheme-normalized href', () => {
    const A = MarkdownLinkRenderer
    render(<A href="https://example.com/pic.png">HTTPS://example.com/pic.png</A>)
    expect(screen.getByRole('button')).toHaveAttribute('src', 'https://example.com/pic.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a bare image URL split into streaming animation spans as an image', () => {
    const A = MarkdownLinkRenderer
    render(
      <A href="https://example.com/%E5%9B%BE%E7%89%87.png">
        <span data-sd-animate>https://example.com/</span>
        <span data-sd-animate>图片</span>
        <span data-sd-animate>.png</span>
      </A>
    )
    expect(screen.getByRole('button')).toHaveAttribute('src', 'https://example.com/%E5%9B%BE%E7%89%87.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('reads labels through surface-mapped animation components', () => {
    const A = MarkdownLinkRenderer
    const ChatLikeSpan = ({ children, ...rest }: PropsWithChildren<Record<string, unknown>>) => (
      <span {...rest}>{children}</span>
    )
    render(
      <A href="https://example.com/pic.png?x=1">
        <ChatLikeSpan data-sd-animate>https://example.com/</ChatLikeSpan>
        <ChatLikeSpan data-sd-animate>pic.png?x=1</ChatLikeSpan>
      </A>
    )
    expect(screen.getByRole('button')).toHaveAttribute('src', 'https://example.com/pic.png?x=1')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a bare image URL whose label already contains percent-escapes as an image', () => {
    const A = MarkdownLinkRenderer
    const url = 'https://example.com/my%20photo.png'
    render(<A href={url}>{url}</A>)
    expect(screen.getByRole('button')).toHaveAttribute('src', url)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a bare image URL mixing percent-escapes and non-ASCII as an image', () => {
    const A = MarkdownLinkRenderer
    render(<A href="https://example.com/my%20%E5%9B%BE%E7%89%87.png">https://example.com/my%20图片.png</A>)
    expect(screen.getByRole('button')).toHaveAttribute('src', 'https://example.com/my%20%E5%9B%BE%E7%89%87.png')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('keeps a double-encoded label distinct from its destination as a link', () => {
    const A = MarkdownLinkRenderer
    render(<A href="https://example.com/%2F.png">https://example.com/%252F.png</A>)
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('renders a bare image URL as a keyboard-focusable image', () => {
    const A = MarkdownLinkRenderer
    const url = 'https://example.com/pic.png'
    render(<A href={url}>{url}</A>)
    const img = screen.getByRole('button')
    expect(img).toHaveAttribute('aria-label', expect.stringContaining(url))
    expect(img).toHaveAttribute('tabindex', '0')
    img.focus()
    expect(img).toHaveFocus()
    fireEvent.keyDown(img, { key: 'Enter' })
    fireEvent.keyDown(img, { key: ' ' })
  })

  it('keeps labels wrapped in non-animation elements as links', () => {
    const A = MarkdownLinkRenderer
    render(
      <A href="https://example.com/pic.png">
        <span>https://example.com/pic.png</span>
      </A>
    )
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getAllByRole('link')).toHaveLength(1)
  })

  it('keeps labelled links and non-image URLs as links', () => {
    const A = MarkdownLinkRenderer
    render(
      <>
        <A href="https://example.com/pic.png">label</A>
        <A href="https://example.com/page">https://example.com/page</A>
      </>
    )
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getAllByRole('link')).toHaveLength(2)
  })
})

describe('Markdown local image renderer', () => {
  const image = { data: Uint8Array.of(1, 2, 3), mimeType: 'image/svg+xml' }
  const createObjectURL = vi.fn<(blob: Blob) => string>()
  const revokeObjectURL = vi.fn()
  const localImage = (readLocalImage: (src: string) => Promise<typeof image | null>, src: string, alt = 'Chart') => (
    <MarkdownHostProvider readLocalImage={readLocalImage}>
      <Renderer name="img" src={src} alt={alt} />
    </MarkdownHostProvider>
  )

  beforeEach(() => {
    createObjectURL.mockReset().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second')
    revokeObjectURL.mockClear()
    renderImage.mockClear()
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL
        static revokeObjectURL = revokeObjectURL
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders a blob with its SVG fragment and revokes bare URLs on source change and unmount', async () => {
    const readLocalImage = vi.fn().mockResolvedValue(image)
    const { rerender, unmount } = render(localImage(readLocalImage, './icon.svg#symbol'))
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:first#symbol')
    expect(readLocalImage).toHaveBeenCalledExactlyOnceWith('./icon.svg#symbol')
    expect(createObjectURL.mock.calls[0][0]).toMatchObject({ type: 'image/svg+xml', size: 3 })

    rerender(localImage(readLocalImage, './next.svg'))
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:second')
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:first')

    unmount()
    expect(revokeObjectURL.mock.calls).toEqual([['blob:first'], ['blob:second']])
  })

  it('does not render the old workspace blob when the reader changes for the same source', async () => {
    const first = vi.fn().mockResolvedValue(image)
    const second = Promise.withResolvers<typeof image>()
    const secondReader = () => second.promise
    const { rerender } = render(localImage(first, 'chart.png'))
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:first')

    renderImage.mockClear()
    rerender(localImage(secondReader, 'chart.png'))
    expect(renderImage).not.toHaveBeenCalled()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    await act(async () => second.resolve(image))
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:second')
  })

  it('ignores a stale response after a newer source is shown', async () => {
    const slow = Promise.withResolvers<typeof image>()
    const readLocalImage = (src: string) => (src === 'a.png' ? slow.promise : Promise.resolve(image))
    const { rerender } = render(localImage(readLocalImage, 'a.png'))
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    rerender(localImage(readLocalImage, 'b.png'))
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:first')
    await act(async () => slow.resolve(image))
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:first')
    expect(createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('never reuses a revoked blob when a source is revisited while another read is pending', async () => {
    const middle = Promise.withResolvers<typeof image>()
    const revisited = Promise.withResolvers<typeof image>()
    const readLocalImage = vi
      .fn()
      .mockResolvedValueOnce(image)
      .mockReturnValueOnce(middle.promise)
      .mockReturnValueOnce(revisited.promise)
    const { rerender } = render(localImage(readLocalImage, 'a.png'))
    expect(await screen.findByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:first')

    rerender(localImage(readLocalImage, 'b.png'))
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:first')
    renderImage.mockClear()
    rerender(localImage(readLocalImage, 'a.png'))
    expect(renderImage).not.toHaveBeenCalled()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    await act(async () => revisited.resolve(image))
    await act(async () => middle.resolve(image))
    expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', 'blob:second')
    expect(createObjectURL).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['missing file', '', 'missing.png', () => Promise.resolve(null)],
    ['failed IPC', 'Chart', 'Chart', () => Promise.reject(new Error('IPC failed'))]
  ])('uses the local placeholder for a %s', async (_reason, alt, name, readLocalImage) => {
    render(localImage(readLocalImage, 'missing.png', alt))
    const fallback = await screen.findByRole('img', { name })
    expect(fallback.tagName).toBe('SPAN')
    expect(fallback).toHaveTextContent(name)
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('shows the destination for a blob that fails to decode with empty alt', async () => {
    const { container } = render(localImage(() => Promise.resolve(image), 'broken.png', ''))
    const inlineImage = await screen.findByAltText('')
    expect(inlineImage).toHaveAttribute('src', 'blob:first')
    fireEvent.error(inlineImage)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('img', { name: 'broken.png' }).tagName).toBe('SPAN')
  })

  it.each(['https://cdn.example.com/a.png', 'http://example.com/a.png', 'data:image/png;base64,AAAA', 'blob:existing'])(
    'passes through %s without local IPC',
    (src) => {
      const readLocalImage = vi.fn()
      render(localImage(readLocalImage, src))
      expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', src)
      expect(readLocalImage).not.toHaveBeenCalled()
    }
  )

  it('renders all overlapping mounts from a shared in-flight read and isolates object URL revocation', async () => {
    let nextUrlId = 0
    createObjectURL.mockReset().mockImplementation(() => `blob:shared-${++nextUrlId}`)
    const deferred = Promise.withResolvers<typeof image | null>()
    const readLocalImage = vi.fn(() => deferred.promise)
    const mounts = (showFirst: boolean) => (
      <MarkdownHostProvider readLocalImage={readLocalImage}>
        {(showFirst ? [1, 2, 3, 4] : [2, 3, 4]).map((i) => (
          <Renderer key={i} name="img" src="./big.png" alt={`Chart ${i}`} />
        ))}
      </MarkdownHostProvider>
    )

    try {
      const { container, rerender, unmount } = render(mounts(true))
      expect(container.querySelectorAll('img')).toHaveLength(0)
      expect(readLocalImage).toHaveBeenCalledTimes(4)

      await act(async () => deferred.resolve(image))
      expect(createObjectURL).toHaveBeenCalledTimes(4)
      for (const i of [1, 2, 3, 4]) {
        expect(screen.getByRole('img', { name: `Chart ${i}` })).toHaveAttribute('src', `blob:shared-${i}`)
      }

      rerender(mounts(false))
      expect(screen.queryByRole('img', { name: 'Chart 1' })).not.toBeInTheDocument()
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:shared-1')
      for (const i of [2, 3, 4]) {
        expect(screen.getByRole('img', { name: `Chart ${i}` })).toHaveAttribute('src', `blob:shared-${i}`)
      }

      unmount()
      expect(revokeObjectURL.mock.calls).toEqual([
        ['blob:shared-1'],
        ['blob:shared-2'],
        ['blob:shared-3'],
        ['blob:shared-4']
      ])
    } finally {
      await act(async () => deferred.resolve(image))
    }
  })

  it.each([
    { result: image, tagName: 'IMG' },
    { result: null, tagName: 'SPAN' }
  ])('waits for a delayed workspace read to render $tagName before capture', async ({ result, tagName }) => {
    const deferred = Promise.withResolvers<typeof image | null>()
    const { container } = render(localImage(() => deferred.promise, './chart.png'))
    expect(container.querySelector(`[${CAPTURE_PENDING_ATTRIBUTE}]`)).not.toBeNull()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    vi.useFakeTimers()
    try {
      const events: string[] = []
      const settled = waitForCaptureAssets(container, 5000)
      void settled.then(() => events.push('settled'))
      await vi.advanceTimersByTimeAsync(400)
      expect(events).toEqual([])

      await act(async () => {
        events.push('resolved')
        deferred.resolve(result)
      })
      const rendered = screen.getByRole('img', { name: 'Chart' })
      expect(rendered.tagName).toBe(tagName)
      if (result) {
        expect(rendered).toHaveAttribute('src', 'blob:first')
        fireEvent.load(rendered)
      }

      await vi.advanceTimersByTimeAsync(300)
      expect(events).toEqual(['resolved', 'settled'])
      await settled
      expect(container.querySelector(`[${CAPTURE_PENDING_ATTRIBUTE}]`)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
