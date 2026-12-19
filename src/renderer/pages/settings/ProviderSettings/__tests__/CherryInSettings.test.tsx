import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import i18n from '@renderer/i18n/resolver'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'

import CherryInSettings from '../ProviderSpecific/CherryInSettings'

// The global renderer mock renders the trigger as a span and drops `aria-checked`.
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

const useProviderMock = vi.fn()

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

function renderProvider(provider: Record<string, unknown>) {
  const updateProvider = vi.fn()
  const snapshot = { id: 'cherryin', ...provider }
  useProviderMock.mockReturnValue({ provider: snapshot, updateProvider })
  MockDataApiUtils.setCustomResponse('/providers/cherryin', 'GET', snapshot)

  return {
    ...render(
      <>
        <CherryInSettings providerId="cherryin" />
        <PopupHost />
      </>
    ),
    updateProvider
  }
}

function renderWithBaseUrl(baseUrl: string) {
  return renderProvider({ endpointConfigs: { 'openai-chat-completions': { baseUrl } } })
}

function checkedHostOptions() {
  return screen.queryAllByRole('menuitemradio').filter((item) => item.getAttribute('aria-checked') === 'true')
}

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) popupService.settle(entry.instanceId, false)
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
  MockDataApiUtils.resetMocks()
})

describe('CherryInSettings', () => {
  it('switches co-hosted endpoints while keeping independently configured origins', async () => {
    const user = userEvent.setup()
    const { updateProvider } = renderProvider({
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://open.cherryin.cc/v1' },
        'openai-responses': { baseUrl: 'https://open.cherryin.cc/responses' },
        'anthropic-messages': { baseUrl: 'https://relay.example/v1' },
        'google-generate-content': { baseUrl: 'https://open.cherryin.cc:8443/google' }
      }
    })

    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitemradio', { name: /open\.cherryin\.ai/ }))

    expect(updateProvider).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('https://open.cherryin.cc → https://open.cherryin.ai')).toBeInTheDocument()
    expect(within(dialog).getByText('openai-chat-completions')).toBeInTheDocument()
    expect(within(dialog).getByText('openai-responses')).toBeInTheDocument()
    expect(within(dialog).queryByText('anthropic-messages')).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.confirm') }))

    await waitFor(() => expect(updateProvider).toHaveBeenCalledTimes(1))
    expect(updateProvider).toHaveBeenCalledExactlyOnceWith({
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://open.cherryin.ai/v1' },
        'openai-responses': { baseUrl: 'https://open.cherryin.ai/responses' },
        'anthropic-messages': { baseUrl: 'https://relay.example/v1' },
        'google-generate-content': { baseUrl: 'https://open.cherryin.cc:8443/google' }
      }
    })
  })

  it('keeps the original host when the confirmation is canceled', async () => {
    const user = userEvent.setup()
    const { updateProvider } = renderWithBaseUrl('https://open.cherryin.cc')

    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitemradio', { name: /open\.cherryin\.ai/ }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }))

    expect(updateProvider).not.toHaveBeenCalled()
  })

  it.each(['endpoint URL', 'default endpoint'])('rejects confirmation after the %s changes', async (changed) => {
    const user = userEvent.setup()
    const { updateProvider } = renderWithBaseUrl('https://open.cherryin.cc')

    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitemradio', { name: /open\.cherryin\.ai/ }))
    const dialog = await screen.findByRole('dialog')
    MockDataApiUtils.setCustomResponse('/providers/cherryin', 'GET', {
      id: 'cherryin',
      endpointConfigs: {
        'openai-chat-completions': {
          baseUrl: changed === 'endpoint URL' ? 'https://proxy.example' : 'https://open.cherryin.cc'
        }
      },
      ...(changed === 'default endpoint' && { defaultChatEndpoint: 'openai-responses' })
    })
    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.confirm') }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({ description: i18n.t('settings.provider.save_failed') })
      )
    )
    expect(dialog).toBeInTheDocument()
    expect(updateProvider).not.toHaveBeenCalled()
  })

  it.each([undefined, 'invalid-url'])('leaves other endpoints alone when the primary URL is %s', async (baseUrl) => {
    const user = userEvent.setup()
    const { updateProvider } = renderProvider({
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'openai-chat-completions': { baseUrl },
        'anthropic-messages': { baseUrl: 'https://relay.example/v1' }
      }
    })

    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitemradio', { name: /open\.cherryin\.ai/ }))

    expect(updateProvider).not.toHaveBeenCalled()
  })

  it('shows a stored custom host instead of marking the first preset', async () => {
    const user = userEvent.setup()
    renderWithBaseUrl('https://open.cherryin.cc')

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('open.cherryin.cc')

    await user.click(trigger)

    expect(await screen.findAllByRole('menuitemradio')).toHaveLength(2)
    expect(checkedHostOptions()).toHaveLength(0)
  })

  it('shows the stored host when it matches a preset', async () => {
    const user = userEvent.setup()
    renderWithBaseUrl('https://open.cherryin.ai')

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('open.cherryin.ai')

    await user.click(trigger)

    const checked = checkedHostOptions()
    expect(checked).toHaveLength(1)
    expect(checked[0]).toHaveTextContent('open.cherryin.ai')
  })

  it('does not mark a preset when the stored host only ends with it', async () => {
    const user = userEvent.setup()
    renderWithBaseUrl('https://api.open.cherryin.net')

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('api.open.cherryin.net')

    await user.click(trigger)

    expect(await screen.findAllByRole('menuitemradio')).toHaveLength(2)
    expect(checkedHostOptions()).toHaveLength(0)
  })

  // Registry merge order is not stable, so a non-default endpoint can be stored
  // ahead of the default one. The label must follow the provider's primary
  // endpoint, not whichever entry happens to come first.
  it('reads the primary endpoint host when a non-default endpoint is listed first', async () => {
    const user = userEvent.setup()
    renderProvider({
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: {
        'anthropic-messages': { baseUrl: 'https://open.cherryin.cc' },
        'openai-chat-completions': { baseUrl: 'https://open.cherryin.net' }
      }
    })

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('open.cherryin.net')

    await user.click(trigger)

    const checked = checkedHostOptions()
    expect(checked).toHaveLength(1)
    expect(checked[0]).toHaveTextContent('open.cherryin.net')
  })

  it('follows defaultChatEndpoint when it is not the highest-priority endpoint', async () => {
    const user = userEvent.setup()
    renderProvider({
      defaultChatEndpoint: 'anthropic-messages',
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://open.cherryin.net' },
        'anthropic-messages': { baseUrl: 'https://open.cherryin.cc' }
      }
    })

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('open.cherryin.cc')

    await user.click(trigger)

    expect(await screen.findAllByRole('menuitemradio')).toHaveLength(2)
    expect(checkedHostOptions()).toHaveLength(0)
  })
})
