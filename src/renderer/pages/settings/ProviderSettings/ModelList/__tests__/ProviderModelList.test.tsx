import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  beginProviderCatalogSync,
  clearEmptyProviderCatalog,
  getProviderCatalogConfigSignature,
  markEmptyProviderCatalog
} from '@renderer/hooks/useProviderEmptyCatalog'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import ProviderModelList from '../ProviderModelList'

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
  modelListStateMock: { hasNoModels: false, hasVisibleModels: true },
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
      open: false,
      model: null,
      onClose: vi.fn()
    }
  })
}))

describe('ProviderModelList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearEmptyProviderCatalog('openai')
    modelListStateMock.hasNoModels = false
    modelListStateMock.hasVisibleModels = true
    providerMetaState.provider = { id: 'openai', authOptional: false, apiKeys: [] }
    searchTextMock.value = ''
  })

  it('replaces setup guidance live after an empty sync and restores it when the endpoint changes', () => {
    modelListStateMock.hasNoModels = true
    modelListStateMock.hasVisibleModels = false
    const providerAt = (baseUrl: string) => ({
      id: 'openai',
      authOptional: false,
      apiKeys: [{ id: 'key-1', isEnabled: true }],
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } }
    })
    const provider = providerAt('https://old.example/v1')
    providerMetaState.provider = provider
    const onContinueApiSetup = vi.fn()
    const { rerender } = render(
      <ProviderModelList providerId="openai" disabled={false} onContinueApiSetup={onContinueApiSetup} />
    )
    const expectSetupGuidance = () => {
      expect(screen.getByText('settings.models.empty')).toBeInTheDocument()
      expect(screen.getByText('settings.provider.api_setup.models_empty_hint')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'settings.provider.api_setup.continue_models' })).toBeInTheDocument()
    }
    expectSetupGuidance()

    act(() => {
      markEmptyProviderCatalog(
        'openai',
        getProviderCatalogConfigSignature(provider),
        beginProviderCatalogSync('openai')
      )
    })
    expect(screen.getByText('settings.models.empty_catalog')).toBeInTheDocument()
    expect(screen.getByText('settings.models.empty_catalog_hint')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.empty')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.provider.api_setup.models_empty_hint')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'settings.provider.api_setup.continue_models' })
    ).not.toBeInTheDocument()

    providerMetaState.provider = providerAt('https://new.example/v1')
    rerender(<ProviderModelList providerId="openai" disabled={false} onContinueApiSetup={onContinueApiSetup} />)
    expectSetupGuidance()
    expect(screen.queryByText('settings.models.empty_catalog')).not.toBeInTheDocument()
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
