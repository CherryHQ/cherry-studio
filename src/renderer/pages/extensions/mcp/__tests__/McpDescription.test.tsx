import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import McpDescription from '../McpDescription'

const mocks = vi.hoisted(() => ({
  npxFinder: vi.fn(),
  renderMarkdown: vi.fn()
}))

vi.mock('npx-scope-finder', () => ({ npxFinder: mocks.npxFinder }))
vi.mock('@renderer/hooks/useCodeStyle', () => ({ useCodeStyle: () => ({ renderMarkdown: mocks.renderMarkdown }) }))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  const t = (key: string) => key
  return { ...actual, useTranslation: () => ({ t }) }
})

describe('McpDescription', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('falls back to the no-description text when the package lookup fails', async () => {
    mocks.npxFinder.mockRejectedValue(new Error('registry offline'))
    mocks.renderMarkdown.mockImplementation(async (text: string) => `<p>${text}</p>`)

    render(<McpDescription searchKey="@scope/server" />)

    expect(await screen.findByText('settings.mcp.noDescriptionAvailable')).toBeInTheDocument()
  })

  it('keeps the spinner until the README has finished rendering', async () => {
    let finishRender: (html: string) => void = () => {}
    mocks.npxFinder.mockResolvedValue([{ original: { readme: '# Server' } }])
    mocks.renderMarkdown.mockReturnValue(new Promise<string>((resolve) => (finishRender = resolve)))

    render(<McpDescription searchKey="@scope/server" />)

    await waitFor(() => expect(mocks.renderMarkdown).toHaveBeenCalledWith('# Server'))
    expect(screen.getByText('common.loading')).toBeInTheDocument()

    await act(async () => finishRender('<h1>Server</h1>'))

    expect(screen.getByRole('heading', { name: 'Server' })).toBeInTheDocument()
    expect(screen.queryByText('common.loading')).not.toBeInTheDocument()
  })
})
