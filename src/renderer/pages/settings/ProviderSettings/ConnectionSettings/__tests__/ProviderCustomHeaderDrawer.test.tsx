import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

const useProviderMock = vi.fn()
const updateProviderMock = vi.fn()
const syncProviderModelsMock = vi.fn()

vi.mock('@cherrystudio/ui', async () => {
  const React = require('react')
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')

  return {
    HelpTooltip: MockCherrystudioUI.HelpTooltip,
    Badge: ({ children, ...props }: any) => React.createElement('span', props, children),
    Button: ({ children, onClick, ...props }: any) =>
      React.createElement('button', { ...props, onClick, type: props.type ?? 'button' }, children),
    InputGroup: ({ children, ...props }: any) => React.createElement('div', props, children),
    InputGroupInput: (props: any) => React.createElement('input', props),
    Label: ({ children, ...props }: any) => React.createElement('label', props, children),
    DropdownMenu: ({ children }: any) => React.createElement('div', null, children),
    DropdownMenuContent: ({ children }: any) => React.createElement('div', { role: 'menu' }, children),
    DropdownMenuItem: ({ children, onSelect }: any) =>
      React.createElement('button', { onClick: onSelect, role: 'menuitem', type: 'button' }, children),
    DropdownMenuTrigger: ({ children }: any) => children,
    Tooltip: ({ children }: any) => children
  }
})

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

vi.mock('../../components/ProviderImageEndpointFields', () => ({
  ProviderImageEndpointFields: () => null
}))

vi.mock('../../hooks/useProviderModelSync', () => ({
  useProviderModelSync: () => ({ syncProviderModels: syncProviderModelsMock })
}))

vi.mock('../../primitives/ProviderActions', () => ({
  default: ({ children }: any) => <div>{children}</div>
}))

vi.mock('../../primitives/ProviderSettingsDrawer', () => ({
  default: ({ children, footer, open, title }: any) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
        {footer}
      </div>
    ) : null
}))

vi.mock('../../primitives/ProviderSettingsPrimitives', () => ({
  customHeaderDrawerClasses: {
    addRowButton: '',
    bodyScroll: '',
    headerList: '',
    headerRow: '',
    removeIconButton: ''
  },
  drawerClasses: { footer: '' },
  fieldClasses: { iconButton: '', input: '', inputGroup: '' }
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'key' in params ? `${key} ${String(params.key)}` : key
  })
}))

import ProviderCustomHeaderDrawer from '../ProviderCustomHeaderDrawer'

