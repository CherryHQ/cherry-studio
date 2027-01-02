import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { ProviderList } from '../ProviderList'

const reorderSpy = vi.fn()
const useProvidersMock = vi.fn()
const useProviderActionsMock = vi.fn()
const useModelsMock = vi.fn()
const useReorderMock = vi.fn()
const useOvmsSupportMock = vi.fn()
const deleteProviderMock = vi.fn()
const scrollIntoViewMock = vi.fn()
const { providerEditorDrawerSpy, providerEditorModuleState } = vi.hoisted(() => ({
  providerEditorDrawerSpy: vi.fn(),
  providerEditorModuleState: { loaded: false }
}))
let providerItemRects: Record<string, { bottom: number; top: number }> = {}
let scrollerRect = { bottom: 100, top: 0 }

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUiModule>()

  return {
    ...actual,
    ScrollArea: ({ viewportProps, ...props }: ComponentProps<typeof CherryUiModule.ScrollArea>) => (
      <actual.ScrollArea
        {...props}
        viewportProps={{
          ...viewportProps,
          'data-testid': 'provider-list-scrollbar',
          ref: (element) => {
            if (element) {
              element.getBoundingClientRect = () =>
                ({
                  bottom: scrollerRect.bottom,
                  top: scrollerRect.top
                }) as DOMRect
            }
            if (typeof viewportProps?.ref === 'function') viewportProps.ref(element)
          }
        }}
      />
    ),
    ReorderableList: ({ visibleItems, renderItem, onReorder, onReorderError }: any) => (
      <div data-provider-list-scroller>
        {visibleItems.map((item: any, index: number) => (
          <div key={item.id}>{renderItem(item, index, { dragging: false })}</div>
        ))}
        <button
          type="button"
          onClick={() => {
            void Promise.resolve(onReorder([...visibleItems].reverse())).catch(onReorderError)
          }}>
          trigger-reorder
        </button>
      </div>
    )
  }
})

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: (...args: any[]) => useProvidersMock(...args),
  useProviderActions: (...args: any[]) => useProviderActionsMock(...args)
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: any[]) => useModelsMock(...args)
}))

vi.mock('@data/hooks/useReorder', () => ({
  useReorder: (...args: any[]) => useReorderMock(...args)
}))

vi.mock('../hooks/useOvmsSupport', () => ({
  useOvmsSupport: (...args: any[]) => useOvmsSupportMock(...args)
}))

vi.mock('../ProviderList/useProviderDelete', () => ({
  useProviderDelete: () => ({
    deleteProvider: deleteProviderMock
  })
}))

vi.mock('../ProviderList/ProviderListItemWithContextMenu', () => ({
  default: ({ provider, selected, onSelect, onDelete, onDuplicate, showManagementActions, onSetListItemRef }: any) => (
    <div
      data-testid={`provider-list-item-${provider.id}`}
      data-selected={selected ? 'true' : 'false'}
      ref={(element) => {
        if (element) {
          element.scrollIntoView = scrollIntoViewMock
          element.getBoundingClientRect = () => {
            const rect = providerItemRects[provider.id] ?? { bottom: 40, top: 20 }
            return {
              bottom: rect.bottom,
              top: rect.top
            } as DOMRect
          }
        }

        onSetListItemRef(provider.id, element)
      }}>
      <button type="button" onClick={onSelect}>
        {provider.name}
      </button>
      <button type="button" data-testid={`provider-list-delete-${provider.id}`} onClick={onDelete}>
        delete
      </button>
      <span data-testid={`provider-list-manage-${provider.id}`}>{showManagementActions ? 'true' : 'false'}</span>
      <span data-testid={`provider-list-duplicate-${provider.id}`}>{onDuplicate ? 'true' : 'false'}</span>
    </div>
  )
}))

vi.mock('../ProviderList/ProviderEditorDrawer', () => {
  providerEditorModuleState.loaded = true

  return {
    default: (props: any) => {
      providerEditorDrawerSpy(props)
      return (
        <div data-testid="provider-editor-drawer" data-open={props.open ? 'true' : 'false'}>
          <button type="button" onClick={props.onClose}>
            close-provider-editor
          </button>
        </div>
      )
    }
  }
})

