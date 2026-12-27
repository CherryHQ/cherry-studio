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
  useProviderMock.mockReturnValue({
    provider: { id: 'cherryin', ...provider },
    updateProvider: vi.fn()
  })

  return render(<CherryInSettings providerId="cherryin" />)
}

function renderWithBaseUrl(baseUrl: string) {
  return renderProvider({ endpointConfigs: { 'openai-chat-completions': { baseUrl } } })
}

function checkedHostOptions() {
  return screen.queryAllByRole('menuitemradio').filter((item) => item.getAttribute('aria-checked') === 'true')
}

describe('CherryInSettings', () => {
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
