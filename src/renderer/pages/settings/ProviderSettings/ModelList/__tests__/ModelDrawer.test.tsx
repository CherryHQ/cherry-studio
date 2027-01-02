import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'

import AddModelDrawer from '../ModelDrawer/AddModelDrawer'
import EditModelDrawer from '../ModelDrawer/EditModelDrawer'

const useProviderMock = vi.fn()
const useModelsMock = vi.fn()
const createModelMock = vi.fn()
const updateModelMock = vi.fn()
const toastSuccessMock = vi.fn()
const toastErrorMock = vi.fn()

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequest }, useIpcOn: vi.fn() }))

const { dataApiGetMock } = vi.hoisted(() => ({ dataApiGetMock: vi.fn() }))
vi.mock('@data/DataApiService', () => ({
  dataApiService: { get: dataApiGetMock, post: vi.fn() }
}))

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })

  return { promise, resolve }
}

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  const translations: Record<string, string> = {
    'settings.models.add.context_window.label': 'Context window',
    'settings.models.add.max_input_tokens.label': 'Max input tokens',
    'settings.models.add.max_output_tokens.label': 'Max output tokens',
    'settings.models.add.max_output_tokens.placeholder': 'e.g. 65536',
    'settings.models.add.quick_presets': 'Quick presets'
  }

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => translations[key] ?? key
    })
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Button: ({ children, onClick, type = 'button', form, loading, disabled, ...props }: any) => (
      <button
        type={type}
        form={form}
        disabled={disabled || loading}
        data-loading={loading}
        onClick={onClick}
        {...props}>
        {children}
      </button>
    ),
    Switch: ({ checked, onCheckedChange, ...props }: any) => (
      <button type="button" role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)} {...props}>
        {String(checked)}
      </button>
    ),
    Tooltip: ({ children, content }: any) => <span aria-label={content}>{children}</span>,
    WarnTooltip: () => <span>warn</span>
  }
})

vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: (...args: any[]) => toastSuccessMock(...args),
    error: (...args: any[]) => toastErrorMock(...args)
  }
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: any[]) => useModelsMock(...args),
  useModelMutations: () => ({
    createModel: (...args: any[]) => createModelMock(...args),
    updateModel: (...args: any[]) => updateModelMock(...args)
  })
}))

vi.mock('@renderer/components/icons/CopyIcon', () => ({
  default: () => <span>copy-icon</span>
}))

vi.mock('../../primitives/ProviderSettingsDrawer', () => ({
  default: ({ open, title, children, footer }: any) =>
    open ? (
      <div data-testid="provider-settings-drawer">
        <div>{title}</div>
        {children}
        {footer}
      </div>
    ) : null
}))