// The confirm-and-run dialog itself is covered by its own unit test; here we just let it run
// the gated action (as if the user confirmed) and assert the delete flow.
const { confirmActionShow } = vi.hoisted(() => ({
  confirmActionShow: vi.fn(async (options?: { action?: () => unknown }) => {
    await options?.action?.()
    return true
  })
}))
vi.mock('@renderer/components/popups/ConfirmActionPopup', () => ({ default: { show: confirmActionShow } }))

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequest }, useIpcOn: vi.fn() }))

describe('ProviderList', () => {
  const providers = [
    {
      id: 'openai',
      name: 'OpenAI',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com/v1' }
      },
      isEnabled: true
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
      },
      // The sidebar now defaults to the `all` filter.
      isEnabled: true
    }
  ] as any

  beforeEach(() => {
    vi.clearAllMocks()
    MockUseCacheUtils.resetMocks()
    reorderSpy.mockClear()
    useProvidersMock.mockReturnValue({
      providers,
      createProvider: vi.fn()
    })
    useProviderActionsMock.mockReturnValue({
      updateProviderById: vi.fn(),
      deleteProviderById: vi.fn()
    })
    useReorderMock.mockReturnValue({
      applyReorderedList: reorderSpy
    })
    useOvmsSupportMock.mockReturnValue({ isSupported: true })
    useModelsMock.mockReturnValue({ models: [] })
    deleteProviderMock.mockResolvedValue(undefined)
    providerItemRects = {}
    scrollerRect = { bottom: 100, top: 0 }
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      value: (callback: FrameRequestCallback) => {
        callback(0)
        return 1
      }
    })
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      value: vi.fn()
    })
    ipcRequest.mockImplementation((route: string) =>
      route === 'app.get_info' ? Promise.resolve({ appDataPath: '' }) : Promise.resolve(undefined)
    )
  })

  it('shows the local provider when a chat model is installed and hides it after the last removal', () => {
    useProvidersMock.mockReturnValue({
      providers: [{ id: 'local-llm', presetProviderId: 'local-llm', name: 'Local Models', isEnabled: true }]
    })
    const view = render(<ProviderList onSelectProvider={vi.fn()} />)
    expect(screen.queryByText('Local Models')).not.toBeInTheDocument()
    view.rerender(<ProviderList hasInstalledLocalModels onSelectProvider={vi.fn()} />)
    expect(screen.getByText('Local Models')).toBeInTheDocument()
    view.rerender(<ProviderList onSelectProvider={vi.fn()} />)
    expect(screen.queryByText('Local Models')).not.toBeInTheDocument()
  })

  it('loads the provider editor only when the user opens it', async () => {
    const user = userEvent.setup()

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(providerEditorModuleState.loaded).toBe(false)

    await user.click(screen.getByRole('button', { name: '添加服务商' }))

    expect(await screen.findByTestId('provider-editor-drawer')).toHaveAttribute('data-open', 'true')
    expect(providerEditorModuleState.loaded).toBe(true)

    await user.click(screen.getByRole('button', { name: 'close-provider-editor' }))

    expect(screen.getByTestId('provider-editor-drawer')).toHaveAttribute('data-open', 'false')
  })

  it('keeps providers sharing a preset independently selectable in saved order', async () => {
    const user = userEvent.setup()
    const onSelectProvider = vi.fn()
    const first = { ...providers[0], presetProviderId: 'openai' }
    useProvidersMock.mockReturnValue({ providers: [first, providers[1], { ...first, id: 'second', name: 'OpenAI 2' }] })

    render(<ProviderList selectedProviderId="anthropic" onSelectProvider={onSelectProvider} />)

    const rows = screen.getAllByRole('button', { name: /^(OpenAI( 2)?|Anthropic)$/ })
    expect(rows.map((row) => row.textContent)).toEqual(['OpenAI', 'Anthropic', 'OpenAI 2'])
    for (const row of rows) await user.click(row)
    expect(onSelectProvider.mock.calls).toEqual([['openai'], ['anthropic'], ['second']])
  })

  it('filters providers by search text and forwards selection', () => {
    const onSelectProvider = vi.fn()

    render(<ProviderList selectedProviderId="openai" onSelectProvider={onSelectProvider} />)

    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByTestId('provider-list-item-openai')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('provider-list-item-anthropic')).toHaveAttribute('data-selected', 'false')

    const search = screen.getByRole('textbox', { name: '搜索模型平台...' })
    expect(search).toHaveAttribute('placeholder', '搜索')
    fireEvent.change(search, { target: { value: 'anth' } })

    expect(screen.queryByText('OpenAI')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Anthropic'))
    expect(onSelectProvider).toHaveBeenCalledWith('anthropic')
  })

  it('offers only safe canonical preset sources to the custom provider editor', async () => {
    const user = userEvent.setup()
    const canonicalOpenAI = {
      ...providers[0],
      presetProviderId: 'openai',
      authType: 'api-key'
    }
    const canonicalNewApi = {
      id: 'new-api',
      name: 'New API',
      presetProviderId: 'new-api',
      authType: 'api-key',
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://localhost:3000' }
      }
    }
    useProvidersMock.mockReturnValue({
      providers: [
        canonicalOpenAI,
        canonicalNewApi,
        { ...canonicalOpenAI, id: 'openai-work' },
        {
          ...providers[1],
          id: 'claude-code',
          presetProviderId: 'claude-code',
          authType: 'api-key',
          authMethods: ['external-cli']
        }
      ],
      createProvider: vi.fn()
    })

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '添加服务商' }))

    await waitFor(() => {
      expect(providerEditorDrawerSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          presetSources: [canonicalOpenAI, canonicalNewApi],
          onSelectPreset: expect.any(Function)
        })
      )
    })
  })

  it('triggers add and reorder actions', async () => {
    const reorderableProviders = [
      { ...providers[0], isEnabled: true },
      { ...providers[1], isEnabled: true }
    ]

    useProvidersMock.mockReturnValue({
      providers: reorderableProviders,
      createProvider: vi.fn()
    })

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(screen.queryByTestId('provider-editor-drawer')).not.toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /添加/i })[0])
    expect(await screen.findByTestId('provider-editor-drawer')).toHaveAttribute('data-open', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'trigger-reorder' }))
    expect(reorderSpy).toHaveBeenCalledWith([reorderableProviders[1], reorderableProviders[0]])
  })

  it('reports a newly created custom provider so model setup can continue automatically', async () => {
    const user = userEvent.setup()
    const createProvider = vi.fn().mockResolvedValue({ id: 'custom-provider', name: 'Custom Provider' })
    const onSelectProvider = vi.fn()
    const onCustomProviderCreated = vi.fn()
    useProvidersMock.mockReturnValue({ providers, createProvider })

    render(
      <ProviderList
        selectedProviderId="openai"
        onSelectProvider={onSelectProvider}
        onCustomProviderCreated={onCustomProviderCreated}
      />
    )

    await user.click(screen.getByRole('button', { name: '添加服务商' }))
    const submit = providerEditorDrawerSpy.mock.calls.at(-1)?.[0].onSubmit

    await act(async () => {
      await submit({
        mode: 'create',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        authConfig: { type: 'api-key' },
        apiKeys: [{ id: 'key-1', key: 'sk-test', isEnabled: true }]
      })
    })

    expect(onSelectProvider).toHaveBeenCalledWith('custom-provider')
    expect(onCustomProviderCreated).toHaveBeenCalledWith('custom-provider', true)
  })

  it('does not scroll back to the selected provider after drag reorder changes provider order', () => {
    const reorderableProviders = [
      { ...providers[0], isEnabled: true },
      { ...providers[1], isEnabled: true }
    ]
    let currentProviders = reorderableProviders

    providerItemRects.openai = { bottom: 40, top: 20 }
    useProvidersMock.mockImplementation(() => ({
      providers: currentProviders,
      createProvider: vi.fn()
    }))

    const { rerender } = render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(scrollIntoViewMock).not.toHaveBeenCalled()

    providerItemRects.openai = { bottom: -60, top: -80 }
    fireEvent.click(screen.getByRole('button', { name: 'trigger-reorder' }))
    currentProviders = [reorderableProviders[1], reorderableProviders[0]]

    rerender(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(reorderSpy).toHaveBeenCalledWith([reorderableProviders[1], reorderableProviders[0]])
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it('scrolls the selected provider into view when selection changes outside reorder', () => {
    providerItemRects.openai = { bottom: 40, top: 20 }
    providerItemRects.anthropic = { bottom: 160, top: 120 }

    const { rerender } = render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(scrollIntoViewMock).not.toHaveBeenCalled()

    rerender(<ProviderList selectedProviderId="anthropic" onSelectProvider={vi.fn()} />)

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
  })

  it('applies a provider filter by keyboard and restores it when returning to the page', async () => {
    const user = userEvent.setup()
    const first = render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: '筛选服务商' })
    trigger.focus()
    await user.keyboard('{Enter}{End}{ArrowUp}')
    expect(screen.getByRole('menuitemradio', { name: '仅已启用' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitemradio', { name: '仅已禁用' })).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(trigger).toHaveFocus())

    expect(MockUseCacheUtils.getPersistCacheValue('settings.provider.filter_mode')).toBe('disabled')

    first.unmount()
    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(screen.queryByText('OpenAI')).not.toBeInTheDocument()
    expect(screen.queryByText('Anthropic')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '筛选服务商' }))
    expect(screen.getByRole('menuitemradio', { name: '仅已禁用', checked: true })).toBeVisible()
  })

  it('surfaces reorder persistence errors', async () => {
    reorderSpy.mockRejectedValueOnce(new Error('persist failed'))

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    fireEvent.click(screen.getAllByRole('button', { name: 'trigger-reorder' })[0])

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
  })

  it('applies the agent filter hint without hiding gateway-routable providers', () => {
    const onSelectProvider = vi.fn()
    useProvidersMock.mockReturnValue({
      providers: [
        ...providers,
        {
          id: 'gemini',
          name: 'Gemini',
          presetProviderId: 'gemini',
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
          authType: 'api-key',
          isEnabled: true
        }
      ],
      createProvider: vi.fn()
    })
    const { rerender } = render(<ProviderList selectedProviderId="openai" onSelectProvider={onSelectProvider} />)

    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()

    rerender(<ProviderList selectedProviderId="openai" filterModeHint="agent" onSelectProvider={onSelectProvider} />)

    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()
    expect(MockUseCacheUtils.getPersistCacheValue('settings.provider.filter_mode')).toBe('all')
  })

  it('shows management actions for preset-derived and custom providers but not canonical presets', () => {
    useProvidersMock.mockReturnValue({
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          presetProviderId: 'openai',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          isEnabled: true
        },
        {
          id: 'openai-work',
          name: 'OpenAI Work',
          presetProviderId: 'openai',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          isEnabled: true
        },
        {
          id: 'my-local-llm',
          name: 'My Local LLM',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          isEnabled: true
        }
      ],
      createProvider: vi.fn()
    })

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(screen.getByTestId('provider-list-manage-openai')).toHaveTextContent('false')
    expect(screen.getByTestId('provider-list-manage-openai-work')).toHaveTextContent('true')
    expect(screen.getByTestId('provider-list-manage-my-local-llm')).toHaveTextContent('true')
  })

  // App-run sign-in works only for the preset's own id. Claude Code uses the CLI's login instead.
  it('does not offer to duplicate a provider that only signs in through the app', () => {
    useProvidersMock.mockReturnValue({
      providers: [
        { id: 'openai', name: 'OpenAI', presetProviderId: 'openai', authMethods: ['api-key'], isEnabled: true },
        {
          id: 'openai-oidc',
          name: 'OpenAI (OIDC)',
          presetProviderId: 'openai-oidc',
          authMethods: ['oauth'],
          isEnabled: true
        },
        {
          id: 'claude-code',
          name: 'Claude Code',
          presetProviderId: 'claude-code',
          authMethods: ['external-cli'],
          isEnabled: true
        }
      ],
      createProvider: vi.fn()
    })

    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    expect(screen.getByTestId('provider-list-duplicate-openai')).toHaveTextContent('true')
    expect(screen.getByTestId('provider-list-duplicate-openai-oidc')).toHaveTextContent('false')
    expect(screen.getByTestId('provider-list-duplicate-claude-code')).toHaveTextContent('true')
  })

  it('opens a confirmation modal before deleting a provider', () => {
    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    fireEvent.click(screen.getByTestId('provider-list-delete-openai'))

    expect(confirmActionShow).toHaveBeenCalledTimes(1)
  })

  it('delegates provider deletion from the confirmation callback', async () => {
    render(<ProviderList selectedProviderId="openai" onSelectProvider={vi.fn()} />)

    fireEvent.click(screen.getByTestId('provider-list-delete-openai'))

    await vi.waitFor(() => expect(deleteProviderMock).toHaveBeenCalledWith('openai'))
  })
})
