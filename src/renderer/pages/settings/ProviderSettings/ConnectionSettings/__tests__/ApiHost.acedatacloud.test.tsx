import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { mockUseMutation, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import type { UpdateProviderDto } from '@shared/data/api/schemas/providers'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import ApiHost from '../ApiHost'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('../ProviderCustomHeaderDrawer', () => ({ default: () => null }))

const defaultEndpoints = {
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.acedata.cloud/v1' },
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.acedata.cloud/v1' },
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.acedata.cloud' }
}

describe('Ace Data Cloud connection settings', () => {
  let savedProvider: Provider
  const patch = vi.fn(async ({ body }: { body?: UpdateProviderDto } = {}) => {
    savedProvider = { ...savedProvider, endpointConfigs: body?.endpointConfigs ?? savedProvider.endpointConfigs }
    return savedProvider
  })

  beforeEach(async () => {
    await i18n.changeLanguage('en-us')
    patch.mockClear()
    savedProvider = {
      id: 'acedatacloud',
      name: 'Ace Data Cloud',
      endpointConfigs: { ...defaultEndpoints },
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      reportsActualCost: false,
      apiKeys: [],
      authType: 'api-key',
      settings: {},
      isEnabled: true
    }
    mockUseQuery.mockImplementation((path) => ({
      data: (path === '/providers/:providerId'
        ? savedProvider
        : path === '/providers/:providerId/preset'
          ? { endpointConfigs: defaultEndpoints }
          : null) as never,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn(),
      mutate: vi.fn()
    }))
    mockUseMutation.mockReturnValue({ trigger: patch, isLoading: false, error: undefined })
    mockDataApiService.get.mockImplementation(async () => savedProvider as never)
  })

  it('keeps the preset address behind optional advanced settings without changing the connection', async () => {
    const user = userEvent.setup()
    render(<ApiHost providerId="acedatacloud" />)

    const advanced = screen.getByRole('button', { name: 'Advanced Settings' })
    expect(advanced).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('textbox', { name: 'API Host' })).not.toBeInTheDocument()

    await user.click(advanced)
    expect(screen.getByRole('textbox', { name: 'API Host' })).toHaveValue('https://api.acedata.cloud/v1')
    await user.click(advanced)
    expect(advanced).toHaveAttribute('aria-expanded', 'false')
    expect(patch).not.toHaveBeenCalled()
  })

  it('preserves a cloned preset proxy, saves edits, and restores the primary default on explicit reset', async () => {
    const user = userEvent.setup()
    savedProvider = {
      ...savedProvider,
      id: 'my-ace',
      presetProviderId: 'acedatacloud',
      endpointConfigs: {
        ...defaultEndpoints,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://proxy.example.com/v1' }
      }
    }
    const view = render(<ApiHost providerId="my-ace" />)
    await user.click(screen.getByRole('button', { name: 'Advanced Settings' }))
    const host = screen.getByRole('textbox', { name: 'API Host' })
    expect(host).toHaveValue('https://proxy.example.com/v1')

    await user.clear(host)
    await user.type(host, 'https://new-proxy.example.com/v1')
    await user.tab()
    await waitFor(() =>
      expect(savedProvider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl).toBe(
        'https://new-proxy.example.com/v1'
      )
    )
    view.unmount()

    render(<ApiHost providerId="my-ace" />)
    await user.click(screen.getByRole('button', { name: 'Advanced Settings' }))
    expect(screen.getByRole('textbox', { name: 'API Host' })).toHaveValue('https://new-proxy.example.com/v1')

    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await act(async () => {
      await vi.mocked(ConfirmActionPopup.show).mock.calls.at(-1)?.[0].action()
    })
    expect(screen.getByRole('textbox', { name: 'API Host' })).toHaveValue('https://api.acedata.cloud/v1')
    expect(savedProvider.endpointConfigs).toEqual(defaultEndpoints)
  })

  it('keeps the existing direct API host field for other providers', () => {
    savedProvider = {
      ...savedProvider,
      id: 'openai',
      name: 'OpenAI',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com' } }
    }
    render(<ApiHost providerId="openai" />)

    expect(screen.getByRole('textbox', { name: 'API Host' })).toHaveValue('https://api.openai.com')
    expect(screen.queryByRole('button', { name: 'Advanced Settings' })).not.toBeInTheDocument()
  })
})
