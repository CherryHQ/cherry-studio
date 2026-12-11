import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import CherryInSettings from '../ProviderSpecific/CherryInSettings'

// The global renderer mock renders the trigger as a span and drops `aria-checked`.
vi.unmock('@cherrystudio/ui')

const useProviderMock = vi.fn()

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

function renderProvider(provider: Record<string, unknown>) {
  const updateProvider = vi.fn()
  useProviderMock.mockReturnValue({
    provider: { id: 'cherryin', ...provider },
    updateProvider
  })

  return { ...render(<CherryInSettings providerId="cherryin" />), updateProvider }
}

function renderWithBaseUrl(baseUrl: string) {
  return renderProvider({ endpointConfigs: { 'openai-chat-completions': { baseUrl } } })
}

function checkedHostOptions() {
  return screen.queryAllByRole('menuitemradio').filter((item) => item.getAttribute('aria-checked') === 'true')
}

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

    expect(updateProvider).toHaveBeenCalledExactlyOnceWith({
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://open.cherryin.ai/v1' },
        'openai-responses': { baseUrl: 'https://open.cherryin.ai/responses' },
        'anthropic-messages': { baseUrl: 'https://relay.example/v1' },
        'google-generate-content': { baseUrl: 'https://open.cherryin.cc:8443/google' }
      }
    })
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
