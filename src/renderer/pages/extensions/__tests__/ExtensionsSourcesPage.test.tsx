// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ExtensionsProvider } from '@renderer/components/extensions/ExtensionsContext'

import { ExtensionsSourcesPage } from '../ExtensionsSourcesPage'

const request = vi.hoisted(() => vi.fn())
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request }, useIpcOn: vi.fn() }))
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useQuery: () => ({ data: [], refetch: vi.fn() }),
  useDataChange: vi.fn(),
  useInvalidateCache: () => vi.fn()
}))
vi.mock('@renderer/hooks/useMcpServer', () => ({ useMcpServers: () => ({ mcpServers: [] }) }))
vi.mock('@renderer/hooks/useSkillLauncher', () => ({ useSkillLauncher: () => vi.fn() }))
vi.mock('@renderer/services/toast', () => ({ toast: { success: vi.fn() } }))
vi.mock('@renderer/components/icons/FallbackFavicon', () => ({ default: () => null }))
vi.mock('@renderer/components/resourceCatalog/dialogs/skill', () => ({ SkillMarketplaceDialog: () => null }))

const source = { id: 'feed', name: 'Team Feed', url: 'https://example.com/feed.json', kind: 'zip' }

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [])
  request.mockResolvedValue([])
})
afterEach(cleanup)

function page() {
  return (
    <ExtensionsProvider>
      <ExtensionsSourcesPage />
    </ExtensionsProvider>
  )
}

async function openDialog() {
  const user = userEvent.setup()
  const { rerender } = render(page())
  const header = screen.getByRole('button', { name: 'Add subscription source' })
  header.focus()
  await user.keyboard('{Enter}')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByRole('textbox')).toHaveFocus()
  return { user, dialog, header, rerender }
}

describe('Add subscription source focus', () => {
  it.each(['Add', 'Cancel', 'Escape', 'Close'])('opens a blank form after %s', async (action) => {
    const { user, dialog, header } = await openDialog()
    request.mockImplementation((method) => (method === 'skill.subscription.add' ? source : []))
    await user.keyboard('anthropics/claude-plugins-official')
    expect(dialog.getByRole('button', { name: 'Add' })).toBeEnabled()
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(dialog.getByRole('button', { name: action }))

    await waitFor(() => expect(header).toHaveFocus())
    await user.keyboard('{Enter}')
    const next = within(await screen.findByRole('dialog'))
    expect(next.getByRole('textbox')).toHaveValue('')
    expect(next.getByRole('button', { name: 'Add' })).toBeDisabled()
  })

  it('keeps a rejected address for correction only until the dialog closes', async () => {
    const { user, dialog, header } = await openDialog()
    request.mockRejectedValueOnce(new Error('source unavailable'))
    await user.keyboard('owner/repo{Enter}')
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(dialog.getByRole('textbox')).toHaveValue('owner/repo')
    expect(dialog.getByRole('button', { name: 'Add' })).toBeEnabled()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(header).toHaveFocus())
    await user.keyboard('{Enter}')
    const next = within(await screen.findByRole('dialog'))
    expect(next.queryByRole('alert')).not.toBeInTheDocument()
    expect(next.getByRole('textbox')).toHaveValue('')
  })

  it.each(['Escape', 'Cancel', 'Close'])(
    'returns to the header on %s and continues to built-in registries',
    async (action) => {
      const { user, dialog, header } = await openDialog()
      if (action === 'Escape') await user.keyboard('{Escape}')
      else await user.click(dialog.getByRole('button', { name: action }))
      await waitFor(() => expect(header).toHaveFocus())
      await user.tab()
      expect(screen.getByRole('button', { name: 'Cherry Studio Curated' })).toHaveFocus()
    }
  )

  it.each(['before', 'after'])('focuses the header when sources update %s close', async (timing) => {
    const { user, dialog, header, rerender } = await openDialog()
    const publish = () => {
      MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [source])
      rerender(page())
      expect(screen.getByText('Team Feed')).toBeInTheDocument()
    }
    const pending = Promise.withResolvers<typeof source>()
    request.mockImplementation((method) => (method === 'skill.subscription.add' ? pending.promise : []))
    await user.keyboard('anthropics/claude-plugins-official{Enter}')
    expect(dialog.getByRole('textbox')).toBeDisabled()
    if (timing === 'before') publish()
    await act(async () => pending.resolve(source))
    await waitFor(() => expect(header).toHaveFocus())
    if (timing === 'after') publish()
    expect(header).toHaveFocus()
  })
})
