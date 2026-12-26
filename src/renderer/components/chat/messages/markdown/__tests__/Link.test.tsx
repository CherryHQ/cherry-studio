import { createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Element } from 'hast'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { Citation } from '@renderer/types/message'

import type * as CitationTooltipModule from '../CitationTooltip'
import Link from '../Link'

const { default: ActualCitationTooltip } = await vi.importActual<typeof CitationTooltipModule>('../CitationTooltip')

const mocks = vi.hoisted(() => {
  const navigateToRoute = vi.fn()
  const openExternalUrl = vi.fn()

  return {
    navigateToRoute,
    openExternalUrl,
    resolvePath: undefined as ((path: string) => string) | undefined,
    messageListActions: { navigateToRoute, openExternalUrl },
    findCitationInChildren: vi.fn(),
    Favicon: ({ hostname, alt }: { hostname: string; alt: string }) => (
      <span data-testid="favicon" data-hostname={hostname} data-alt={alt} />
    ),
    CitationTooltip: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="citation-tooltip">{children}</div>
    ),
    Hyperlink: ({ children, href }: { children: React.ReactNode; href: string }) => (
      <div data-testid="hyperlink" data-href={href}>
        {children}
      </div>
    )
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/utils/markdownLight', () => ({ findCitationInChildren: mocks.findCitationInChildren }))
vi.mock('@renderer/components/icons/FallbackFavicon', () => ({ __esModule: true, default: mocks.Favicon }))
vi.mock('../CitationTooltip', () => ({ default: mocks.CitationTooltip }))
vi.mock('@renderer/components/markdown/MarkdownHyperlink', () => ({ default: mocks.Hyperlink }))
vi.mock('../../MessageListProvider', () => ({
  useOptionalMarkdownActions: () => mocks.messageListActions,
  useOptionalMessageFileActions: () => (mocks.resolvePath ? { resolvePath: mocks.resolvePath } : undefined)
}))

const supNode = { children: [{ tagName: 'sup' }] } as never
const CitationSup = ({ children }: { children?: React.ReactNode }) => <sup>{children}</sup>
const citation: Citation = {
  number: 1,
  type: 'websearch',
  url: 'https://example.com',
  title: 'Example'
}

const imageLinkNode = {
  type: 'element',
  tagName: 'a',
  properties: { href: 'https://domain.com' },
  children: [
    {
      type: 'element',
      tagName: 'img',
      properties: { alt: 'Badge', src: 'https://domain.com/badge.svg' },
      children: []
    }
  ]
} as Element

const bareUrlNode = {
  type: 'element',
  tagName: 'a',
  properties: { href: 'https://domain.com/a/very/long/path' },
  children: [{ type: 'text', value: 'https://domain.com/a/very/long/path' }]
} as Element

describe('Link', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([false, true])('routes a website click through the host action (citation: %s)', async (isCitation) => {
    mocks.findCitationInChildren.mockReturnValue(isCitation ? '1' : undefined)
    render(
      <Link href={citation.url} node={isCitation ? supNode : undefined} citationRegistry={new Map([[1, citation]])}>
        Example website
      </Link>
    )
    const anchor = screen.getByRole('link', { name: 'Example website' })
    const event = createEvent.click(anchor)
    fireEvent(anchor, event)
    expect(event.defaultPrevented).toBe(true)
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(citation.url)
  })

  it('preserves modified clicks and a caller-cancelled click', () => {
    const view = render(<Link href={citation.url}>Example website</Link>)
    const anchor = screen.getByRole('link', { name: 'Example website' })
    for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
      const event = createEvent.click(anchor, { [modifier]: true })
      fireEvent(anchor, event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(mocks.openExternalUrl).not.toHaveBeenCalled()
    view.rerender(
      <Link href={citation.url} onClick={(event) => event.preventDefault()}>
        Example website
      </Link>
    )
    fireEvent.click(anchor)
    expect(mocks.openExternalUrl).not.toHaveBeenCalled()
  })

  it('keeps internal anchors clickable without opening a new window', () => {
    const scrollIntoView = vi.fn()
    render(
      <div className="markdown">
        <Link href="#section-1">Go to section</Link>
        <h2
          id="heading-message--section-1"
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

  it('renders a Cherry Studio route link as an in-app navigation entry', async () => {
    const user = userEvent.setup()
    render(<Link href="/app/paintings?source=assistant">打开画图功能</Link>)

    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button'))
    expect(mocks.navigateToRoute).toHaveBeenCalledWith({
      path: '/app/paintings',
      query: { source: 'assistant' }
    })
  })

  it('keeps the author’s link text and selected local agent query', async () => {
    render(<Link href="/app/local-agents?id=codex">Codex</Link>)

    await userEvent.click(screen.getByRole('button', { name: 'Codex' }))
    expect(mocks.navigateToRoute).toHaveBeenCalledWith({ path: '/app/local-agents', query: { id: 'codex' } })
  })

  it.each(['QA%20audit', 'QA+audit'])('labels and navigates self, empty and custom links for from=%s', async (from) => {
    const user = userEvent.setup()
    const path = '/settings/general'
    const href = `${path}?from=${from}`
    render(
      <>
        <Link href={href}>{href}</Link>
        <Link href={href}>{''}</Link>
        <Link href={href}>Open General QA</Link>
      </>
    )

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(3)
    expect(buttons[0]).toHaveAccessibleName(/^(General|通用)$/)
    expect(buttons[1]).toHaveAccessibleName(/^(General|通用)$/)
    expect(buttons[2]).toHaveAccessibleName('Open General QA')
    for (const button of buttons) {
      mocks.navigateToRoute.mockClear()
      await user.click(button)
      expect(mocks.navigateToRoute).toHaveBeenCalledExactlyOnceWith({ path, query: { from: 'QA audit' } })
    }
  })

  it('preserves question marks and decoded values when a route label reorders parameters', async () => {
    const user = userEvent.setup()
    render(<Link href="/app/local-agents?id=%E4%B8%AD%28a%29&q=why?">/app/local-agents?q=why?&amp;id=中(a)</Link>)

    await user.click(screen.getByRole('button'))
    expect(mocks.navigateToRoute).toHaveBeenCalledWith({ path: '/app/local-agents', query: { id: '中(a)', q: 'why?' } })
    expect(screen.getByRole('button')).toHaveAccessibleName(/^(Agents|智能体)$/)
  })

  it.each(['Open /settings/general', '/settings/general?from=other', '/settings/general?from=QA%2Baudit'])(
    'keeps distinct authored text "%s"',
    (text) => {
      render(<Link href="/settings/general?from=QA%20audit">{text}</Link>)
      expect(screen.getByRole('button')).toHaveAccessibleName(text)
    }
  )

  it.each([
    ['/settings/search?q=voice?model', { q: 'voice?model' }],
    ['/settings/search?q=voice%3Fmodel', { q: 'voice?model' }],
    ['/settings/search?q=a?b?c&source=chat?1', { q: 'a?b?c', source: 'chat?1' }],
    ['/settings/search?q=voice?model#section', { q: 'voice?model' }],
    ['/settings/search?', undefined],
    ['/settings/search?&&', undefined]
  ] as const)('preserves query values for internal navigation link %s', async (href, expectedQuery) => {
    render(<Link href={href}>Search settings</Link>)

    await userEvent.click(screen.getByRole('button', { name: /🔍 Search settings/ }))
    expect(mocks.navigateToRoute).toHaveBeenCalledWith({
      path: '/settings/search',
      query: expectedQuery
    })
  })

  const taskPath = '/settings/scheduled-tasks/9cc7469d-1234-4567-89ab-cdef01234567'

  it.each([taskPath, '/settings/plugins/example', '/settings/prompts'])(
    'keeps formatted link text for %s',
    async (path) => {
      render(
        <Link href={path}>
          Open <strong>details</strong>
        </Link>
      )

      await userEvent.click(screen.getByRole('button', { name: /Open details/ }))
      expect(mocks.navigateToRoute).toHaveBeenCalledWith({ path, query: undefined })
    }
  )

  it.each([null, <em key="space"> </em>, taskPath, taskPath + '?source=chat'])(
    'falls back to the page name for empty or path-only text (%#)',
    (children) => {
      render(<Link href={taskPath + '?source=chat'}>{children}</Link>)
      expect(screen.getByRole('button')).toHaveAccessibleName(/^(Scheduled Tasks|定时任务)$/)
    }
  )

  it.each([
    ['/app/archive', /归档|Archive/],
    ['/app/api-gateway', /统一网关|Unified Gateway/],
    ['/app/phone-remote', /手机遥控电脑|Phone Remote/],
    ['/settings/labs', /实验室|Labs/]
  ] as const)('navigates to %s with a localized label instead of opening a file', async (path, label) => {
    const openFilePath = vi.fn()
    render(
      <Link href={path} openFilePath={openFilePath}>
        {path}
      </Link>
    )

    await userEvent.click(screen.getByRole('button', { name: label }))
    expect(mocks.navigateToRoute).toHaveBeenCalledWith({ path })
    expect(openFilePath).not.toHaveBeenCalled()
  })

  it('uses trusted registry data when the opaque id and href agree', () => {
    mocks.findCitationInChildren.mockReturnValue('1')
    const onParentClick = vi.fn()
    const { container } = render(
      <div onClick={onParentClick}>
        <Link href="https://example.com" node={supNode} citationRegistry={new Map([[1, citation]])}>
          <CitationSup>1</CitationSup>
        </Link>
      </div>
    )

    expect(screen.getByTestId('citation-tooltip')).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).toBeNull()
    const anchor = container.querySelector('a') as HTMLAnchorElement
    expect(anchor).not.toBeNull()
    expect(anchor.getAttribute('target')).toBe('_blank')
    expect(anchor.getAttribute('rel')).toBe('noreferrer')
    fireEvent.click(anchor)
    expect(onParentClick).not.toHaveBeenCalled()
  })

  it('does not trust an opaque id without a current-message registry entry', () => {
    mocks.findCitationInChildren.mockReturnValue('1')
    render(
      <Link href="https://example.com" node={supNode}>
        <CitationSup>1</CitationSup>
      </Link>
    )

    expect(screen.getByTestId('hyperlink')).toBeInTheDocument()
    expect(screen.queryByTestId('citation-tooltip')).toBeNull()
  })

  it('rejects a citation tooltip when the anchor href disagrees with the registry', () => {
    mocks.findCitationInChildren.mockReturnValue('1')
    render(
      <Link href="https://attacker.example" node={supNode} citationRegistry={new Map([[1, citation]])}>
        <CitationSup>1</CitationSup>
      </Link>
    )

    expect(screen.getByTestId('hyperlink')).toHaveAttribute('data-href', 'https://attacker.example')
    expect(screen.queryByTestId('citation-tooltip')).toBeNull()
  })

  it('compares normalized URL forms for generated citation links', () => {
    mocks.findCitationInChildren.mockReturnValue('1')
    const piped = { ...citation, url: 'https://example.com/path?a=1|b=2' }
    render(
      <Link href="https://example.com/path?a=1%7Cb=2" node={supNode} citationRegistry={new Map([[1, piped]])}>
        <CitationSup>1</CitationSup>
      </Link>
    )
    expect(screen.getByTestId('citation-tooltip')).toBeInTheDocument()
  })

  it('does not inject another favicon when children already include one', () => {
    const ExistingFavicon = mocks.Favicon
    render(
      <Link href="https://domain.com/path" className="flex items-center gap-2">
        <ExistingFavicon hostname="domain.com" alt="Domain" />
        <span>Domain</span>
      </Link>
    )

    expect(screen.getAllByTestId('favicon')).toHaveLength(1)
  })

  it('keeps image links free of orphaned favicons', () => {
    render(
      <Link href="https://domain.com" node={imageLinkNode}>
        <img alt="Badge" src="https://domain.com/badge.svg" />
      </Link>
    )

    expect(screen.getByRole('link', { name: 'Badge' })).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
  })

  it('lets a bare URL wrap without a leading favicon', () => {
    render(
      <Link href="https://domain.com/a/very/long/path" node={bareUrlNode}>
        https://domain.com/a/very/long/path
      </Link>
    )

    expect(screen.getByRole('link', { name: 'https://domain.com/a/very/long/path' })).toBeInTheDocument()
    expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
  })
})

describe('Link file-path opener', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolvePath = undefined
    mocks.findCitationInChildren.mockReturnValue(undefined)
  })

  it('routes a schemeless file-path link through FilePathAction without web hyperlink behavior', async () => {
    const user = userEvent.setup()
    const openFilePath = vi.fn()
    const onParentClick = vi.fn()
    mocks.resolvePath = (value) => `/workspace/${value.replace(/^\.\//, '')}`
    render(
      <div onClick={onParentClick}>
        <Link href="./DESIGN.md" openFilePath={openFilePath}>
          Design
        </Link>
      </div>
    )

    // Not a web link: no Hyperlink wrapper, no native <a> underline target.
    expect(screen.queryByTestId('hyperlink')).toBeNull()
    const link = screen.getByRole('link', { name: 'Design' })
    expect(link.tagName).not.toBe('A')

    await user.hover(link)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('/workspace/DESIGN.md')

    const clickEvent = createEvent.click(link)
    fireEvent(link, clickEvent)

    expect(clickEvent.defaultPrevented).toBe(true)
    expect(onParentClick).not.toHaveBeenCalled()
    expect(openFilePath).toHaveBeenCalledWith('./DESIGN.md')
  })

  it('preserves percent-encoded colons without re-parsing them as line locations', async () => {
    const user = userEvent.setup()
    const openFilePath = vi.fn()
    render(
      <Link href="./report%3A42" openFilePath={openFilePath}>
        Report
      </Link>
    )

    await user.click(screen.getByRole('link', { name: 'Report' }))
    expect(openFilePath).toHaveBeenCalledExactlyOnceWith('./report:42')
  })

  it('unwraps a single inline code label without rendering code markup inside the file link', async () => {
    const user = userEvent.setup()
    const openFilePath = vi.fn()
    const codeLabelNode = {
      type: 'element',
      tagName: 'a',
      properties: { href: 'src/renderer/ChatComposerSlot.tsx' },
      children: [
        {
          type: 'element',
          tagName: 'code',
          properties: {},
          children: [{ type: 'text', value: 'ChatComposerSlot.tsx' }]
        }
      ]
    } as Element

    render(
      <Link href="src/renderer/ChatComposerSlot.tsx" node={codeLabelNode} openFilePath={openFilePath}>
        <code>ChatComposerSlot.tsx</code>
      </Link>
    )

    const link = screen.getByRole('link', { name: 'ChatComposerSlot.tsx' })
    expect(within(link).queryByRole('code')).toBeNull()
    await user.click(link)
    expect(openFilePath).toHaveBeenCalledExactlyOnceWith('src/renderer/ChatComposerSlot.tsx')
  })

  it('keeps linked images on the standard anchor renderer instead of wrapping them as file-path labels', async () => {
    const user = userEvent.setup()
    const openFilePath = vi.fn()
    const localImageLinkNode = {
      type: 'element',
      tagName: 'a',
      properties: { href: './diagram.png' },
      children: [
        {
          type: 'element',
          tagName: 'img',
          properties: { alt: 'Diagram', src: './thumb.png' },
          children: []
        }
      ]
    } as Element

    render(
      <Link href="./diagram.png" node={localImageLinkNode} openFilePath={openFilePath}>
        <img alt="Diagram" src="./thumb.png" />
      </Link>
    )

    const anchor = screen.getByRole('link', { name: 'Diagram' })
    expect(anchor.tagName).toBe('A')
    await user.click(anchor)
    expect(openFilePath).toHaveBeenCalledExactlyOnceWith('./diagram.png')
  })

  it('does not intercept web links even when an opener is provided', () => {
    const openFilePath = vi.fn()
    render(
      <Link href="https://domain.com/path" openFilePath={openFilePath}>
        Open
      </Link>
    )

    expect(screen.getByTestId('hyperlink')).toBeInTheDocument()
    expect(openFilePath).not.toHaveBeenCalled()
  })

  it('treats a file-path href as a normal link when no opener is provided', () => {
    render(<Link href="docs/guide.md">Guide</Link>)

    // No opener → the existing Hyperlink behavior is preserved (no regression).
    expect(screen.getByTestId('hyperlink')).toBeInTheDocument()
  })
})

describe('trusted application citations', () => {
  it.each(['zotero://select/items/Note', 'obsidian://new?file=Note'])(
    'opens %s exactly once without web metadata',
    (href) => {
      mocks.openExternalUrl.mockClear()
      mocks.findCitationInChildren.mockReturnValue('1')
      render(
        <Link href={href} node={supNode} citationRegistry={new Map([[1, { ...citation, url: href }]])}>
          <CitationSup>1</CitationSup>
        </Link>
      )
      const anchor = screen.getByRole('link', { name: '1' })
      const event = createEvent.click(anchor)
      fireEvent(anchor, event)
      expect(event.defaultPrevented).toBe(true)
      expect(mocks.openExternalUrl).toHaveBeenCalledExactlyOnceWith(href)
      expect(screen.queryByTestId('hyperlink')).not.toBeInTheDocument()
      expect(screen.queryByTestId('favicon')).not.toBeInTheDocument()
    }
  )
})

it('keeps a Zotero citation on non-web hover content', async () => {
  const user = userEvent.setup()
  render(
    <ActualCitationTooltip citation={{ ...citation, url: 'zotero://select/items/Note', content: 'Saved note snippet' }}>
      <a href="zotero://select/items/Note">Saved note</a>
    </ActualCitationTooltip>
  )
  await user.hover(screen.getByRole('link', { name: 'Saved note' }))
  const tooltip = await screen.findByRole('tooltip')
  expect(within(tooltip).getByRole('article')).toHaveTextContent('Saved note snippet')
  expect(screen.getAllByRole('link')).toHaveLength(1)
})
