import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'

import ChatMarkdown from '../ChatMarkdownRuntime'

const mocks = vi.hoisted(() => ({
  mathEnableSingleDollar: false,
  actions: undefined as
    | undefined
    | {
        openArtifactFile?: (path: string) => void | Promise<void>
        openPath?: (path: string) => void | Promise<void>
        resolvePath?: (path: string) => any
        isDirectory?: (path: string) => Promise<boolean>
        notifyError?: (message: string) => void
        openExternalUrl?: (url: string) => void | Promise<void>
      }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('../../MessageListProvider', () => ({
  useOptionalMessageRenderConfig: () => ({ mathEnableSingleDollar: mocks.mathEnableSingleDollar }),
  useOptionalMarkdownActions: () => mocks.actions,
  useOptionalMessageFileActions: () => mocks.actions
}))
vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})

describe('ChatMarkdown adapter', () => {
  beforeEach(() => {
    mocks.mathEnableSingleDollar = false
    mocks.actions = undefined
  })

  it.each(['success', 'streaming'] as const)('passes line ranges from %s Markdown to the preview', async (status) => {
    const opened: Array<{ path: string; line?: number; endLine?: number }> = []
    mocks.actions = {
      openArtifactFile: (path: string, location?: { line: number; endLine?: number }) => {
        opened.push({ path, ...location })
      }
    }
    render(<ChatMarkdown block={{ id: 'located', content: '[Source](src/main.ts#L42-L48)', status }} />)
    await userEvent.click(await screen.findByRole('link', { name: 'Source' }))
    expect(opened).toEqual([{ path: 'src/main.ts', line: 42, endLine: 48 }])
  })

  it('keeps the paused message placeholder in the chat adapter', () => {
    render(<ChatMarkdown block={{ id: 'part', content: '', status: 'paused' }} />)
    expect(screen.getByText('message.chat.completion.paused')).toBeVisible()
  })

  it('preserves code source while processing prose around HTML artifacts', () => {
    const script = '<script>const text = "Outside".replace(/Outside/g, "<mark>$&</mark>")</script>'
    const formula = '<div>$$E=mc^2$$</div>'
    const source = 'Outside\n\n```html\n' + script + '\n```\n\n' + formula
    render(
      <ChatMarkdown
        block={{ id: 'part', content: source, status: 'success' }}
        inlineHtmlPreviewMode="ready"
        postProcess={(content) => content.replaceAll('Outside', 'Processed')}
        components={{ code: ({ children }) => <code>{children}</code> }}
      />,
      { wrapper: CodeStyleProvider }
    )
    expect(screen.getByText('Processed')).toBeVisible()
    expect(screen.getByText(script)).toBeVisible()
    expect(screen.getByText(formula)).toBeVisible()
  })

  it('routes directory links through the workspace-aware opener', async () => {
    const user = userEvent.setup()
    const openPath = vi.fn()
    const openArtifactFile = vi.fn()
    mocks.actions = { openPath, openArtifactFile, isDirectory: vi.fn().mockResolvedValue(true) }
    render(<ChatMarkdown block={{ id: 'part', content: '[Docs](./docs)', status: 'success' }} />)
    await user.click(screen.getByRole('link', { name: 'Docs' }))
    expect(openPath).toHaveBeenCalledWith('./docs')
    expect(openArtifactFile).not.toHaveBeenCalled()
  })

  it.each([
    ['success', '/home/user/notes.md', '/home/user/notes.md'],
    ['streaming', '/home/user/notes.md', '/home/user/notes.md'],
    ['success', 'C:/Users/Alice/notes.md', 'C:/Users/Alice/notes.md'],
    ['success', './Docs%20Notes.md#section', './Docs Notes.md']
  ] as const)('routes %s file link %s through openPath without a preview', async (status, href, path) => {
    const user = userEvent.setup()
    const openPath = vi.fn()
    mocks.actions = { openPath }
    render(<ChatMarkdown block={{ id: 'part', content: `[Notes](${href})`, status }} />)
    await user.click(screen.getByRole('link', { name: 'Notes' }))
    expect(openPath).toHaveBeenCalledExactlyOnceWith(path)
  })

  it('reports a rejected file open to the host instead of silently navigating', async () => {
    const user = userEvent.setup()
    function Host() {
      const [error, setError] = useState<string>()
      mocks.actions = {
        openPath: async () => {
          throw new Error('Refusing to open an unusable path')
        },
        notifyError: setError
      }
      return (
        <>
          <ChatMarkdown block={{ id: 'part', content: '[Notes](./notes.md)', status: 'success' }} />
          {error && <div role="alert">{error}</div>}
        </>
      )
    }
    render(<Host />)
    await user.click(screen.getByRole('link', { name: 'Notes' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('chat.input.tools.open_file_error')
  })

  it.each(['success', 'streaming'] as const)(
    'opens local file links while keeping remote file hosts and unsafe schemes blocked (%s)',
    async (status) => {
      const user = userEvent.setup()
      const openPath = vi.fn()
      const openExternalUrl = vi.fn()
      mocks.actions = { openPath, openExternalUrl }
      const { container } = render(
        <ChatMarkdown
          block={{
            id: 'part',
            content:
              '[Local](file:///tmp/notes.md)\n\n[Remote](file://attacker.example/notes.md)\n\n[BareFile](file:///)\n\n[Unsafe](javascript:alert)',
            status
          }}
        />
      )
      expect(screen.getByRole('link', { name: 'Local' })).toBeInTheDocument()
      expect(container.querySelector('a[href*="attacker.example"]')).toBeNull()
      expect(container.querySelector('a[href="file:///"]')).toBeNull()
      expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
      expect(screen.queryByRole('link', { name: 'Remote' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'BareFile' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'Unsafe' })).toBeNull()

      await user.click(screen.getByRole('link', { name: 'Local' }))
      expect(openPath).toHaveBeenCalledTimes(1)
      expect(openPath).toHaveBeenCalledWith('/tmp/notes.md')

      await user.click(screen.getByText('Remote'))
      await user.click(screen.getByText('BareFile'))
      await user.click(screen.getByText('Unsafe'))
      expect(openPath).toHaveBeenCalledTimes(1)
      expect(openExternalUrl).not.toHaveBeenCalled()
    }
  )

  it.each(['success', 'streaming'] as const)(
    'resolves safe workspace-relative images and blocks traversal escapes (%s)',
    (status) => {
      mocks.actions = {
        resolvePath: (path: string) => `/workspace/${path.replace(/^\.\//, '')}`
      }
      const { container } = render(
        <ChatMarkdown
          block={{
            id: 'images',
            content: '![chart](./chart.png)\n\n![escape](../outside.png)',
            status
          }}
        />
      )
      const chartImg = container.querySelector('img[alt="chart"]')
      expect(chartImg?.getAttribute('src')).toBe('file:///workspace/chart.png')
      expect(container.querySelector('img[alt="escape"]')).toBeNull()
    }
  )

  it('renders Markdown file links with full-path tooltip, copy action, and without nested file links', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn()
    mocks.actions = {
      openArtifactFile,
      resolvePath: (path: string) => `/workspace/${path}`
    }

    render(
      <ChatMarkdown
        block={{
          id: 'file-links',
          content:
            'Edit [`ChatComposerSlot.tsx`](src/renderer/ChatComposerSlot.tsx), [`src/main.ts`](src/main.ts), and [Compare `src/a.ts` with `src/b.ts`](src/a.ts).',
          status: 'success'
        }}
      />
    )

    const links = await screen.findAllByRole('link')
    expect(links).toHaveLength(3)
    expect(links[0]).toHaveAccessibleName('ChatComposerSlot.tsx')
    expect(links[1]).toHaveAccessibleName('src/main.ts')
    expect(links[2]).toHaveAccessibleName('Compare src/a.ts with src/b.ts')

    await user.hover(links[0])
    expect(await screen.findByRole('tooltip')).toHaveTextContent('/workspace/src/renderer/ChatComposerSlot.tsx')

    await user.pointer({ keys: '[MouseRight]', target: links[0] })
    await user.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_path' }))
    expect(await navigator.clipboard.readText()).toBe('/workspace/src/renderer/ChatComposerSlot.tsx')

    await user.click(links[1])
    expect(openArtifactFile).toHaveBeenCalledExactlyOnceWith('src/main.ts')
  })

  it('keeps percent-encoded filenames intact across tooltip, copy path, and file reads', async () => {
    const user = userEvent.setup()
    const openArtifactFile = vi.fn()
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route, input) => ({
      ok: true,
      data:
        route === 'file.get_metadata'
          ? { kind: 'file', type: 'text', mime: 'text/plain', size: 12, createdAt: 0, modifiedAt: 0 }
          : route === 'file.read_text'
            ? `contents of ${(input as { path: string }).path}`
            : undefined
    }))
    mocks.actions = {
      openArtifactFile,
      resolvePath: (path: string) => `/workspace/${path.replace(/^\.\//, '')}`
    }

    render(<ChatMarkdown block={{ id: 'encoded-colon', content: '[Report](./report%3A42)', status: 'success' }} />)

    const link = await screen.findByRole('link', { name: 'Report' })
    await user.hover(link)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('/workspace/report:42')

    await user.pointer({ keys: '[MouseRight]', target: link })
    await user.click(await screen.findByRole('menuitem', { name: 'chat.input.tools.copy_file_content' }))
    expect(await navigator.clipboard.readText()).toBe('contents of /workspace/report:42')
  })

  it('renders rejected null-byte file links safely when resolvePath throws', async () => {
    const user = userEvent.setup()
    const openPath = vi.fn().mockRejectedValue(new Error('Invalid path'))
    const notifyError = vi.fn()
    mocks.actions = {
      openPath,
      notifyError,
      resolvePath: (path: string) => {
        if (path.includes('\0')) throw new Error(`Cannot resolve "${path}"`)
        return `/workspace/${path.replace(/^\.\//, '')}`
      }
    }

    render(
      <ChatMarkdown
        block={{ id: 'rejected-path', content: 'Keep reading [Notes](./notes%00.md) safely.', status: 'success' }}
      />
    )

    const link = await screen.findByRole('link', { name: 'Notes' })
    expect(screen.getByText(/Keep reading/)).toBeVisible()

    await user.pointer({ keys: '[MouseRight]', target: link })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(link)
    expect(notifyError).toHaveBeenCalledWith('chat.input.tools.open_file_error')
  })

  it('preserves sanitized anchor ids on file links so in-page jumps still scroll to them', async () => {
    const user = userEvent.setup()
    const scrollIntoView = vi.fn()
    mocks.actions = {
      openArtifactFile: vi.fn()
    }

    render(
      <ChatMarkdown
        block={{
          id: 'anchor-file-link',
          content: '[Jump](#report)\n\n<a id="report" href="./report.md">Report</a>',
          status: 'success'
        }}
      />
    )

    const target = await screen.findByRole('link', { name: 'Report' })
    target.scrollIntoView = scrollIntoView

    await user.click(screen.getByRole('link', { name: 'Jump' }))
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
  })

  it.each(['success', 'streaming'] as const)(
    'keeps currency dollars out of adjacent inline math when single-dollar math is enabled (%s)',
    (status) => {
      mocks.mathEnableSingleDollar = true
      const { container } = render(
        <ChatMarkdown
          block={{
            id: `currency-math-${status}`,
            content:
              'It costs US$ 50 for each $n$ item.\n\n$5 to $10\n\n$5-$10\n\nUS$5 to US$10\n\n$5 ($10)\n\n$x$\n\n\\$5 and $x$\n\n`$5` and $x$\n\n$$\nx + y\n$$',
            status
          }}
        />
      )

      const paragraphs = Array.from(container.querySelectorAll('p'))
      expect(paragraphs[0].firstChild?.textContent).toBe('It costs US$ 50 for each ')
      expect(paragraphs[0].querySelectorAll('.katex')).toHaveLength(1)
      expect(paragraphs[0].querySelector('annotation[encoding="application/x-tex"]')?.textContent).toBe('n')
      expect(paragraphs[0].lastChild?.textContent).toBe(' item.')
      expect(paragraphs.slice(1, 5).map((node) => node.textContent)).toEqual([
        '$5 to $10',
        '$5-$10',
        'US$5 to US$10',
        '$5 ($10)'
      ])
      paragraphs.slice(1, 5).forEach((node) => {
        expect(node.querySelector('.katex')).toBeNull()
      })
      expect(container.querySelector('code')?.textContent).toBe('$5')
      expect(container.querySelector('.katex-error')).toBeNull()
      const annotations = Array.from(container.querySelectorAll('annotation[encoding="application/x-tex"]')).map(
        (node) => node.textContent
      )
      expect(annotations).toEqual(['n', 'x', 'x', 'x', 'x + y'])
    }
  )
})