describe('ProviderCustomHeaderDrawer', () => {
  const provider = {
    id: 'custom-provider',
    name: 'Custom Provider',
    authType: 'api-key',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.example.com' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://anthropic.example.com' }
    },
    settings: {}
  } as any

  beforeEach(() => {
    vi.clearAllMocks()
    updateProviderMock.mockResolvedValue(undefined)
    syncProviderModelsMock.mockResolvedValue([])
    useProviderMock.mockReturnValue({ provider, updateProvider: updateProviderMock })
  })

  it.each(['https://openai.example.com', 'https://anthropic.example.com'])(
    'keeps the drawer open without saving when replacing %s with a spaced hostname',
    async (previousUrl) => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

      const input = screen.getByDisplayValue(previousUrl)
      await user.clear(input)
      await user.type(input, 'https://example .com/v1')
      await user.click(screen.getByRole('button', { name: 'common.save' }))

      expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')
      expect(toast.success).not.toHaveBeenCalled()
      expect(updateProviderMock).not.toHaveBeenCalled()
      expect(syncProviderModelsMock).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    }
  )

  it('shows the default host instead of offering to promote a cleared secondary endpoint', async () => {
    const user = userEvent.setup()
    const secondary = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    const current = {
      ...provider,
      endpointConfigs: {
        ...provider.endpointConfigs,
        [secondary]: { adapterFamily: 'anthropic', baseUrl: 'https://anthropic.example.com' }
      }
    }
    useProviderMock.mockReturnValue({ provider: current, updateProvider: updateProviderMock })
    const props = { providerId: current.id, onClose: vi.fn() }
    const { rerender } = render(<ProviderCustomHeaderDrawer {...props} open />)
    const setDefault = { name: 'settings.provider.create_custom.endpoint_fields.set_default_chat' }
    const input = screen.getByDisplayValue('https://anthropic.example.com')
    await user.clear(input)
    expect(screen.queryByRole('button', setDefault)).not.toBeInTheDocument()
    expect(input.getAttribute('placeholder')).toContain('https://openai.example.com')
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    const patch = updateProviderMock.mock.calls[0][0]
    expect(patch.defaultChatEndpoint).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    expect(patch.endpointConfigs[secondary]).toEqual({ adapterFamily: 'anthropic' })
    rerender(<ProviderCustomHeaderDrawer {...props} open={false} />)
    useProviderMock.mockReturnValue({ provider: { ...current, ...patch }, updateProvider: updateProviderMock })
    rerender(<ProviderCustomHeaderDrawer {...props} open />)
    expect(screen.queryByRole('button', setDefault)).not.toBeInTheDocument()
    const reopened = screen.getByPlaceholderText(/openai.example.com/)
    expect(reopened).toHaveValue('')
    await user.type(reopened, 'https://restored.example.com')
    await user.click(screen.getByRole('button', setDefault))
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateProviderMock.mock.calls[1][0].defaultChatEndpoint).toBe(secondary)
  })

  it('allows a configured account-managed endpoint without a user-entered host', () => {
    useProviderMock.mockReturnValue({
      provider: {
        ...provider,
        authType: 'iam-gcp',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {},
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {}
        }
      },
      updateProvider: updateProviderMock
    })
    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={vi.fn()} />)
    expect(
      screen.getByRole('button', { name: 'settings.provider.create_custom.endpoint_fields.set_default_chat' })
    ).toBeEnabled()
  })

  it('persists a configured endpoint as the provider default', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

    expect(screen.getByText('settings.provider.create_custom.endpoint_fields.default_chat')).toBeInTheDocument()

    await user.click(
      screen.getByRole('button', {
        name: 'settings.provider.create_custom.endpoint_fields.set_default_chat'
      })
    )
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateProviderMock).toHaveBeenCalledWith({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        providerSettings: { extraHeaders: {} }
      })
    })
    expect(syncProviderModelsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('saves an image-only provider without recording its image endpoint as the chat default', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    // ComfyUI declares one endpoint and it is an image one, so the drawer's
    // primary slot is validated through the image draft — the text drafts stay
    // empty by construction (`resolveEndpointTypes` keeps image endpoints out).
    const comfyui = {
      id: 'comfyui',
      name: 'ComfyUI',
      authOptional: true,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { adapterFamily: 'comfyui', baseUrl: 'http://localhost:8188' }
      },
      settings: {}
    } as any
    useProviderMock.mockReturnValue({ provider: comfyui, updateProvider: updateProviderMock })

    render(<ProviderCustomHeaderDrawer providerId={comfyui.id} open onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => expect(updateProviderMock).toHaveBeenCalledTimes(1))
    const payload = updateProviderMock.mock.calls[0][0]
    expect(payload.endpointConfigs).toEqual(comfyui.endpointConfigs)
    expect(payload.defaultChatEndpoint).toBeUndefined()
    expect(payload.providerSettings).toEqual({ extraHeaders: {} })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('persists clearing the last header as an explicit null merge-patch key', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    useProviderMock.mockReturnValue({
      provider: {
        ...provider,
        settings: { extraHeaders: { 'X-Only': 'a' } }
      },
      updateProvider: updateProviderMock
    })

    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: 'settings.provider.delete.header X-Only' }))
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateProviderMock).toHaveBeenCalledWith({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { extraHeaders: { 'X-Only': null } }
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps surviving headers alongside the nulled key when deleting one of several', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    useProviderMock.mockReturnValue({
      provider: {
        ...provider,
        settings: { extraHeaders: { 'X-Keep': 'a', 'X-Remove': 'b' } }
      },
      updateProvider: updateProviderMock
    })

    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: 'settings.provider.delete.header X-Remove' }))
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateProviderMock).toHaveBeenCalledWith({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { extraHeaders: { 'X-Keep': 'a', 'X-Remove': null } }
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('deletes a header named after an Object.prototype member', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    useProviderMock.mockReturnValue({
      provider: {
        ...provider,
        settings: { extraHeaders: { toString: 'a' } }
      },
      updateProvider: updateProviderMock
    })

    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: 'settings.provider.delete.header toString' }))
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateProviderMock).toHaveBeenCalledWith({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { extraHeaders: { toString: null } }
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('persists JSON-mode clearing of all headers as explicit null merge-patch keys', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    useProviderMock.mockReturnValue({
      provider: {
        ...provider,
        settings: { extraHeaders: { 'X-Only': 'a' } }
      },
      updateProvider: updateProviderMock
    })

    render(<ProviderCustomHeaderDrawer providerId={provider.id} open onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: 'settings.provider.copilot.toggle_headers_editor_json' }))
    const textarea = screen.getByLabelText('settings.provider.copilot.custom_headers')
    await user.clear(textarea)
    await user.type(textarea, '{{}')
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateProviderMock).toHaveBeenCalledWith({
        endpointConfigs: provider.endpointConfigs,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { extraHeaders: { 'X-Only': null } }
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
