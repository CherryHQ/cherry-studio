import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'

import ChatMarkdown from '../ChatMarkdownRuntime'

const mocks = vi.hoisted(() => ({
  actions: undefined as
    | undefined
    | {
        openArtifactFile?: (path: string) => void | Promise<void>
        openPath?: (path: string) => void | Promise<void>
        readLocalImage?: (src: string) => Promise<{ data: Uint8Array; mimeType: string } | null>
        isDirectory?: (path: string) => Promise<boolean>
        notifyError?: (message: string) => void
        openExternalUrl?: (url: string) => void | Promise<void>
      }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('../../MessageListProvider', () => ({
  useOptionalMessageRenderConfig: () => ({ mathEnableSingleDollar: false }),
  useOptionalMessageListActions: () => mocks.actions
}))
vi.mock('react-i18next', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})

describe('ChatMarkdown adapter', () => {
  beforeEach(() => {
    mocks.actions = undefined
  })

  afterEach(() => {
    vi.unstubAllGlobals()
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
    const source = 'Outside\n\n```html\n<script>const text = "Outside"</script>\n```'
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
    expect(screen.getByText('<script>const text = "Outside"</script>')).toBeVisible()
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
      expect(container.querySelector('a[href="file:///tmp/notes.md"]')).not.toBeNull()
      expect(container.querySelector('a[href*="attacker.example"]')).toBeNull()
      expect(container.querySelector('a[href="file:///"]')).toBeNull()
      expect(container.querySelector('a[href^="javascript:"]')).toBeNull()

      await user.click(screen.getByText('Local'))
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
    'uses the workspace reader in opted-in %s Markdown and keeps the surrounding text on failure',
    async (status) => {
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = () => 'blob:chart'
          static revokeObjectURL = vi.fn()
        }
      )
      const readLocalImage = vi.fn((src: string) =>
        Promise.resolve(src === '../outside.png' ? null : { data: Uint8Array.of(1, 2, 3), mimeType: 'image/png' })
      )
      mocks.actions = { readLocalImage, openPath: vi.fn() }
      const { container } = render(
        <ChatMarkdown
          renderLocalImages
          block={{
            id: 'images',
            content: [
              'Before images',
              '![chart](./chart.png)',
              '![absolute](/workspace/chart.png)',
              '![windows](C:/workspace/chart.png)',
              '![file](file:///workspace/chart.png)',
              '![escape](../outside.png)',
              '![CDN](//cdn.example.com/a.png)',
              'After images'
            ].join('\n\n'),
            status
          }}
        />
      )
      for (const alt of ['chart', 'absolute', 'windows', 'file']) {
        expect(await screen.findByAltText(alt)).toHaveAttribute('src', 'blob:chart')
      }
      expect(readLocalImage.mock.calls.flat()).toEqual([
        './chart.png',
        '/workspace/chart.png',
        'C:/workspace/chart.png',
        'file:///workspace/chart.png',
        '../outside.png'
      ])
      expect(container.querySelector('img[alt="escape"]')).toBeNull()
      expect(screen.getByRole('img', { name: 'escape' }).tagName).toBe('SPAN')
      expect(screen.getByAltText('CDN')).toHaveAttribute('src', 'https://cdn.example.com/a.png')
      expect(container).toHaveTextContent('Before images')
      expect(container).toHaveTextContent('After images')
    }
  )

  it.each([false, true])('keeps local images off by default and without a reader (reader = %s)', (hasReader) => {
    const readLocalImage = vi.fn()
    if (hasReader) mocks.actions = { readLocalImage }
    const { container } = render(
      <ChatMarkdown
        renderLocalImages={hasReader ? undefined : true}
        block={{
          id: 'local-images-off',
          content: '![relative](./chart.png) ![file](file:///workspace/chart.png)',
          status: 'success'
        }}
      />
    )
    expect(readLocalImage).not.toHaveBeenCalled()
    expect(screen.getByAltText('relative')).toHaveAttribute('src', '/chart.png')
    expect(container.querySelector('img[alt="file"]')).toBeNull()
    expect(container.innerHTML).not.toContain('file://')
  })
})
