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

async function openDialog(from: 'header' | 'empty') {
  const user = userEvent.setup()
  const { rerender } = render(page())
  const [header, empty] = screen.getAllByRole('button', { name: 'Add subscription source' })
  const trigger = from === 'header' ? header : empty
  trigger.focus()
  await user.keyboard('{Enter}')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByRole('textbox')).toHaveFocus()
  return { user, dialog, trigger, header, empty, rerender }
}

describe('Add subscription source focus', () => {
  it.each(['Add', 'Cancel', 'Escape', 'Close'])('opens a blank form after %s', async (action) => {
    const { user, dialog, header } = await openDialog('header')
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
    const { user, dialog, header } = await openDialog('header')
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

  it.each([
    ['header', 'Escape'],
    ['header', 'Cancel'],
    ['header', 'Close'],
    ['empty', 'Escape'],
    ['empty', 'Cancel']
  ] as const)('returns to the %s action on %s and continues in tab order', async (from, action) => {
    const { user, dialog, trigger, empty } = await openDialog(from)
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(dialog.getByRole('button', { name: action }))
    await waitFor(() => expect(trigger).toHaveFocus())
    await user.tab()
    expect(from === 'header' ? empty : screen.getByRole('button', { name: 'Cherry Studio Curated' })).toHaveFocus()
  })

  it.each([
    ['header', 'before'],
    ['empty', 'before'],
    ['empty', 'after']
  ] as const)('focuses the header after adding from %s when sources update %s close', async (from, timing) => {
    const { user, dialog, header, empty, rerender } = await openDialog(from)
    const publish = () => {
      MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [source])
      rerender(page())
      expect(empty).not.toBeInTheDocument()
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
