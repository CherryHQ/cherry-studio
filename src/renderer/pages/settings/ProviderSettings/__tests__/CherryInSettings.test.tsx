import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import CherryInSettings from '../ProviderSpecific/CherryInSettings'

const mocks = vi.hoisted(() => ({ useProvider: vi.fn() }))

vi.mock('@renderer/hooks/useProvider', () => ({ useProvider: mocks.useProvider }))
vi.unmock('@cherrystudio/ui')

describe('CherryIN API address', () => {
  it.each([
    ['open.cherryin.cc', undefined],
    ['open.cherryin.net.example.com', undefined],
    ['open.cherryin.net', 0],
    ['open.cherryin.ai', 1]
  ] as const)('shows the configured hostname %s and checks only an exact preset match', async (hostname, selected) => {
    mocks.useProvider.mockReturnValue({
      provider: {
        endpointConfigs: {
          'openai-chat-completions': { adapterFamily: 'cherryin', baseUrl: `https://${hostname}/v1` }
        }
      },
      updateProvider: vi.fn()
    })
    const user = userEvent.setup()
    render(<CherryInSettings providerId="cherryin" />)

    await user.click(screen.getByRole('button', { name: hostname }))
    const options = screen.getAllByRole('menuitemradio')
    expect(options).toHaveLength(2)
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual([
      String(selected === 0),
      String(selected === 1)
    ])
  })
})
