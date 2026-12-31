import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ProviderModelList from '../ProviderModelList'

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequest }, useIpcOn: vi.fn() }))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      i18n: { language: 'en-US' },
      t: (key: string) => key
    })
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Tooltip: ({ children }: any) => <>{children}</>
  }
})

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: ({ list, children, className, getItemKey }: any) => (
    <div className={className}>
      {list.map((item: unknown, index: number) => (
        <div key={getItemKey?.(index) ?? index}>{children(item, index)}</div>
      ))}
    </div>
  )
}))

vi.mock('../ModelDrawer', () => ({
  EditModelDrawer: () => null
}))

vi.mock('../modelListHealthContext', () => ({
  useModelListHealthRun: () => ({
    apiKeyEntries: [],
    savingKeyId: null,
    toggleApiKey: vi.fn(),
    completedModelStatuses: []
  })
}))

const { modelListGroupMock, modelListStateMock, providerMetaState, searchTextMock } = vi.hoisted(() => ({
  modelListGroupMock: vi.fn(({ groupName }: { groupName: string }) => <div>{groupName}</div>),
  modelListStateMock: { hasNoModels: false, hasVisibleModels: true, editingId: '' },
  providerMetaState: {
    isApiKeyFieldVisible: true,
    provider: { id: 'openai', authOptional: false, apiKeys: [] as Array<{ id: string; isEnabled: boolean }> }
  },
  searchTextMock: { value: '' }
}))

vi.mock('../../hooks/providerSetting/useProviderMeta', () => ({
  useProviderMeta: () => providerMetaState
}))

vi.mock('../ModelListGroup', () => ({
  default: modelListGroupMock
}))

vi.mock('../useProviderModelList', () => ({
  useProviderModelList: () => ({
    header: {
      modelCount: 1,
      hasVisibleModels: modelListStateMock.hasVisibleModels,
      hasNoModels: modelListStateMock.hasNoModels,
      searchText: searchTextMock.value,
      setSearchText: vi.fn()
    },
    sections: {
      isLoading: false,
      hasNoModels: modelListStateMock.hasNoModels,
      hasVisibleModels: modelListStateMock.hasVisibleModels,
      displayEnabledModelCount: 1,
      enabledSections: [{ groupName: 'OpenAI', items: [] }],
      disabled: false,
      pendingModelIds: new Set<string>(),
      defaultModelIds: new Set<string>(),
      onEditModel: vi.fn(),
      onDeleteModel: vi.fn(),
      onDeleteModels: vi.fn()
    },
    editDrawer: {
      open: Boolean(modelListStateMock.editingId),
      model: modelListStateMock.editingId ? { id: modelListStateMock.editingId } : null,
      onClose: vi.fn()
    }
  })
}))

describe('ProviderModelList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modelListStateMock.hasNoModels = false
    modelListStateMock.hasVisibleModels = true
    modelListStateMock.editingId = ''
    providerMetaState.provider = { id: 'openai', authOptional: false, apiKeys: [] }
    searchTextMock.value = ''
  })

  it('opens the selected local model’s parameter dialog over the provider list', async () => {
    modelListStateMock.editingId = 'local-llm::lfm2.5-1.2b-q4_k_m'
    const settings = {
      idleUnloadMinutes: 10,
      contextSize: 8192,
      maxInputTokens: 2048,
      maxOutputTokens: 512,
      temperature: 0.1,
      topK: 50,
      topP: 1
    }
    ipcRequest.mockResolvedValue({ settings, defaults: settings, maxContextSize: 32768 })
    mockDataApiService.get.mockResolvedValueOnce({
      name: 'LFM2.5-1.2B-Instruct',
      group: 'LiquidAI',
      supportsStreaming: true
    })
    render(<ProviderModelList providerId="local-llm" disabled={false} />)

    expect(screen.getByRole('dialog', { name: 'models.edit' })).toHaveAttribute('data-slot', 'page-side-panel')
    expect(await screen.findByRole('spinbutton', { name: 'models.detail.context_window' })).toHaveValue(8192)
    expect(screen.getByRole('textbox', { name: 'settings.models.add.model_id.label' })).toHaveAttribute('readonly')
    expect(screen.getByRole('textbox', { name: 'settings.models.add.model_name.label' })).toHaveValue(
      'LFM2.5-1.2B-Instruct'
    )
    expect(screen.getByRole('switch', { name: 'settings.models.add.supported_text_delta.label' })).toBeChecked()
    expect(ipcRequest).toHaveBeenCalledWith('local_model.get_chat_settings', { id: 'lfm2.5-1.2b-q4_k_m' })
    expect(screen.getByText('settings.models.list_title')).toBeInTheDocument()
  })

  it('shows guidance to get models when the provider has no models', () => {
    modelListStateMock.hasNoModels = true
    modelListStateMock.hasVisibleModels = false

    render(<ProviderModelList providerId="openai" disabled={false} />)

    expect(screen.getByText('settings.models.empty')).toBeInTheDocument()
    expect(screen.getByText('settings.models.empty_hint')).toBeInTheDocument()
  })

  it('offers to continue setup when a required provider already has a saved key but no models', () => {
    modelListStateMock.hasNoModels = true
    modelListStateMock.hasVisibleModels = false
    providerMetaState.provider = { id: 'openai', authOptional: false, apiKeys: [{ id: 'key-1', isEnabled: true }] }
    const onContinueApiSetup = vi.fn()

    render(<ProviderModelList providerId="openai" disabled={false} onContinueApiSetup={onContinueApiSetup} />)

    expect(screen.getByText('settings.provider.api_setup.models_empty_hint')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.continue_models' }))
    expect(onContinueApiSetup).toHaveBeenCalledTimes(1)
  })

  it('does not offer model setup when every saved key is disabled', () => {
    modelListStateMock.hasNoModels = true
    modelListStateMock.hasVisibleModels = false
    providerMetaState.provider = { id: 'openai', authOptional: false, apiKeys: [{ id: 'key-1', isEnabled: false }] }

    render(<ProviderModelList providerId="openai" disabled={false} onContinueApiSetup={vi.fn()} />)

    expect(
      screen.queryByRole('button', { name: 'settings.provider.api_setup.continue_models' })
    ).not.toBeInTheDocument()
  })
})
