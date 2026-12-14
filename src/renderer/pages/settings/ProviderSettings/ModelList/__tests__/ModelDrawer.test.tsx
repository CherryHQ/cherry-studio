import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'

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

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture ??= () => false
  Element.prototype.scrollIntoView = vi.fn()
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    reject = promiseReject
    resolve = promiseResolve
  })

  return { promise, resolve, reject }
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
  })

  it('renders the legacy add drawer without the inner panel shell and submits through the local drawer form', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', name: 'OpenAI' }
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

  it('marks only the model ID as required and blocks empty submission', () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', name: 'OpenAI' }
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

  describe('custom OpenAI chat protocol', () => {
    const protocol = { name: 'settings.models.add.purpose.chat_protocol' }
    const responses = 'settings.provider.more_endpoints.openai_responses'

    beforeEach(() => {
      useProviderMock.mockReturnValue({
        provider: {
          id: 'custom-provider',
          name: 'Custom Provider',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' } }
        }
      })
    })

    it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_RESPONSES])(
      'creates a model with only %s',
      async (endpoint) => {
        const user = userEvent.setup()
        render(<AddModelDrawer providerId="custom-provider" open prefill={null} onClose={vi.fn()} />)

        const select = screen.getByRole('combobox', protocol)
        expect(select).toHaveTextContent('settings.provider.more_endpoints.openai_chat')
        if (endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES) {
          await user.click(select)
          await user.click(await screen.findByRole('option', { name: responses }))
        }
        await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'chat-model')
        await user.click(screen.getByRole('button', { name: 'settings.models.add.add_model' }))

        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({ endpointTypes: [endpoint] }))
      }
    )

    it.each([
      { capabilities: [MODEL_CAPABILITY.EMBEDDING], endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS] },
      { capabilities: [MODEL_CAPABILITY.RERANK], endpointTypes: undefined },
      { capabilities: [], endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS] },
      { capabilities: [], endpointTypes: [ENDPOINT_TYPE.JINA_RERANK] },
      { capabilities: [], endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_EMBEDDINGS] }
    ])(
      'hides chat protocol and preserves endpoints on rename for $capabilities with $endpointTypes',
      async (fields) => {
        const model = {
          id: 'custom-provider::custom-model' as const,
          providerId: 'custom-provider',
          name: 'Custom Model',
          supportsStreaming: true,
          isEnabled: true,
          isHidden: false,
          ...fields
        }
        render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

        const name = screen.getByLabelText('settings.models.add.model_name.label')
        expect(name).toHaveValue(model.name)
        expect(screen.getByText('settings.models.add.purpose.label')).toBeInTheDocument()
        expect(screen.queryByRole('combobox', protocol)).not.toBeInTheDocument()

        await act(async () => {
          fireEvent.change(name, { target: { value: 'Renamed Model' } })
          fireEvent.blur(name)
        })
        expect(updateModelMock).toHaveBeenCalledWith(
          model.providerId,
          'custom-model',
          expect.objectContaining({ name: 'Renamed Model' })
        )
        expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('endpointTypes')
      }
    )

    it.each([
      { type: 'models.type.embedding', capability: MODEL_CAPABILITY.EMBEDDING },
      { type: 'models.type.rerank', capability: MODEL_CAPABILITY.RERANK }
    ])('hides chat protocol and drops Responses when switching to $type in Add', async ({ type, capability }) => {
      const user = userEvent.setup()
      render(<AddModelDrawer providerId="custom-provider" open prefill={null} onClose={vi.fn()} />)

      await user.click(screen.getByRole('combobox', protocol))
      await user.click(await screen.findByRole('option', { name: responses }))
      await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
      await user.click(screen.getByRole('button', { name: type }))
      const protocolVisible = screen.queryByRole('combobox', protocol) != null

      await user.type(screen.getByLabelText('settings.models.add.model_id.label'), 'custom-model')
      await user.click(screen.getByRole('button', { name: 'settings.models.add.add_model' }))

      expect.soft(protocolVisible).toBe(false)
      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
          capabilities: [capability]
        })
      )
    })

    const chatModel = {
      id: 'custom-provider::chat-model' as const,
      providerId: 'custom-provider',
      name: 'Chat Model',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    }
    it('saves Responses once and restores the selection when editing again', async () => {
      const user = userEvent.setup()
      const model = chatModel
      const { unmount } = render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('combobox', protocol))
      await user.click(await screen.findByRole('option', { name: responses }))
      expect(updateModelMock).toHaveBeenCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
      )

      unmount()
      const saved = { ...model, endpointTypes: updateModelMock.mock.calls[0][2].endpointTypes }
      render(<EditModelDrawer providerId={model.providerId} open model={saved} onClose={vi.fn()} />)
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent(responses)
      expect(updateModelMock).toHaveBeenCalledTimes(1)
    })

    it.each([
      { type: 'models.type.embedding', capability: MODEL_CAPABILITY.EMBEDDING },
      { type: 'models.type.rerank', capability: MODEL_CAPABILITY.RERANK },
      { type: 'models.type.image', capability: MODEL_CAPABILITY.IMAGE_GENERATION }
    ])('resets newly selected Responses when switching to $type in Edit', async ({ type, capability }) => {
      const user = userEvent.setup()
      render(<EditModelDrawer providerId={chatModel.providerId} open model={chatModel} onClose={vi.fn()} />)

      await user.click(screen.getByRole('combobox', protocol))
      await user.click(await screen.findByRole('option', { name: responses }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
      )

      await user.click(screen.getByRole('button', { name: type }))
      expect(screen.queryByRole('combobox', protocol)).not.toBeInTheDocument()
      expect.soft(updateModelMock).toHaveBeenLastCalledWith(
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({
          capabilities: [capability],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )

      await user.click(screen.getByRole('button', { name: 'models.type.text' }))
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent('settings.provider.more_endpoints.openai_chat')
    })

    it('resets saved Responses when changing a reopened model to Embedding', async () => {
      const user = userEvent.setup()
      const model = { ...chatModel, endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] }
      render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      expect(screen.queryByRole('combobox', protocol)).not.toBeInTheDocument()
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({
          capabilities: [MODEL_CAPABILITY.EMBEDDING],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )
    })

    const responsesModel = { ...chatModel, endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] }

    it('retries the endpoint reset after switching newly selected Responses to Embedding fails', async () => {
      const user = userEvent.setup()
      updateModelMock
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('save failed'))
        .mockResolvedValueOnce(undefined)
      render(<EditModelDrawer providerId={chatModel.providerId} open model={chatModel} onClose={vi.fn()} />)

      await user.click(screen.getByRole('combobox', protocol))
      await user.click(await screen.findByRole('option', { name: responses }))
      expect(updateModelMock).toHaveBeenCalledWith(
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
      )

      const embeddingReset = expect.objectContaining({
        capabilities: [MODEL_CAPABILITY.EMBEDDING],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
      expect(updateModelMock).toHaveBeenNthCalledWith(2, chatModel.providerId, 'chat-model', embeddingReset)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      expect(updateModelMock).toHaveBeenNthCalledWith(3, chatModel.providerId, 'chat-model', embeddingReset)
      await user.click(screen.getByRole('button', { name: 'models.type.text' }))
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent('settings.provider.more_endpoints.openai_chat')
    })

    it('keeps saved Responses on Text after Embedding fails and resets it on Rerank', async () => {
      const user = userEvent.setup()
      updateModelMock
        .mockRejectedValueOnce(new Error('save failed'))
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
      render(<EditModelDrawer providerId={chatModel.providerId} open model={responsesModel} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
      await user.click(screen.getByRole('button', { name: 'models.type.text' }))
      expect.soft(screen.getByRole('combobox', protocol)).toHaveTextContent(responses)
      expect(updateModelMock.mock.calls[1][2]).not.toHaveProperty('endpointTypes')

      await user.click(screen.getByRole('button', { name: 'models.type.rerank' }))
      expect(updateModelMock).toHaveBeenNthCalledWith(
        3,
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({
          capabilities: [MODEL_CAPABILITY.RERANK],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )
    })

    it('resets Responses with a queued Rerank and rename after Embedding fails', async () => {
      const user = userEvent.setup()
      const firstSave = deferred<void>()
      updateModelMock.mockReturnValueOnce(firstSave.promise).mockResolvedValueOnce(undefined)
      render(<EditModelDrawer providerId={chatModel.providerId} open model={responsesModel} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      await user.click(screen.getByRole('button', { name: 'models.type.rerank' }))
      const name = screen.getByRole('textbox', { name: 'settings.models.add.model_name.label' })
      await user.clear(name)
      await user.type(name, 'Renamed Model')
      await user.tab()
      expect(updateModelMock).toHaveBeenCalledTimes(1)

      await act(async () => firstSave.reject(new Error('save failed')))
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
      expect(updateModelMock).toHaveBeenNthCalledWith(
        2,
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({
          name: 'Renamed Model',
          capabilities: [MODEL_CAPABILITY.RERANK],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )
      await user.click(screen.getByRole('button', { name: 'models.type.text' }))
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent('settings.provider.more_endpoints.openai_chat')
    })

    it('keeps Responses on the next model when the previous endpoint reset succeeds', async () => {
      const user = userEvent.setup()
      const firstSave = deferred<void>()
      updateModelMock.mockReturnValueOnce(firstSave.promise)
      const { rerender } = render(
        <EditModelDrawer providerId={chatModel.providerId} open model={responsesModel} onClose={vi.fn()} />
      )

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      expect(updateModelMock).toHaveBeenCalledWith(
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({
          capabilities: [MODEL_CAPABILITY.EMBEDDING],
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )
      const nextModel = { ...responsesModel, id: 'custom-provider::next-model' as const, name: 'Next Model' }
      rerender(<EditModelDrawer providerId={chatModel.providerId} open model={nextModel} onClose={vi.fn()} />)
      await act(async () => firstSave.resolve())
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent(responses)
    })

    it('clears Responses when Reset restores Embedding', async () => {
      const user = userEvent.setup()
      const model = { ...chatModel, capabilities: [MODEL_CAPABILITY.EMBEDDING] }
      render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.text' }))
      await user.click(screen.getByRole('combobox', protocol))
      await user.click(await screen.findByRole('option', { name: responses }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({ endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] })
      )

      await user.click(screen.getByRole('button', { name: 'common.reset' }))
      expect(screen.queryByRole('combobox', protocol)).not.toBeInTheDocument()
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({
          capabilities: model.capabilities,
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        })
      )
    })

    it.each([
      {
        capabilities: [MODEL_CAPABILITY.EMBEDDING],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES],
        target: MODEL_CAPABILITY.RERANK
      },
      {
        capabilities: [MODEL_CAPABILITY.EMBEDDING],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
        target: MODEL_CAPABILITY.RERANK
      },
      {
        capabilities: [MODEL_CAPABILITY.RERANK],
        endpointTypes: [ENDPOINT_TYPE.JINA_RERANK],
        target: MODEL_CAPABILITY.EMBEDDING
      },
      {
        capabilities: [],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_EMBEDDINGS],
        target: MODEL_CAPABILITY.EMBEDDING
      },
      {
        capabilities: [],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
        target: MODEL_CAPABILITY.EMBEDDING
      }
    ])('preserves endpoints during reclassification %j', async ({ capabilities, endpointTypes, target }) => {
      const user = userEvent.setup()
      const model = { ...chatModel, capabilities, endpointTypes }
      render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.' + target }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({ capabilities: [target] })
      )
      expect(updateModelMock.mock.lastCall?.[2]).not.toHaveProperty('endpointTypes')
    })

    it('preserves Chat Completions when the provider defaults to Responses', async () => {
      const user = userEvent.setup()
      useProviderMock.mockReturnValue({
        provider: {
          id: chatModel.providerId,
          name: 'Custom Provider',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' } }
        }
      })
      render(<EditModelDrawer providerId={chatModel.providerId} open model={chatModel} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        chatModel.providerId,
        'chat-model',
        expect.objectContaining({ capabilities: [MODEL_CAPABILITY.EMBEDDING] })
      )
      expect(updateModelMock.mock.lastCall?.[2]).not.toHaveProperty('endpointTypes')
    })

    it('preserves Responses when enabling Reasoning', async () => {
      const user = userEvent.setup()
      const model = { ...chatModel, endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES] }
      render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({ capabilities: [MODEL_CAPABILITY.REASONING] })
      )
      expect(updateModelMock.mock.lastCall?.[2]).not.toHaveProperty('endpointTypes')
      expect(screen.getByRole('combobox', protocol)).toHaveTextContent(responses)
    })

    it('preserves New API endpoint chips when switching to Embedding', async () => {
      const user = userEvent.setup()
      useProviderMock.mockReturnValue({
        provider: { id: 'new-api', name: 'New API', defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS }
      })
      const model = {
        ...chatModel,
        id: 'new-api::chat-model' as const,
        providerId: 'new-api',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      }
      render(<EditModelDrawer providerId={model.providerId} open model={model} onClose={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'models.type.embedding' }))
      expect(updateModelMock).toHaveBeenLastCalledWith(
        model.providerId,
        'chat-model',
        expect.objectContaining({ capabilities: [MODEL_CAPABILITY.EMBEDDING] })
      )
      expect(updateModelMock.mock.lastCall?.[2]).not.toHaveProperty('endpointTypes')
      expect(screen.getByRole('button', { name: 'endpoint_type.openai-response' })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
      expect(screen.getByRole('button', { name: 'endpoint_type.openai' })).toHaveAttribute('aria-pressed', 'false')
    })
  })

  it('atomically maps a custom model to image editing from the purpose surface', async () => {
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

    expect(
      screen.queryByRole('combobox', { name: 'settings.models.add.purpose.chat_protocol' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /settings\.models\.add\.purpose\.image_edit\.label/ }))
    fireEvent.change(screen.getByLabelText('settings.models.add.model_id.label'), {
      target: { value: 'image-editor' }
    })

    await act(async () => {
      fireEvent.submit(screen.getByTestId('provider-settings-model-add-drawer-content'))
    })

    expect(createModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'custom-provider',
        modelId: 'image-editor',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
  })

  it('keeps the add-model submit disabled while creating and shows one inline error on failure', async () => {
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
      provider: { id: 'openai', name: 'OpenAI' }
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
