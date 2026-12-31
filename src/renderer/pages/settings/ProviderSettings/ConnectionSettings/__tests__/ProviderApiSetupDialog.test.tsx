import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUIIcons from '@cherrystudio/ui/icons'
import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { errorDetailPopupService } from '@renderer/services/ErrorDetailPopupService'
import type { Model } from '@shared/data/types/model'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import ProviderApiSetupDialog from '../ProviderApiSetupDialog'

vi.mock('@renderer/ipc', () => ({ ipcApi: { on: vi.fn(), request: vi.fn(async () => ({ value: 'sk-original' })) } }))
const updateApiKeysMock = vi.fn()
const updateProviderMock = vi.fn()
const enableProviderMock = vi.fn()
const createModelsMock = vi.fn()
const updateModelsMock = vi.fn()
const fetchResolvedProviderModelsMock = vi.fn()
const checkApiMock = vi.fn()
const getModelHealthCheckSkipReasonMock = vi.fn()
const toastSuccessMock = vi.fn()
const { showErrorDetailPopup } = vi.hoisted(() => ({ showErrorDetailPopup: vi.fn() }))
let localModels: Model[] = []
let storedApiKeys: Array<{ id: string; key: string; isEnabled: boolean }> = []
let storedApiKeysUnavailable = false
let storedApiKeysLoading = false
let providerMeta: { apiKeyWebsite?: string; fancyProviderName: string; isDmxapi: boolean }
let provider: {
  id: string
  name: string
  presetProviderId?: string
  isEnabled: boolean
  apiKeys: Array<{ id: string; isEnabled: boolean }>
  settings?: { extraHeaders?: Record<string, string> }
} = {
  id: 'openai',
  name: 'OpenAI',
  presetProviderId: 'openai',
  isEnabled: false,
  apiKeys: []
}

vi.mock('@renderer/components/icons/LoadingIcon', () => ({
  default: () => <span>loading</span>
}))

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: ({ list, children, getItemKey }: any) => (
    <div>
      {list.slice(0, 20).map((item: any, index: number) => (
        <div key={getItemKey?.(index) ?? index}>{children(item)}</div>
      ))}
    </div>
  )
}))

vi.mock('@renderer/utils/model', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getModelLogoRef: () => undefined
}))

vi.mock('@cherrystudio/ui/icons', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryStudioUIIcons>()),
  resolveProviderIconRef: () => undefined,
  useIcon: () => undefined
}))

vi.mock('../../components/ModelTagsWithLabel', () => ({
  default: () => null
}))

vi.mock('../../ModelList/ModelTypeFilterTabs', () => ({
  ModelTypeFilterTabs: () => null
}))

vi.mock('../../ModelList/ProviderModelAdd', () => ({
  ProviderModelAddDialog: ({ open, onClose, onSuccess }: any) =>
    open ? (
      <div>
        <button
          type="button"
          onClick={() => {
            const model = createModel('manual')
            localModels = [model]
            onSuccess?.([model.id])
          }}>
          save-manual-model
        </button>
        <button type="button" onClick={onClose}>
          cancel-manual-model
        </button>
      </div>
    ) : null
}))

vi.mock('@renderer/components/ErrorDetailModal', () => ({
  isErrorDetailHostMounted: () => true,
  showErrorDetailPopup
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({
    provider,
    updateApiKeys: updateApiKeysMock,
    updateProvider: updateProviderMock,
    enableProvider: enableProviderMock
  }),
  useProviderApiKeys: () => ({
    data: storedApiKeysUnavailable
      ? undefined
      : {
          keys: storedApiKeys.map(({ id, isEnabled, key }) => ({
            id,
            isEnabled,
            maskedKey: '••••••••' + (key.length >= 12 ? key.slice(-4) : ''),
            hasKey: true
          }))
        },
    isLoading: storedApiKeysLoading
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({ models: localModels }),
  useModelMutations: () => ({ createModels: createModelsMock, updateModels: updateModelsMock })
}))

vi.mock('../../hooks/providerSetting/useProviderMeta', () => ({
  useProviderMeta: () => providerMeta
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: (...args: any[]) => toastSuccessMock(...args) }
}))

vi.mock('../../utils/modelSync', () => ({
  fetchResolvedProviderModels: (...args: any[]) => fetchResolvedProviderModelsMock(...args),
  resolveCreateModelEndpointTypes: () => undefined,
  toCreateModelDto: (providerId: string, model: Model) => ({
    providerId,
    modelId: model.apiModelId,
    name: model.name
  })
}))

vi.mock('../../utils/healthCheck', () => ({
  checkApi: (...args: any[]) => checkApiMock(...args),
  getModelHealthCheckSkipReason: (...args: any[]) => getModelHealthCheckSkipReasonMock(...args)
}))

vi.mock('@renderer/services/modelHealthCheck', () => ({
  healthCheckErrorToDisplayString: (error: { message?: string } | string) =>
    typeof error === 'string' ? error : (error.message ?? '')
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; model?: string }) => {
      if (options?.count !== undefined) {
        return `${key}:${options.count}`
      }
      if (options?.model !== undefined && key === 'settings.provider.api_setup.progress.check_model_named') {
        return `${key}:${options.model}`
      }
      return key
    }
  })
}))

