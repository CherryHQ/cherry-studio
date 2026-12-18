import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { MarkdownImageRenderer } from '@renderer/components/markdown/MarkdownRenderers'

import manifest from '../../../../../../../resources/builtin-agents/cherry-assistant/product-manifest.json'
import { NavigateToolInline } from '../NavigateTool'

const navigateToRoute = vi.fn()
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ navigateToRoute })
}))

const id = '9cc7469d-1234-4567-89ab-cdef01234567'

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

describe('NavigateToolInline', () => {
  it.each(['Voice badge', '/settings/voice', ''])('keeps an image-only label with alt "%s"', (alt) => {
    render(
      <NavigateToolInline input={{ path: '/settings/voice' }}>
        <img src="badge.png" alt={alt} />
      </NavigateToolInline>
    )
    expect(screen.getByAltText(alt)).toHaveAttribute('src', 'badge.png')
    expect(screen.getByRole('button')).toHaveAccessibleName(alt ? `🎙️ ${alt}` : 'Voice')
  })

  it('keeps a wrapped Markdown image and navigates without opening its preview', async () => {
    const input = { path: '/settings/voice', query: { tab: 'tts' } }
    render(
      <NavigateToolInline input={input}>
        <em>
          <MarkdownImageRenderer src="https://example.com/badge.png" alt="Wrapped" />
        </em>
      </NavigateToolInline>
    )
    await userEvent.click(screen.getByRole('img', { name: 'Wrapped' }))
    expect(navigateToRoute).toHaveBeenCalledWith(input)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('uses the author alt text when a Markdown image has no source', () => {
    render(
      <NavigateToolInline input={{ path: '/settings/voice' }}>
        <MarkdownImageRenderer src="" alt="Author alt" />
      </NavigateToolInline>
    )
    expect(screen.getByRole('button')).toHaveTextContent('Author alt')
  })

  it.each([
    [`/settings/scheduled-tasks/${id}`, '⏰ Scheduled Tasks'],
    [`/settings/plugins/${id}`, '🧩 Plugins'],
    ['/settings/prompts', '⚡ Prompts'],
    ['/settings/local-agents', '💻 Agents'],
    ['/settings/file-processing', '📄 Doc Parsing'],
    ['/app/local-agents?id=codex', '💻 Agents'],
    ['/settings/provider?id=p1', '🔑 Model Provider'],
    ['/settings/mcp/settings/srv-1', '⚙️ System'],
    [`/unknown/${id}`, '📍 Open']
  ])('labels %s without exposing the destination', (path, name) => {
    render(<NavigateToolInline input={{ path }} />)
    expect(screen.getByRole('button')).toHaveAccessibleName(name)
  })

  it('shows a localized page name for every Cherry Assistant route', () => {
    const paths = manifest.routes.all.map((route) => route.replace(/\$\w*/g, id))
    render(paths.map((path) => <NavigateToolInline key={path} input={{ path }} />))

    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(paths.length)
    for (const button of buttons) {
      expect(button).toHaveTextContent(/[A-Za-z]/)
      expect(button).not.toHaveTextContent(/[/$.]|📍/)
      expect(button).not.toHaveTextContent(id)
    }
  })
})