describe('Model drawers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcRequest.mockImplementation((route: string) =>
      route === 'app.get_info' ? Promise.resolve({}) : Promise.resolve(undefined)
    )

    useModelsMock.mockReturnValue({ models: [] })
    dataApiGetMock.mockResolvedValue([])
  })

  it('supplies intrinsic providerReasoning controls on OpenRouter manual add without calling listModels for other providers', async () => {
    const controls = [{ kind: 'effort' as const, values: ['max', 'xhigh', 'high'], default: 'max' as const }]
    useProviderMock.mockReturnValue({
      provider: { id: 'openrouter', presetProviderId: 'openrouter', name: 'OpenRouter' }
    })
    ipcRequest.mockImplementation((route: string) =>
      route === 'ai.provider.model.list'
        ? Promise.resolve({
            models: [
              {
                apiModelId: 'stealth/crouton-alpha',
                reasoning: { controls, selectableEfforts: ['max', 'xhigh', 'high'], defaultEffort: 'max' }
              }
            ]
          })
        : Promise.resolve(undefined)
    )

    render(<AddModelDrawer providerId="openrouter" open prefill={null} onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'stealth/crouton-alpha' }
    })
    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openrouter',
        modelId: 'stealth/crouton-alpha',
        providerReasoning: { controls }
      })
    )
  })

  it('renders the legacy add drawer without the inner panel shell and submits through the local drawer form', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })
    const onClose = vi.fn()
    const onSuccess = vi.fn()

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={onClose} onSuccess={onSuccess} />)

    expect(screen.getByTestId('provider-settings-model-add-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('provider-settings-model-add-drawer-content')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.add.endpoint_type.tooltip')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'alpha-model' }
    })
    fireEvent.change(screen.getByLabelText('settings.models.add.model_name.label'), {
      target: { value: 'Alpha Model' }
    })
    fireEvent.change(screen.getByLabelText('settings.models.add.group_name.label'), {
      target: { value: 'Alpha' }
    })
    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        modelId: 'alpha-model',
        name: 'Alpha Model',
        group: 'Alpha',
        endpointTypes: undefined
      })
    )
    expect(createModelMock.mock.calls[0][0]).not.toHaveProperty('inputModalities')
    expect(onSuccess).toHaveBeenCalledWith(['openai::alpha-model'])
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each(['nvidia/nvclip', 'nvidia/embed-qa-4', 'nvidia/nvclip, nvidia/embed-qa-4'])(
    'leaves catalog classification to the registry for manually typed %s',
    async (input) => {
      useProviderMock.mockReturnValue({ provider: { id: 'nvidia', name: 'NVIDIA' } })
      render(<AddModelDrawer providerId="nvidia" open prefill={null} onClose={vi.fn()} />)

      fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), { target: { value: input } })
      await act(async () => {
        fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
      })

      expect(createModelMock.mock.calls.map(([dto]) => dto.modelId)).toEqual(input.split(', '))
      for (const [dto] of createModelMock.mock.calls) {
        expect(dto).not.toHaveProperty('capabilities')
        expect(dto).not.toHaveProperty('inputModalities')
        expect(dto).not.toHaveProperty('outputModalities')
      }
    }
  )

  it.each([
    { action: 'selecting Text', choices: ['text'] },
    { action: 'turning Reasoning on and off', choices: ['reasoning', 'reasoning'] }
  ])('submits an explicit empty capability override after $action', async ({ choices }) => {
    useProviderMock.mockReturnValue({ provider: { id: 'nvidia', name: 'NVIDIA' } })
    render(<AddModelDrawer providerId="nvidia" open prefill={null} onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'nvidia/nvclip' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    for (const choice of choices) {
      fireEvent.click(screen.getByRole('button', { name: `models.type.${choice}` }))
    }
    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock.mock.calls[0][0]).toHaveProperty('capabilities', [])
  })

  it('marks only the model ID as required and blocks empty submission', () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)

    const modelIdInput = screen.getByLabelText('settings.models.add.model_id.label')

    expect(screen.getByText('*')).toBeInTheDocument()
    expect(modelIdInput).toBeRequired()
    expect(screen.getByLabelText('settings.models.add.model_name.label')).not.toBeRequired()
    expect(screen.getByLabelText('settings.models.add.group_name.label')).not.toBeRequired()
    fireEvent.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))

    expect(screen.getByText('settings.models.add.model_id.required')).toBeInTheDocument()
    expect(modelIdInput).toHaveFocus()
    expect(createModelMock).not.toHaveBeenCalled()
  })

  it('creates a New API model with multiple endpoint types', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: { id: 'new-api', name: 'New API' }
    })

    render(<AddModelDrawer providerId="new-api" open prefill={null} onClose={vi.fn()} />)

    expect(screen.getByTestId('provider-settings-model-add-dialog')).toBeInTheDocument()
    const endpointField = screen.getByTestId('provider-settings-model-endpoint-type-field')
    const endpointSelect = within(endpointField).getByRole('combobox')
    expect(endpointSelect).toHaveTextContent('endpoint_type.openai')
    expect(screen.queryByText('settings.models.add.purpose.label')).not.toBeInTheDocument()

    await user.click(endpointSelect)
    await user.click(await screen.findByRole('option', { name: 'endpoint_type.anthropic' }))
    await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'claude-4-sonnet')
    await user.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'new-api',
        modelId: 'claude-4-sonnet',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
    )
  })

  it.each([
    [/settings\.models\.add\.purpose\.image_edit\.label/, [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]],
    [
      /settings\.models\.add\.purpose\.image_generation_and_edit\.label/,
      [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]
    ]
  ] as const)('saves the selected image endpoints for a custom model (%s)', async (name, endpointTypes) => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.example.com' }
        }
      }
    })

    render(<AddModelDrawer providerId="custom-provider" open prefill={null} onClose={vi.fn()} />)

    await user.click(screen.getByRole('radio', { name }))
    await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'image-editor')
    await user.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'custom-provider',
        modelId: 'image-editor',
        endpointTypes,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        inputModalities: [MODALITY.IMAGE],
        outputModalities: [MODALITY.IMAGE]
      })
    )
  })

  it('adds a custom chat model without purpose choices in the simplified flow', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.example.com' }
        }
      }
    })

    render(
      <AddModelDrawer providerId="custom-provider" open prefill={null} onClose={vi.fn()} showPurposeSelection={false} />
    )

    expect(screen.queryByText('settings.models.add.purpose.label')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'chat-model')
    await user.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'custom-provider',
        modelId: 'chat-model',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
    )
  })

  it('saves independent model type, capability, and input-modality selections when adding', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'custom-image-model' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    fireEvent.click(screen.getByRole('button', { name: 'models.type.image' }))
    fireEvent.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
    fireEvent.click(screen.getByRole('button', { name: 'models.type.audio' }))

    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.REASONING],
        inputModalities: [MODALITY.AUDIO]
      })
    )
  })

  it('preserves an explicitly emptied input-modality selection when adding', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'explicit-text-model' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    fireEvent.click(screen.getByRole('button', { name: 'models.type.audio' }))
    fireEvent.click(screen.getByRole('button', { name: 'models.type.audio' }))

    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({ inputModalities: [] }))
    expect(createModelMock.mock.calls[0][0]).not.toHaveProperty('capabilities')
  })

  it('keeps the add-model submit disabled while creating and shows one inline error on failure', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })
    let rejectCreate!: (error: Error) => void
    createModelMock.mockReturnValue(
      new Promise((_, reject) => {
        rejectCreate = reject
      })
    )

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'alpha-model' }
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))
    })

    expect(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /common\.cancel/i })).toBeDisabled()

    await act(async () => {
      rejectCreate(new Error('create failed'))
    })

    expect(screen.getByRole('alert')).toHaveTextContent('settings.models.manage.operation_failed')
    expect(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i })).not.toBeDisabled()
  })

  it('loads edit values, shows more settings, and auto-saves edits on the existing mutation path', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::claude-4-sonnet',
            providerId: 'openai',
            name: 'claude-4-sonnet',
            group: 'Anthropic',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    expect(screen.getByLabelText('settings.models.add.model_name.label')).toHaveValue('claude-4-sonnet')
    const modelIdInput = screen.getByLabelText('settings.models.add.model_id.label')
    expect(modelIdInput).toHaveValue('claude-4-sonnet')
    expect(modelIdInput).toHaveAttribute('readonly')
    expect(modelIdInput).not.toBeDisabled()
    expect(screen.getByTestId('provider-settings-model-edit-drawer-content')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /common\.save/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /common\.cancel/i })).not.toBeInTheDocument()

    expect(screen.getByTestId('provider-settings-model-more-settings')).toBeInTheDocument()

    await act(async () => {
      const inputPrice = screen.getByLabelText('models.price.input')
      fireEvent.change(inputPrice, {
        target: { value: '12.5' }
      })
      fireEvent.blur(inputPrice)
    })
    expect(updateModelMock).toHaveBeenCalledWith(
      'openai',
      'claude-4-sonnet',
      expect.objectContaining({
        pricing: expect.objectContaining({
          input: expect.objectContaining({ perMillionTokens: 12.5 })
        })
      })
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'settings.models.add.supported_text_delta.label' }))
    })
    expect(updateModelMock).toHaveBeenCalledWith(
      'openai',
      'claude-4-sonnet',
      expect.objectContaining({
        supportsStreaming: false
      })
    )

    await act(async () => {
      const modelName = screen.getByLabelText('settings.models.add.model_name.label')
      fireEvent.change(modelName, {
        target: { value: 'Claude 4 Sonnet Updated' }
      })
      fireEvent.blur(modelName)
    })
    expect(updateModelMock).toHaveBeenCalledWith(
      'openai',
      'claude-4-sonnet',
      expect.objectContaining({
        name: 'Claude 4 Sonnet Updated'
      })
    )
  })

  it('auto-saves an atomic image-generation mapping from the custom model purpose surface', async () => {
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' }
        }
      }
    })

    render(
      <EditModelDrawer
        providerId="custom-provider"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'custom-provider::image-model',
            providerId: 'custom-provider',
            name: 'Image Model',
            capabilities: [],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('radio', { name: /settings\.models\.add\.purpose\.image_generation\.label/ }))
    })

    expect(updateModelMock).toHaveBeenCalledWith(
      'custom-provider',
      'image-model',
      expect.objectContaining({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        outputModalities: [MODALITY.IMAGE]
      })
    )
  })

  it.each([
    ['image_edit', true],
    ['image_edit', false],
    ['image_generation_and_edit', true],
    ['image_generation_and_edit', false]
  ] as const)('restores the chat Vision setting after reopening %s (Vision: %s)', async (purpose, vision) => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' } }
      }
    })
    const chat: Model = {
      id: 'custom-provider::chat-model',
      providerId: 'custom-provider',
      name: 'Chat Model',
      capabilities: [],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
      inputModalities: vision ? [MODALITY.IMAGE] : [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    const props = { providerId: 'custom-provider', open: true, onClose: vi.fn() }
    const view = render(<EditModelDrawer {...props} model={chat} />)
    await user.click(screen.getByRole('radio', { name: new RegExp(`purpose\\.${purpose}\\.label`) }))
    await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
    const edited = { ...chat, ...updateModelMock.mock.lastCall?.[2] }
    expect(edited.inputModalities).toContain(MODALITY.IMAGE)
    view.unmount()
    updateModelMock.mockClear()

    render(<EditModelDrawer {...props} model={edited} />)
    await user.click(screen.getByRole('radio', { name: /purpose\.chat\.label/ }))
    await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
    expect(updateModelMock.mock.lastCall?.[2].inputModalities).toEqual(chat.inputModalities)
    expect(screen.getByRole('button', { name: 'models.type.vision' })).toHaveAttribute('aria-pressed', String(vision))
  })

  it('saves explicit Vision when adding an image editor and honors the latest choice when switching purposes', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' } }
      }
    })
    const props = { providerId: 'custom-provider', open: true, onClose: vi.fn() }
    const view = render(<AddModelDrawer {...props} prefill={null} />)
    await user.click(screen.getByRole('radio', { name: /purpose\.image_edit\.label/ }))
    await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'editor')
    await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    const vision = () => screen.getByRole('button', { name: 'models.type.vision' })
    await user.click(vision())
    await user.click(screen.getByRole('button', { name: /settings\.models\.add\.add_model/i }))
    await waitFor(() => expect(createModelMock).toHaveBeenCalled())
    const saved = createModelMock.mock.lastCall?.[0]
    expect(saved.capabilities).toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
    view.unmount()

    render(<EditModelDrawer {...props} model={{ ...saved, id: 'custom-provider::editor' }} />)
    expect(vision()).toHaveAttribute('aria-pressed', 'true')
    await user.click(vision())
    expect(updateModelMock.mock.lastCall?.[2].capabilities).not.toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
    expect(updateModelMock.mock.lastCall?.[2].inputModalities).toContain(MODALITY.IMAGE)
    await user.click(screen.getByRole('radio', { name: /purpose\.image_generation_and_edit\.label/ }))
    await user.click(screen.getByRole('radio', { name: /purpose\.chat\.label/ }))
    expect(updateModelMock.mock.lastCall?.[2].inputModalities).not.toContain(MODALITY.IMAGE)
    expect(vision()).toHaveAttribute('aria-pressed', 'false')
    await user.click(screen.getByRole('radio', { name: /purpose\.image_edit\.label/ }))
    await user.click(vision())
    expect(updateModelMock.mock.lastCall?.[2].capabilities).toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
    await user.click(screen.getByRole('radio', { name: /purpose\.image_generation\.label/ }))
    expect(updateModelMock.mock.lastCall?.[2].inputModalities).toContain(MODALITY.IMAGE)
  })

  it.each([false, true])('drops edit-only image input on autosave (recognition enabled: %s)', async (recognition) => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' } }
      }
    })
    render(
      <EditModelDrawer
        providerId="custom-provider"
        open
        onClose={vi.fn()}
        model={{
          id: 'custom-provider::image-model',
          providerId: 'custom-provider',
          name: 'Image Model',
          capabilities: [
            MODEL_CAPABILITY.IMAGE_GENERATION,
            ...(recognition ? [MODEL_CAPABILITY.IMAGE_RECOGNITION] : [])
          ],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
          inputModalities: [MODALITY.IMAGE, MODALITY.AUDIO],
          outputModalities: [MODALITY.IMAGE],
          supportsStreaming: false,
          isEnabled: true,
          isHidden: false
        }}
      />
    )

    expect(screen.getByRole('radio', { name: /purpose\.image_generation_and_edit\.label/ })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: /purpose\.image_generation\.label/ }))
    expect(updateModelMock).toHaveBeenLastCalledWith(
      'custom-provider',
      'image-model',
      expect.objectContaining({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        inputModalities: recognition ? [MODALITY.IMAGE, MODALITY.AUDIO] : [MODALITY.AUDIO]
      })
    )
  })

  it('does not overwrite the saved chat endpoint when opening the edit drawer', async () => {
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom Provider',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.example.com' },
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' }
        }
      }
    })

    render(
      <EditModelDrawer
        providerId="custom-provider"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'custom-provider::custom-openai-model',
            providerId: 'custom-provider',
            name: 'Custom OpenAI Model',
            capabilities: [],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
            supportsStreaming: true
          } as any
        }
      />
    )

    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'settings.models.add.purpose.chat_protocol' })).toHaveTextContent(
        'settings.provider.more_endpoints.openai_chat'
      )
    })
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('keeps model type, capabilities, and input modalities independently editable', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::custom-embedding',
            providerId: 'openai',
            name: 'Custom Embedding',
            group: 'Custom',
            capabilities: [MODEL_CAPABILITY.EMBEDDING],
            inputModalities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    const imageType = screen.getByRole('button', { name: 'models.type.image' })
    const reasoning = screen.getByRole('button', { name: 'models.type.reasoning' })
    const videoInput = screen.getByRole('button', { name: 'models.type.video' })
    expect(imageType).not.toBeDisabled()
    expect(reasoning).not.toBeDisabled()
    expect(videoInput).not.toBeDisabled()

    await act(async () => {
      fireEvent.click(imageType)
    })
    expect(updateModelMock).toHaveBeenLastCalledWith(
      'openai',
      'custom-embedding',
      expect.objectContaining({
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        inputModalities: []
      })
    )

    await act(async () => {
      fireEvent.click(reasoning)
    })
    expect(updateModelMock).toHaveBeenLastCalledWith(
      'openai',
      'custom-embedding',
      expect.objectContaining({
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.REASONING],
        inputModalities: []
      })
    )

    await act(async () => {
      fireEvent.click(videoInput)
    })
    expect(updateModelMock).toHaveBeenLastCalledWith(
      'openai',
      'custom-embedding',
      expect.objectContaining({
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION, MODEL_CAPABILITY.REASONING],
        inputModalities: [MODALITY.VIDEO]
      })
    )
  })

  it('serializes edit auto-saves and keeps the latest form snapshot', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })
    const firstSave = deferred<void>()
    updateModelMock.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined)

    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::claude-4-sonnet',
            providerId: 'openai',
            name: 'claude-4-sonnet',
            group: 'Anthropic',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      const inputPrice = screen.getByLabelText('models.price.input')
      fireEvent.change(inputPrice, {
        target: { value: '12.5' }
      })
      fireEvent.blur(inputPrice)
    })

    expect(updateModelMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      const outputPrice = screen.getByLabelText('models.price.output')
      fireEvent.change(outputPrice, {
        target: { value: '7.25' }
      })
      fireEvent.blur(outputPrice)
    })

    expect(updateModelMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstSave.resolve()
      await firstSave.promise
      await Promise.resolve()
    })

    expect(updateModelMock).toHaveBeenCalledTimes(2)
    expect(updateModelMock.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        pricing: expect.objectContaining({
          input: expect.objectContaining({ perMillionTokens: 12.5 }),
          output: expect.objectContaining({ perMillionTokens: 7.25 })
        })
      })
    )
  })

  it('does not save a new model edit into an older in-flight model', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })
    const firstSave = deferred<void>()
    updateModelMock.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined)

    const { rerender } = render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::model-a',
            providerId: 'openai',
            name: 'Model A',
            group: 'Group A',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      const modelName = screen.getByLabelText('settings.models.add.model_name.label')
      fireEvent.change(modelName, {
        target: { value: 'Model A Updated' }
      })
      fireEvent.blur(modelName)
    })

    rerender(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::model-b',
            providerId: 'openai',
            name: 'Model B',
            group: 'Group B',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      const modelName = screen.getByLabelText('settings.models.add.model_name.label')
      fireEvent.change(modelName, {
        target: { value: 'Model B Updated' }
      })
      fireEvent.blur(modelName)
    })

    expect(updateModelMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstSave.resolve()
      await firstSave.promise
      await Promise.resolve()
    })

    expect(updateModelMock).toHaveBeenCalledTimes(2)
    expect(updateModelMock.mock.calls[0]).toEqual([
      'openai',
      'model-a',
      expect.objectContaining({ name: 'Model A Updated' })
    ])
    expect(updateModelMock.mock.calls[1]).toEqual([
      'openai',
      'model-b',
      expect.objectContaining({ name: 'Model B Updated' })
    ])
  })

  it('preserves pending auto-saves for the previous model when switching models', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })
    const firstSave = deferred<void>()
    updateModelMock.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined)

    const { rerender } = render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::model-a',
            providerId: 'openai',
            name: 'Model A',
            group: 'Group A',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      const inputPrice = screen.getByLabelText('models.price.input')
      fireEvent.change(inputPrice, {
        target: { value: '1.5' }
      })
      fireEvent.blur(inputPrice)
    })
    expect(updateModelMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      const outputPrice = screen.getByLabelText('models.price.output')
      fireEvent.change(outputPrice, {
        target: { value: '2.5' }
      })
      fireEvent.blur(outputPrice)
    })
    expect(updateModelMock).toHaveBeenCalledTimes(1)

    rerender(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::model-b',
            providerId: 'openai',
            name: 'Model B',
            group: 'Group B',
            capabilities: [],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    await act(async () => {
      firstSave.resolve()
      await firstSave.promise
      await Promise.resolve()
    })

    expect(updateModelMock).toHaveBeenCalledTimes(2)
    expect(updateModelMock.mock.calls[1]).toEqual([
      'openai',
      'model-a',
      expect.objectContaining({
        pricing: expect.objectContaining({
          input: expect.objectContaining({ perMillionTokens: 1.5 }),
          output: expect.objectContaining({ perMillionTokens: 2.5 })
        })
      })
    ])
  })

  it('auto-saves New API endpoint type changes from the edit drawer', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: { id: 'new-api', name: 'New API' }
    })

    render(
      <EditModelDrawer
        providerId="new-api"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'new-api::claude-4-sonnet',
            providerId: 'new-api',
            name: 'claude-4-sonnet',
            group: 'Anthropic',
            capabilities: [],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    const endpointField = screen.getByTestId('provider-settings-model-endpoint-type-field')
    expect(within(endpointField).getByRole('button', { name: 'endpoint_type.openai-response' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(updateModelMock).not.toHaveBeenCalled()

    await user.click(within(endpointField).getByRole('button', { name: 'endpoint_type.openai' }))

    expect(updateModelMock).toHaveBeenCalledWith(
      'new-api',
      'claude-4-sonnet',
      expect.objectContaining({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
    )
  })

  it('shows and preserves the image-edit endpoint when adding another endpoint type', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'cherryin', name: 'CherryIN' }
    })

    render(
      <EditModelDrawer
        providerId="cherryin"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'cherryin::qwen-image-edit',
            providerId: 'cherryin',
            name: 'qwen-image-edit',
            group: 'Image',
            capabilities: [],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    const endpointField = screen.getByTestId('provider-settings-model-endpoint-type-field')
    expect(within(endpointField).getByText('endpoint_type.image-edit')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(within(endpointField).getByRole('button', { name: 'endpoint_type.openai' }))
    })

    expect(updateModelMock).toHaveBeenCalledWith(
      'cherryin',
      'qwen-image-edit',
      expect.objectContaining({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]
      })
    )
  })

  it('allows clearing the last endpoint type from the edit drawer', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'cherryin', name: 'CherryIN' }
    })

    render(
      <EditModelDrawer
        providerId="cherryin"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'cherryin::claude-4-sonnet',
            providerId: 'cherryin',
            name: 'claude-4-sonnet',
            group: 'Anthropic',
            capabilities: [],
            endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
            supportsStreaming: true,
            pricing: {
              input: { perMillionTokens: 0, currency: 'USD' },
              output: { perMillionTokens: 0, currency: 'USD' }
            }
          } as any
        }
      />
    )

    const responseEndpointButton = within(screen.getByTestId('provider-settings-model-endpoint-type-field')).getByRole(
      'button',
      { name: 'endpoint_type.openai-response' }
    )
    expect(responseEndpointButton).not.toHaveAttribute('aria-disabled')

    await act(async () => {
      fireEvent.click(responseEndpointButton)
    })

    expect(updateModelMock).toHaveBeenCalledWith(
      'cherryin',
      'claude-4-sonnet',
      expect.objectContaining({ endpointTypes: [] })
    )
  })

  it('persists a selected model setting and custom changes', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))

    const contextGroup = screen.getByRole('group', {
      name: 'Context window Quick presets'
    })
    const maxInputGroup = screen.getByRole('group', {
      name: 'Max input tokens Quick presets'
    })
    const maxOutputGroup = screen.getByRole('group', {
      name: 'Max output tokens Quick presets'
    })
    const contextPreset = within(contextGroup).getByRole('button', { name: /200K \(200000\)/ })
    const maxInputPreset = within(maxInputGroup).getByRole('button', { name: /512K \(512000\)/ })
    const maxOutputPreset = within(maxOutputGroup).getByRole('button', { name: /256K \(256000\)/ })

    await user.click(contextPreset)
    await user.click(maxInputPreset)
    await user.click(maxOutputPreset)

    expect(screen.getByLabelText('Context window')).toHaveValue('200000')
    expect(screen.getByLabelText('Max input tokens')).toHaveValue('512000')
    expect(screen.getByLabelText('Max output tokens')).toHaveValue('256000')
    expect(contextPreset).toHaveAttribute('aria-pressed', 'true')
    expect(maxInputPreset).toHaveAttribute('aria-pressed', 'true')
    expect(maxOutputPreset).toHaveAttribute('aria-pressed', 'true')

    const contextInput = screen.getByLabelText('Context window')
    await user.clear(contextInput)
    await user.type(contextInput, '777777')

    expect(screen.getByLabelText('Context window')).toHaveValue('777777')
    expect(contextPreset).toHaveAttribute('aria-pressed', 'false')
  })

  it('submits the exact values selected from token limit presets', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(<AddModelDrawer providerId="openai" open prefill={null} onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))

    await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'preset-model')
    await user.click(screen.getByRole('button', { name: /512K \(524288\)/ }))
    await user.click(screen.getByRole('button', { name: 'Max input tokens: 1M (1000000)' }))
    await user.click(
      within(
        screen.getByRole('group', {
          name: 'Max output tokens Quick presets'
        })
      ).getByRole('button', { name: /128K \(128000\)/ })
    )
    await user.click(screen.getByRole('button', { name: 'settings.models.add.add_model' }))

    await waitFor(() =>
      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'openai',
          modelId: 'preset-model',
          contextWindow: 524288,
          maxInputTokens: 1000000,
          maxOutputTokens: 128000
        })
      )
    )
  })

  it('auto-saves preset and manually entered token limits from the edit drawer', async () => {
    const user = userEvent.setup()
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' }
    })

    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={
          {
            id: 'openai::preset-model',
            providerId: 'openai',
            name: 'preset-model',
            group: 'OpenAI',
            capabilities: [],
            supportsStreaming: true
          } as any
        }
      />
    )

    await user.click(screen.getByRole('button', { name: /512K \(524288\)/ }))
    await user.click(screen.getByRole('button', { name: 'Max input tokens: 256K (256000)' }))
    await user.click(screen.getByRole('button', { name: /64K \(65536\)/ }))

    await waitFor(() => {
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ contextWindow: 524288 })
      )
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ maxInputTokens: 256000 })
      )
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ maxOutputTokens: 65536 })
      )
    })

    const contextInput = screen.getByLabelText('Context window')
    const maxInput = screen.getByLabelText('Max input tokens')
    const maxOutput = screen.getByLabelText('Max output tokens')

    await user.clear(contextInput)
    await user.type(contextInput, '777777')
    await user.click(maxInput)
    await user.clear(maxInput)
    await user.type(maxInput, '666666')
    await user.click(maxOutput)
    await user.clear(maxOutput)
    await user.type(maxOutput, '555555')
    await user.tab()

    await waitFor(() => {
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ contextWindow: 777777 })
      )
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ maxInputTokens: 666666 })
      )
      expect(updateModelMock).toHaveBeenCalledWith(
        'openai',
        'preset-model',
        expect.objectContaining({ maxOutputTokens: 555555 })
      )
    })
  })
})