function createModel(id: string): Model {
  return {
    id: `openai::${id}`,
    providerId: 'openai',
    apiModelId: id,
    name: id,
    capabilities: [],
    isEnabled: true,
    isHidden: false
  } as unknown as Model
}

describe('ProviderApiSetupDialog', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    errorDetailPopupService.register(() => import('@renderer/components/ErrorDetailModal'))
    localModels = []
    storedApiKeys = []
    storedApiKeysUnavailable = false
    storedApiKeysLoading = false
    providerMeta = {
      apiKeyWebsite: 'https://platform.openai.com/api-keys',
      fancyProviderName: 'OpenAI',
      isDmxapi: false
    }
    provider = {
      id: 'openai',
      name: 'OpenAI',
      presetProviderId: 'openai',
      isEnabled: false,
      apiKeys: []
    }
    updateApiKeysMock.mockResolvedValue(undefined)
    updateProviderMock.mockResolvedValue(undefined)
    enableProviderMock.mockResolvedValue(undefined)
    createModelsMock.mockImplementation(async (dtos: Array<{ modelId: string; name: string }>) =>
      dtos.map((dto) => ({ ...createModel(dto.modelId), name: dto.name }))
    )
    updateModelsMock.mockResolvedValue([])
    fetchResolvedProviderModelsMock.mockResolvedValue({ models: [createModel('alpha'), createModel('beta')] })
    checkApiMock.mockResolvedValue({ latency: 10 })
    getModelHealthCheckSkipReasonMock.mockReturnValue(null)
  })

  it('finishes the dialog exit animation before asking its host to unmount', async () => {
    vi.useFakeTimers()
    const onClose = vi.fn()

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.skip' }))

    expect(onClose).not.toHaveBeenCalled()

    await act(async () => vi.advanceTimersByTime(DIALOG_UNMOUNT_DELAY_MS - 1))
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => vi.advanceTimersByTime(1))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('allows the model-loading dialog to close while the request is still pending', async () => {
    const onClose = vi.fn()
    fetchResolvedProviderModelsMock.mockReturnValue(new Promise(() => {}))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={onClose} />)

    await waitFor(() => expect(fetchResolvedProviderModelsMock).toHaveBeenCalledWith('openai'))
    const cancelButton = screen.getByRole('button', { name: 'settings.provider.api_setup.skip' })
    expect(cancelButton).toBeEnabled()

    fireEvent.click(cancelButton)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('requires a non-empty key, saves it explicitly, and leaves every model unselected', async () => {
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    const heading = screen.getByRole('heading')
    expect(heading).toHaveTextContent('OpenAI')
    expect(heading).toHaveTextContent('settings.provider.api_setup.add_key')
    const nextButton = screen.getByRole('button', { name: 'settings.provider.api_setup.next' })
    expect(nextButton).toBeDisabled()

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-valid' } })
    fireEvent.click(nextButton)

    await screen.findAllByText('alpha')
    expect(screen.getByRole('heading', { name: /settings\.provider\.api_setup\.models_title/ })).toBeInTheDocument()
    expect(updateApiKeysMock).toHaveBeenCalledWith([{ id: expect.any(String), key: 'sk-valid', isEnabled: true }])
    expect(fetchResolvedProviderModelsMock).toHaveBeenCalledWith('openai')
    expect(screen.getAllByLabelText('settings.provider.api_setup.select_model')).toHaveLength(2)
    expect(
      screen.getAllByLabelText('settings.provider.api_setup.select_model').every((item) => !item.matches(':checked'))
    ).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'common.select_all' }))
    expect(
      screen.getAllByLabelText('settings.provider.api_setup.select_model').every((item) => item.matches(':checked'))
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.deselect_all' }))
    expect(
      screen.getAllByLabelText('settings.provider.api_setup.select_model').every((item) => !item.matches(':checked'))
    ).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'common.search' }), { target: { value: 'beta' } })
    expect(screen.getAllByLabelText('settings.provider.api_setup.select_model')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' })).toBeDisabled()
    expect(enableProviderMock).not.toHaveBeenCalled()
  })

  it('keeps the disabled key suffix on the second save', async () => {
    storedApiKeys = [
      { id: 'one', key: 'sk-active', isEnabled: true },
      { id: 'two', key: 'sk-disabled-abcd', isEnabled: false }
    ]
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)
    for (const value of ['first', 'second']) {
      fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))
      await screen.findAllByText('alpha')
      fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    }
    expect(updateApiKeysMock).toHaveBeenLastCalledWith([
      { id: 'one', key: 'second', isEnabled: true },
      { id: 'two', key: '••••••••abcd', isEnabled: false }
    ])
  })
  it('preserves other enabled rotation keys when replacing the primary key from the masked input', async () => {
    storedApiKeys = [
      { id: 'one', key: 'sk-first-1111', isEnabled: true },
      { id: 'two', key: 'sk-second-2222', isEnabled: true },
      { id: 'three', key: 'sk-third-3333', isEnabled: true }
    ]
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-replacement' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.save_and_close' }))
    await waitFor(() => expect(updateApiKeysMock).toHaveBeenCalledTimes(1))
    expect(updateApiKeysMock).toHaveBeenCalledWith([
      { id: 'one', key: 'sk-replacement', isEnabled: true },
      { id: 'two', key: '••••••••2222', isEnabled: true },
      { id: 'three', key: '••••••••3333', isEnabled: true }
    ])
  })
  it('can save the key and close without loading models', async () => {
    const onClose = vi.fn()
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={onClose} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-valid' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.save_and_close' }))

    await waitFor(() => expect(updateApiKeysMock).toHaveBeenCalledTimes(1))
    expect(fetchResolvedProviderModelsMock).not.toHaveBeenCalled()
    expect(enableProviderMock).not.toHaveBeenCalled()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('shows a placeholder when the key flow is opened for editing', async () => {
    storedApiKeys = [
      { id: 'saved-key', key: 'sk-existing', isEnabled: true },
      { id: 'disabled-key', key: 'sk-disabled', isEnabled: false }
    ]

    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    const apiKeyInput = await screen.findByPlaceholderText('••••••••')
    fireEvent.change(apiKeyInput, { target: { value: 'sk-replacement' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.save_and_close' }))

    await waitFor(() =>
      expect(updateApiKeysMock).toHaveBeenCalledWith([
        { id: 'saved-key', key: 'sk-replacement', isEnabled: true },
        { id: 'disabled-key', key: '••••••••', isEnabled: false }
      ])
    )
    expect(fetchResolvedProviderModelsMock).not.toHaveBeenCalled()
  })

  it('offers the provider API key website from the key step', () => {
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    const apiKeyLink = screen.getByRole('link', { name: 'settings.provider.get_api_key' })
    expect(apiKeyLink).toHaveAttribute('href', 'https://platform.openai.com/api-keys')
    expect(apiKeyLink).toHaveAttribute('target', '_blank')
  })

  it('saves comma-separated keys once, removing blanks and duplicates', async () => {
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    const apiKeyInput = screen.getByLabelText('settings.provider.api_key.label')
    fireEvent.change(apiKeyInput, { target: { value: ' sk-one，sk-two,sk-one,  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    await screen.findAllByText('alpha')
    expect(updateApiKeysMock).toHaveBeenCalledTimes(1)
    expect(updateApiKeysMock).toHaveBeenCalledWith([
      { id: expect.any(String), key: 'sk-one', isEnabled: true },
      { id: expect.any(String), key: 'sk-two', isEnabled: true }
    ])
  })

  it('can reveal and hide the API keys without saving them', async () => {
    storedApiKeys = [{ id: 'key-1', key: 'sk-original', isEnabled: true }]
    const user = userEvent.setup()
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    const apiKeyInput = screen.getByLabelText('settings.provider.api_key.label')
    expect(apiKeyInput).toHaveAttribute('type', 'password')

    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.show_key' }))
    expect(await screen.findByDisplayValue('sk-original')).toBe(apiKeyInput)
    expect(apiKeyInput).toHaveAttribute('type', 'text')
    expect(updateApiKeysMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.hide_key' }))
    expect(apiKeyInput).toHaveAttribute('type', 'password')
  })

  it('stays on the key step when the explicit save fails', async () => {
    updateApiKeysMock.mockRejectedValueOnce(new Error('storage unavailable'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-valid' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.provider.api_key.save_failed')
    expect(screen.queryByText(/storage unavailable/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('sk-valid')
    expect(fetchResolvedProviderModelsMock).not.toHaveBeenCalled()
    expect(enableProviderMock).not.toHaveBeenCalled()
  })

  it('verifies with the stored key without resending the draft', async () => {
    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
      target: { value: 'sk-fresh, sk-backup' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    await screen.findAllByText('alpha')
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    await waitFor(() => expect(checkApiMock).toHaveBeenCalledWith('openai::alpha', { timeout: 15000 }))
    expect(checkApiMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(enableProviderMock).toHaveBeenCalledTimes(1))
  })

  it('automatically checks added models once and enables only after the check succeeds', async () => {
    const user = userEvent.setup()
    let resolveCheck: ((value: { latency: number }) => void) | undefined
    checkApiMock.mockReturnValue(
      new Promise<{ latency: number }>((resolve) => {
        resolveCheck = resolve
      })
    )
    const restoredAlpha = createModel('alpha')
    localModels = [{ ...restoredAlpha, isEnabled: false, isHidden: true }]
    updateModelsMock.mockResolvedValueOnce([restoredAlpha])
    const canonicalBeta = { ...createModel('beta'), name: 'Canonical Beta' }
    createModelsMock.mockResolvedValueOnce([canonicalBeta])
    const onClose = vi.fn()
    const { rerender } = render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={onClose} />)

    await screen.findAllByText('alpha')
    const modelCheckboxes = screen.getAllByLabelText('settings.provider.api_setup.select_model')
    expect(modelCheckboxes[0]).toBeChecked()
    expect(modelCheckboxes[1]).not.toBeChecked()
    await user.click(modelCheckboxes[1])
    await user.dblClick(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    const verificationHeading = await screen.findByRole('heading', {
      name: /settings\.provider\.api_setup\.verify_and_enable/
    })
    expect(verificationHeading).toBeVisible()
    expect(verificationHeading).toHaveTextContent('OpenAI')
    expect(
      screen.getByRole('listitem', {
        name: 'settings.provider.api_setup.progress.add_models common.success'
      })
    ).toBeInTheDocument()
    expect(enableProviderMock).not.toHaveBeenCalled()

    await waitFor(() =>
      expect(createModelsMock).toHaveBeenCalledWith([{ providerId: 'openai', modelId: 'beta', name: 'beta' }])
    )
    expect(updateModelsMock).toHaveBeenCalledWith([
      {
        uniqueModelId: restoredAlpha.id,
        patch: { isEnabled: true, isHidden: false }
      }
    ])
    expect(checkApiMock).toHaveBeenCalledTimes(1)
    rerender(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={onClose} />)
    await user.dblClick(screen.getByRole('button', { name: 'settings.provider.api_setup.verify_and_enable' }))
    expect(checkApiMock).toHaveBeenCalledTimes(1)

    const activeCheckStep = screen.getByRole('listitem', {
      name: 'settings.provider.api_setup.progress.check_model_named:alpha common.loading'
    })
    expect(activeCheckStep).toHaveAttribute('aria-current', 'step')
    expect(within(activeCheckStep).getByRole('status')).toHaveTextContent('common.loading')
    expect(checkApiMock).toHaveBeenCalledWith('openai::alpha', { timeout: 15000 })
    expect(enableProviderMock).not.toHaveBeenCalled()
    resolveCheck?.({ latency: 12 })
    expect(
      await screen.findByRole('listitem', {
        name: 'settings.provider.api_setup.progress.check_model_named:alpha common.success'
      })
    ).toBeInTheDocument()
    expect(enableProviderMock).not.toHaveBeenCalled()
    await waitFor(() => expect(enableProviderMock).toHaveBeenCalledTimes(1))
    expect(toastSuccessMock).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    for (const stepName of [
      'settings.provider.api_setup.progress.add_models',
      'settings.provider.api_setup.progress.check_model_named:alpha',
      'settings.provider.api_setup.progress.enable_provider'
    ]) {
      expect(screen.getByRole('listitem', { name: `${stepName} common.success` })).toBeInTheDocument()
    }
    const closeButton = screen.getByRole('button', { name: 'settings.provider.api_setup.done' })
    vi.useFakeTimers()
    await act(async () => vi.advanceTimersByTime(2000))
    expect(onClose).not.toHaveBeenCalled()
    vi.useRealTimers()
    await user.click(closeButton)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 2500 })
  })

  it('reuses the same saved key entry after model loading fails', async () => {
    fetchResolvedProviderModelsMock
      .mockRejectedValueOnce(new Error('401 rejected sk-first'))
      .mockResolvedValueOnce({ models: [createModel('alpha')] })

    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-first' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    await screen.findByRole('alert')
    expect(screen.queryByText(/sk-first/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.edit_key' }))
    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-second' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    await screen.findAllByText('alpha')
    const firstSavedEntry = updateApiKeysMock.mock.calls[0][0][0]
    expect(updateApiKeysMock).toHaveBeenCalledTimes(2)
    expect(updateApiKeysMock.mock.calls[1][0]).toEqual([{ id: firstSavedEntry.id, key: 'sk-second', isEnabled: true }])
  })

  it('waits for stored keys before loading models from an existing configuration', async () => {
    storedApiKeysLoading = true
    const { rerender } = render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    expect(fetchResolvedProviderModelsMock).not.toHaveBeenCalled()

    storedApiKeysLoading = false
    rerender(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await waitFor(() => expect(fetchResolvedProviderModelsMock).toHaveBeenCalledWith('openai'))
  })

  it('returns to key entry when the saved keys are all disabled', async () => {
    storedApiKeys = [{ id: 'disabled-key', key: 'sk-disabled', isEnabled: false }]
    provider.apiKeys = [{ id: 'disabled-key', isEnabled: false }]

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    expect(await screen.findByLabelText('settings.provider.api_key.label')).toHaveValue('')
    expect(fetchResolvedProviderModelsMock).not.toHaveBeenCalled()
    expect(checkApiMock).not.toHaveBeenCalled()
    expect(enableProviderMock).not.toHaveBeenCalled()
  })

  it('redacts an existing stored key and lets the user edit it after model loading fails', async () => {
    const user = userEvent.setup()
    storedApiKeys = [{ id: 'saved-key', key: 'sk-existing', isEnabled: true }]
    fetchResolvedProviderModelsMock
      .mockRejectedValueOnce(new Error('401 rejected sk-existing'))
      .mockResolvedValueOnce({ models: [createModel('alpha')] })

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findByRole('alert')
    expect(screen.queryByText(/sk-existing/)).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).not.toHaveTextContent('401 rejected')
    expect(screen.getByRole('button', { name: 'settings.provider.api_setup.edit_key' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common.back' }))
    const apiKeyInput = screen.getByLabelText('settings.provider.api_key.label')
    expect(apiKeyInput).toHaveValue('')

    await user.clear(apiKeyInput)
    await user.type(apiKeyInput, 'sk-replacement')
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))

    await screen.findAllByText('alpha')
    expect(updateApiKeysMock).toHaveBeenCalledWith([{ id: 'saved-key', key: 'sk-replacement', isEnabled: true }])
  })

  it('keeps a typed key of any shape out of the diagnostic detail', async () => {
    const typedKey = 'gw7Qx9LmZ2vR4nT8'
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_REQUEST_FAILED, `rejected ${typedKey}`, {
        name: 'AI_APICallError',
        message: `rejected ${typedKey}`,
        stack: `AI_APICallError: rejected ${typedKey}`,
        statusCode: 401,
        responseBody: `{"error":"bad credential ${typedKey}"}`
      })
    )

    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: typedKey } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))

    await waitFor(() => expect(showErrorDetailPopup).toHaveBeenCalled())
    const request = showErrorDetailPopup.mock.calls[0]?.[0] as {
      errorContext: { providerId?: string; statusCode?: number }
    }
    expect(JSON.stringify(request)).not.toContain(typedKey)
    expect(request.errorContext.providerId).toBe('openai')
    expect(request.errorContext.statusCode).toBe(401)
  })

  // Model discovery also sends the custom headers, and a shorter typed key must not split a longer stored one.
  it('keeps every credential the request sent out of the diagnostic detail', async () => {
    const headerToken = 'hdr-Hd83kLq0ZpW1'
    const typedKey = 'gw7Qx9LmZ2vR4nT8'
    provider = { ...provider, settings: { extraHeaders: { 'X-Gateway-Token': headerToken } } }
    storedApiKeys = []
    const echo = `rejected ${typedKey} with token ${headerToken}`
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_REQUEST_FAILED, echo, {
        name: 'AI_APICallError',
        message: echo,
        stack: `AI_APICallError: ${echo}`,
        statusCode: 401,
        responseBody: `{"error":"${echo}"}`
      })
    )

    render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: typedKey } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))

    await waitFor(() => expect(showErrorDetailPopup).toHaveBeenCalled())
    const report = JSON.stringify(showErrorDetailPopup.mock.calls[0]?.[0])
    expect(report).not.toContain(headerToken)
    expect(report).not.toContain(typedKey)
    expect(report).toContain('rejected')
  })

  it('shows a localized reason for a recognized model-loading error', async () => {
    storedApiKeys = [{ id: 'saved-key', key: 'sk-existing', isEnabled: true }]
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(new Error('Invalid API key'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('error.diagnosis.auth')
    expect(alert).not.toHaveTextContent('Invalid API key')
  })

  it('does not offer undiscovered models after a failed upstream load', async () => {
    storedApiKeys = [{ id: 'saved-key', key: 'sk-existing', isEnabled: true }]
    fetchResolvedProviderModelsMock.mockRejectedValue(new Error('upstream unavailable'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.models.manage.sync_pull_failed')
    expect(screen.queryByLabelText('settings.provider.api_setup.select_model')).not.toBeInTheDocument()
  })

  it('omits an unsafe raw error summary when stored keys cannot be loaded', async () => {
    storedApiKeysUnavailable = true
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(new Error('401 rejected sk-sensitive'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('settings.models.manage.sync_pull_failed')
    expect(alert).not.toHaveTextContent('sk-sensitive')
    expect(alert).not.toHaveTextContent('401 rejected')
  })

  it('offers no diagnostic detail when stored keys cannot be loaded to redact it', async () => {
    storedApiKeysUnavailable = true
    const storedKey = 'gw7Qx9LmZ2vR4nT8'
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_REQUEST_FAILED, `rejected ${storedKey}`, {
        name: 'AI_APICallError',
        message: `rejected ${storedKey}`,
        stack: null,
        statusCode: 401,
        responseBody: `{"error":"bad credential ${storedKey}"}`
      })
    )

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('error.diagnosis.auth')
    expect(screen.queryByRole('button', { name: 'common.detail' })).not.toBeInTheDocument()
  })

  it('lets a preset provider add a model manually when remote model loading fails', async () => {
    fetchResolvedProviderModelsMock.mockRejectedValueOnce(new Error('models endpoint unsupported'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findByRole('alert')
    expect(screen.queryByRole('textbox', { name: 'common.search' })).not.toBeInTheDocument()
    const manualAddButton = screen.getByRole('button', { name: 'settings.provider.api_setup.add_model_manually' })

    fireEvent.click(manualAddButton)
    fireEvent.click(screen.getByRole('button', { name: 'save-manual-model' }))

    await screen.findAllByText('manual')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0]).toBeChecked()
    expect(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' })).toBeEnabled()
  })

  it('keeps the provider disabled and can return to the preserved selection after a real check fails', async () => {
    checkApiMock.mockRejectedValueOnce(new Error('insufficient balance')).mockResolvedValueOnce({ latency: 9 })

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('alpha')
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    await screen.findByText(/error\.diagnosis\.quota/)
    expect(
      await screen.findByRole('heading', { name: /settings\.provider\.api_setup\.verify_and_enable/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('listitem', {
        name: 'settings.provider.api_setup.progress.add_models common.success'
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('listitem', {
        name: 'settings.provider.api_setup.progress.check_model_named:alpha settings.models.check.failed'
      })
    ).toBeInTheDocument()
    expect(enableProviderMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.back_to_models' }))
    expect(screen.getByRole('heading', { name: /settings\.provider\.api_setup\.models_title/ })).toBeInTheDocument()
    expect(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0]).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))
    await waitFor(() => expect(checkApiMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(enableProviderMock).toHaveBeenCalledTimes(1))
    expect(
      await screen.findByRole('listitem', {
        name: 'settings.provider.api_setup.progress.enable_provider common.success'
      })
    ).toBeInTheDocument()
  })

  async function failVerification(message: string, statusCode: number, modelName = 'alpha') {
    checkApiMock.mockRejectedValueOnce(
      new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message, {
        name: 'AI_APICallError',
        message,
        stack: null,
        statusCode,
        responseBody: null,
        data: null
      })
    )
    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)
    await screen.findAllByText(modelName)
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))
    return screen.findByRole('listitem', {
      name: `settings.provider.api_setup.progress.check_model_named:${modelName} settings.models.check.failed`
    })
  }

  async function openedDiagnostic() {
    fireEvent.click(screen.getByRole('button', { name: 'common.detail' }))
    await waitFor(() => expect(showErrorDetailPopup).toHaveBeenCalled())
    return JSON.stringify(showErrorDetailPopup.mock.calls[0]?.[0])
  }

  // The upstream text is the raw cause: the notice names the diagnosis and Details carries the masked text.
  it.each([
    {
      scenario: 'keeps the HTTP 403 migration message in Details',
      statusCode: 403,
      message: 'Sonar is now the Agent API. Use /v1/responses instead of /chat/completions.',
      diagnosis: 'error.diagnosis.permission',
      keysUnavailable: false,
      detail: 'Sonar is now the Agent API.'
    },
    {
      scenario: 'offers no Details for HTTP 401 when a saved key reaches the window masked',
      statusCode: 401,
      message: 'Invalid API key: sk-existing',
      diagnosis: 'error.diagnosis.auth',
      keysUnavailable: false
    },
    {
      scenario: 'offers no Details for HTTP 401 when stored keys are unavailable',
      statusCode: 401,
      message: 'Invalid API key: sk-existing',
      diagnosis: 'error.diagnosis.auth',
      keysUnavailable: true
    },
    {
      scenario: 'offers no Details for HTTP 401 when a saved key is too short to mask',
      statusCode: 401,
      message: 'Gateway rejected k12',
      diagnosis: 'error.diagnosis.auth',
      keysUnavailable: false,
      savedKey: 'k12'
    },
    {
      scenario: 'preserves HTTP 502 prose containing a short descriptive header value',
      statusCode: 502,
      message: 'Gateway failed after 2 attempts',
      diagnosis: 'error.diagnosis.server',
      keysUnavailable: false,
      extraHeaders: { 'X-Client-Version': '2' },
      detail: 'Gateway failed after 2 attempts'
    }
  ])(
    '$scenario in the failed verification row',
    async ({ statusCode, message, diagnosis, keysUnavailable, savedKey = 'sk-existing', extraHeaders, detail }) => {
      storedApiKeys = detail ? [] : [{ id: 'saved-key', key: savedKey, isEnabled: true }]
      storedApiKeysUnavailable = keysUnavailable
      if (extraHeaders) provider.settings = { extraHeaders }

      await failVerification(message, statusCode)
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent(`HTTP ${statusCode}: ${diagnosis}`)
      expect(alert).not.toHaveTextContent(message)

      if (!detail) {
        expect(screen.queryByRole('button', { name: 'common.detail' })).not.toBeInTheDocument()
        return
      }
      const report = await openedDiagnostic()
      expect(report).toContain(detail)
    }
  )

  it('masks custom header values and bare authorization tokens in the verification Details', async () => {
    provider.settings = {
      extraHeaders: { 'X-Gateway-Token': 'gw-secret', Authorization: 'Bearer gw-bearer', 'X-Title': 'Cherry Studio' }
    }
    storedApiKeys = []
    fetchResolvedProviderModelsMock.mockResolvedValue({ models: [{ ...createModel('alpha'), name: 'Cherry Studio' }] })

    await failVerification('Gateway rejected gw-secret, gw-bearer, and Cherry Studio', 403, 'Cherry Studio')

    const report = await openedDiagnostic()
    expect(report).toContain('Gateway rejected')
    expect(report).not.toMatch(/gw-secret|gw-bearer/)
  })

  it.each<{ scenario: string; extraHeaders: Record<string, string>; echoedValue: string; preserveEcho?: boolean }>([
    {
      scenario: 'masks a numeric legacy header value',
      extraHeaders: { 'X-Legacy': 123456789 as unknown as string },
      echoedValue: '123456789'
    },
    {
      scenario: 'masks a bare token from a custom authorization scheme',
      extraHeaders: { Authorization: 'Token abcdef123456' },
      echoedValue: 'abcdef123456'
    },
    {
      scenario: 'masks a partially echoed header',
      extraHeaders: { Cookie: 'sid=private-id; session=private-session' },
      echoedValue: 'sid=private-id'
    },
    {
      scenario: 'masks an echoed cookie value without its name',
      extraHeaders: { Cookie: 'sid=private-id; theme=dark' },
      echoedValue: 'private-id'
    },
    {
      scenario: 'masks the echoed value of a single cookie pair',
      extraHeaders: { Cookie: 'sid=private-session' },
      echoedValue: 'private-session'
    },
    {
      scenario: 'masks the complete padded value of a single cookie pair',
      extraHeaders: { Cookie: 'sid=c2VjcmV0dG9rZW4==' },
      echoedValue: 'c2VjcmV0dG9rZW4=='
    },
    {
      scenario: 'masks the complete padded value in a multi-cookie header',
      extraHeaders: { Cookie: 'sid=c2VjcmV0dG9rZW4=; theme=dark' },
      echoedValue: 'c2VjcmV0dG9rZW4='
    },
    {
      scenario: 'preserves ordinary prose that shares a word with a descriptive header',
      extraHeaders: { 'X-Title': 'Cherry Studio' },
      echoedValue: 'Studio model is unavailable',
      preserveEcho: true
    }
  ])('$scenario in the verification Details', async ({ extraHeaders, echoedValue, preserveEcho }) => {
    provider.settings = { extraHeaders }
    storedApiKeys = []

    await failVerification(preserveEcho ? echoedValue : `Gateway rejected ${echoedValue}`, 403)

    const report = await openedDiagnostic()
    if (preserveEcho) {
      expect(report).toContain(echoedValue)
    } else {
      expect(report).toContain('Gateway rejected')
      expect(report).not.toContain(echoedValue)
    }
  })

  it('waits for manual retry after failures and reuses a successful check when enabling fails', async () => {
    const user = userEvent.setup()
    checkApiMock.mockRejectedValueOnce(new Error('Request timed out'))
    enableProviderMock.mockRejectedValueOnce(new Error('storage unavailable'))
    storedApiKeys = [{ id: 'saved-key', key: 'sk-existing', isEnabled: true }]
    const { rerender } = render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('alpha')
    await user.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    await screen.findByText(/error\.diagnosis\.network/)
    rerender(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'settings.provider.api_setup.edit_key' })).toBeEnabled()
    expect(checkApiMock).toHaveBeenCalledTimes(1)
    expect(enableProviderMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'settings.provider.api_setup.verify_and_enable' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.provider.api_setup.enable_failed')
    expect(screen.queryByText(/storage unavailable/)).not.toBeInTheDocument()
    expect(checkApiMock).toHaveBeenCalledTimes(2)
    expect(enableProviderMock).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'settings.provider.api_setup.verify_and_enable' }))
    expect(await screen.findByRole('button', { name: 'settings.provider.api_setup.done' })).toBeVisible()
    expect(checkApiMock).toHaveBeenCalledTimes(2)
    expect(enableProviderMock).toHaveBeenCalledTimes(2)
    expect(createModelsMock).toHaveBeenCalledTimes(1)
  })

  it('shows an unrecognized check failure as the translated step summary with Details', async () => {
    storedApiKeys = []
    checkApiMock.mockRejectedValueOnce(new Error('upstream returned gibberish'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('alpha')
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('settings.provider.api_setup.check_failed')
    expect(screen.queryByText(/upstream returned gibberish/)).not.toBeInTheDocument()
    expect(within(alert).getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
  })

  it('treats a verification timeout as a failed real request and leaves the provider off', async () => {
    provider = { ...provider, isEnabled: true }
    checkApiMock.mockRejectedValueOnce(new Error('Request timed out'))

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('alpha')
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    await screen.findByText(/error\.diagnosis\.network/)
    expect(updateProviderMock).toHaveBeenCalledWith({ isEnabled: false })
    expect(enableProviderMock).not.toHaveBeenCalled()
  })

  it('retries only the model batch that did not persist', async () => {
    const models = Array.from({ length: 501 }, (_, index) => createModel(`model-${index}`))
    fetchResolvedProviderModelsMock.mockResolvedValue({ models })
    createModelsMock
      .mockImplementationOnce(async (dtos: Array<{ modelId: string; name: string }>) =>
        dtos.map((dto) => ({ ...createModel(dto.modelId), name: dto.name }))
      )
      .mockRejectedValueOnce(new Error('second batch failed'))
      .mockImplementationOnce(async (dtos: Array<{ modelId: string; name: string }>) =>
        dtos.map((dto) => ({ ...createModel(dto.modelId), name: dto.name }))
      )

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('model-0')
    fireEvent.click(screen.getByRole('button', { name: 'common.select_all' }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.models.manage.operation_failed')
    expect(screen.getByRole('alert')).not.toHaveTextContent('second batch failed')
    expect(screen.getByRole('heading', { name: /settings\.provider\.api_setup\.models_title/ })).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: /settings\.provider\.api_setup\.verify_and_enable/ })
    ).not.toBeInTheDocument()
    expect(createModelsMock).toHaveBeenCalledTimes(2)
    expect(createModelsMock.mock.calls[0]?.[0]).toHaveLength(500)
    expect(createModelsMock.mock.calls[1]?.[0]).toHaveLength(1)
    expect(checkApiMock).not.toHaveBeenCalled()
    expect(enableProviderMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    await waitFor(() => expect(createModelsMock).toHaveBeenCalledTimes(3))
    expect(createModelsMock.mock.calls[2]?.[0]).toEqual([
      { providerId: 'openai', modelId: 'model-500', name: 'model-500' }
    ])
    expect(
      await screen.findByRole('heading', { name: /settings\.provider\.api_setup\.verify_and_enable/ })
    ).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'settings.provider.api_setup.done' })).toBeVisible()
  })

  it('adds high-cost models without probing or enabling the provider', async () => {
    getModelHealthCheckSkipReasonMock.mockReturnValue({ kind: 'generation_cost', output: 'image' })

    render(<ProviderApiSetupDialog providerId="openai" initialStep="models" onClose={vi.fn()} />)

    await screen.findAllByText('alpha')
    fireEvent.click(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0])
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.progress.add_models' }))

    expect(
      await screen.findByRole('heading', { name: /settings\.provider\.api_setup\.verify_and_enable/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('listitem', {
        name: 'settings.provider.api_setup.progress.add_models common.success'
      })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'settings.provider.api_setup.verify_and_enable' })
    ).not.toBeInTheDocument()
    const skippedCheckStep = screen.getByRole('listitem', {
      name: 'settings.provider.api_setup.progress.check_model settings.models.check.status_skipped'
    })
    expect(within(skippedCheckStep).getByText('settings.provider.api_setup.manual_description')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.back_to_models' }))
    expect(screen.getByRole('heading', { name: /settings\.provider\.api_setup\.models_title/ })).toBeInTheDocument()
    expect(screen.getAllByLabelText('settings.provider.api_setup.select_model')[0]).toBeChecked()
    expect(createModelsMock).toHaveBeenCalledTimes(1)
    expect(checkApiMock).not.toHaveBeenCalled()
    expect(enableProviderMock).not.toHaveBeenCalled()
  })
})

it('does not expose a newly saved key when returning to the editor', async () => {
  render(<ProviderApiSetupDialog providerId="openai" initialStep="api-key" onClose={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), { target: { value: 'sk-fixture-new' } })
  fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.next' }))
  await screen.findAllByText('alpha')
  fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
  const input = screen.getByLabelText('settings.provider.api_key.label')
  expect(input).toHaveValue('')
  expect(input).toHaveAttribute('placeholder', '••••••••')
})
