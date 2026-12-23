import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { HealthStatus, type ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import ModelCheckDialog from '../ModelCheckDialog'

const chatModel: Model = {
  id: 'openai::chat',
  providerId: 'openai',
  name: 'Chat',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
}
const imageModel: Model = {
  id: 'openai::image',
  providerId: 'openai',
  name: 'Image',
  capabilities: ['image-generation'],
  supportsStreaming: false,
  isEnabled: true,
  isHidden: false
}
const { showErrorDetailPopup } = vi.hoisted(() => ({ showErrorDetailPopup: vi.fn() }))
const startSingleModelCheck = vi.fn()
const startHealthCheck = vi.fn()
const health = {
  modelCheckOpen: true,
  models: [imageModel, chatModel],
  apiKeyEntries: [{ id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true }],
  extraHeaders: undefined as Record<string, string> | undefined,
  canSelectApiKey: true,
  requiresApiKey: true,
  isSingleModelChecking: false,
  isModelChecking: false,
  singleModelResult: null as ModelWithStatus | null,
  savingKeyId: null,
  closeModelCheck: vi.fn(),
  resetSingleModelResult: vi.fn(),
  startSingleModelCheck,
  startHealthCheck,
  toggleApiKey: vi.fn()
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('@renderer/components/ErrorDetailModal', () => ({ showErrorDetailPopup }))
vi.mock('../modelListHealthContext', () => ({ useModelListHealthRun: () => health }))

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

describe('ModelCheckDialog', () => {
  afterEach(async () => {
    // Radix focus scopes restore focus on a timer after unmount; let it run before jsdom tears down.
    cleanup()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  beforeEach(() => {
    vi.clearAllMocks()
    health.modelCheckOpen = true
    health.models = [imageModel, chatModel]
    health.apiKeyEntries = [{ id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true }]
    health.extraHeaders = undefined
    health.canSelectApiKey = true
    health.requiresApiKey = true
    health.isSingleModelChecking = false
    health.isModelChecking = false
    health.singleModelResult = null
    startSingleModelCheck.mockResolvedValue('failed')
    startHealthCheck.mockResolvedValue(true)
  })

  it('prevents a paid request when a required API key is unavailable', () => {
    health.apiKeyEntries = []

    render(<ModelCheckDialog />)

    expect(screen.getByText('settings.provider.api_key.label')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeDisabled()
  })

  it('checks every selected API key', async () => {
    const user = userEvent.setup()
    render(<ModelCheckDialog />)

    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    expect(screen.getByRole('button', { name: /button\.select_model.*Chat$/ })).toHaveTextContent('Chat')

    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))

    await waitFor(() =>
      expect(startSingleModelCheck).toHaveBeenCalledWith({
        model: chatModel,
        keySelection: { mode: 'single', keyId: 'key-1' }
      })
    )
  })

  it('checks all enabled models', async () => {
    const user = userEvent.setup()
    render(<ModelCheckDialog />)

    await user.click(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' }))

    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    const timeout = screen.getByLabelText('settings.models.check.timeout')
    await user.clear(timeout)
    await user.type(timeout, '2')
    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))

    await waitFor(() =>
      expect(startHealthCheck).toHaveBeenCalledWith({
        keySelection: { mode: 'all' },
        isConcurrent: true,
        timeout: 5000
      })
    )
  })

  it('offers only enabled models and preselects the first enabled model', async () => {
    const user = userEvent.setup()
    const disabledModel: Model = {
      id: 'openai::aaa-disabled',
      providerId: 'openai',
      name: 'AAA Disabled',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: false,
      isHidden: false
    }
    health.models = [chatModel, disabledModel]

    render(<ModelCheckDialog />)

    // Alphabetically first but disabled: the default selection must skip it.
    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))
    await waitFor(() =>
      expect(startSingleModelCheck).toHaveBeenCalledWith({
        model: chatModel,
        keySelection: { mode: 'single', keyId: 'key-1' }
      })
    )

    // The disabled model is not listed in the model picker at all.
    await user.click(screen.getByRole('button', { name: /^button\.select_model/ }))
    expect(screen.getByRole('option', { name: /Chat/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /AAA Disabled/ })).not.toBeInTheDocument()
  })

  it('selects one enabled key for a single-model check', async () => {
    const user = userEvent.setup()
    health.apiKeyEntries = [
      { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
      { id: 'key-2', key: 'sk-alternative', label: 'Secondary', isEnabled: true }
    ]

    render(<ModelCheckDialog />)

    await user.click(screen.getByRole('button', { name: /^settings\.models\.check\.select_api_key sk\*{4}mary$/ }))
    await user.click(screen.getByRole('option', { name: /^sk\*{4}tive$/ }))
    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))

    await waitFor(() =>
      expect(startSingleModelCheck).toHaveBeenCalledWith({
        model: chatModel,
        keySelection: { mode: 'single', keyId: 'key-2' }
      })
    )
  })

  it('derives the all-model key selection without discarding the stored choice', async () => {
    const user = userEvent.setup()
    health.apiKeyEntries = [
      { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
      { id: 'key-2', key: 'sk-alternative', label: 'Secondary', isEnabled: true }
    ]
    const { rerender } = render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' }))

    await user.click(screen.getByRole('radio', { name: 'settings.models.check.single' }))
    await user.click(screen.getByRole('button', { name: /^settings\.models\.check\.select_api_key sk\*{4}mary$/ }))
    await user.click(screen.getByRole('option', { name: /^sk\*{4}tive$/ }))

    health.apiKeyEntries = health.apiKeyEntries.map((entry) =>
      entry.id === 'key-2' ? { ...entry, isEnabled: false } : entry
    )
    rerender(<ModelCheckDialog />)

    expect(screen.getByRole('radio', { name: 'settings.models.check.all' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))
    await waitFor(() =>
      expect(startHealthCheck).toHaveBeenLastCalledWith({
        keySelection: { mode: 'all' },
        isConcurrent: true,
        timeout: 15000
      })
    )

    health.apiKeyEntries = health.apiKeyEntries.map((entry) =>
      entry.id === 'key-2' ? { ...entry, isEnabled: true } : entry
    )
    rerender(<ModelCheckDialog />)

    expect(screen.getByRole('radio', { name: 'settings.models.check.single' })).toBeChecked()
    expect(
      screen.getByRole('button', { name: /^settings\.models\.check\.select_api_key sk\*{4}tive$/ })
    ).toBeInTheDocument()
  })

  it('shows single-model key controls only when the credential policy permits selection', () => {
    health.requiresApiKey = false
    health.apiKeyEntries = [
      { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
      { id: 'key-2', key: 'sk-secondary', label: 'Secondary', isEnabled: true }
    ]
    const { unmount } = render(<ModelCheckDialog />)

    expect(screen.getByRole('button', { name: /settings.models.check.select_api_key/ })).toBeInTheDocument()

    unmount()
    health.canSelectApiKey = false
    render(<ModelCheckDialog />)

    expect(screen.queryByText('settings.models.check.select_api_key')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeEnabled()
  })

  it('freezes single-model controls while a run is starting', async () => {
    const user = userEvent.setup()
    let finishStart!: (outcome: 'failed') => void
    health.apiKeyEntries = [
      { id: 'key-1', key: 'sk-primary', label: 'Primary', isEnabled: true },
      { id: 'key-2', key: 'sk-secondary', label: 'Secondary', isEnabled: true }
    ]
    startSingleModelCheck.mockImplementationOnce(() => new Promise<'failed'>((resolve) => (finishStart = resolve)))

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))

    expect(screen.getByRole('button', { name: /button.select_model/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /settings.models.check.select_api_key/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'common.cancel' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' }))
    expect(screen.queryByText('settings.models.check.all_models_disclaimer')).not.toBeInTheDocument()
    finishStart('failed')

    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeEnabled())
    expect(screen.getByRole('heading', { name: 'message.api.check.model.title' })).toBeInTheDocument()
    expect(startSingleModelCheck).toHaveBeenCalledWith({
      model: chatModel,
      keySelection: { mode: 'single', keyId: 'key-1' }
    })
  })

  it('shows the main error card for the selected key failure', async () => {
    const user = userEvent.setup()
    const error = {
      name: 'Error',
      message: 'Invalid API key',
      stack: null,
      statusCode: 401,
      responseBody: '{"error":"invalid"}'
    }
    const entry = health.apiKeyEntries[0]
    health.singleModelResult = {
      kind: 'failed',
      model: chatModel,
      status: HealthStatus.FAILED,
      keyResults: [
        {
          kind: 'failed',
          status: HealthStatus.FAILED,
          checking: false,
          credential: { kind: 'api-key', entry },
          error
        }
      ],
      checking: false,
      error
    }

    render(<ModelCheckDialog />)

    expect(screen.getByText('error.diagnosis.auth')).toBeInTheDocument()
    expect(screen.queryByText(/Invalid API key/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    expect(showErrorDetailPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        error,
        errorContext: expect.objectContaining({
          source: 'settings.provider',
          operation: 'model.check',
          message: 'Invalid API key',
          modelId: 'chat',
          providerId: 'openai',
          statusCode: 401,
          responseBody: '{"error":"invalid"}'
        })
      })
    )
    const first = showErrorDetailPopup.mock.calls[0]?.[0] as { errorContext: { id: string; imageOnly?: boolean } }
    expect(first.errorContext.imageOnly).toBeUndefined()
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))
    const second = showErrorDetailPopup.mock.calls[1]?.[0] as { errorContext: { id: string } }
    expect(second.errorContext.id).toBe(first.errorContext.id)
  })

  it('masks a prefix-less API key echoed by the provider before showing the failure detail', async () => {
    const user = userEvent.setup()
    const secret = 'gw7Qx9LmZ2vR4nT8'
    health.apiKeyEntries = [{ id: 'key-1', key: secret, label: 'Primary', isEnabled: true }]
    const error = {
      name: 'Error',
      message: `Incorrect API key provided: ${secret}`,
      stack: null,
      statusCode: 401,
      responseBody: `{"error":{"message":"Unauthorized key ${secret}"}}`
    }
    const entry = health.apiKeyEntries[0]
    health.singleModelResult = {
      kind: 'failed',
      model: chatModel,
      status: HealthStatus.FAILED,
      keyResults: [
        { kind: 'failed', status: HealthStatus.FAILED, checking: false, credential: { kind: 'api-key', entry }, error }
      ],
      checking: false,
      error
    }

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    const shown = showErrorDetailPopup.mock.calls[0]?.[0] as {
      error: { responseBody: string }
      errorContext: { responseBody?: string }
    }
    expect(JSON.stringify(shown)).not.toContain(secret)
    expect(shown.errorContext.responseBody).toContain('Unauthorized key')
    expect(shown.error.responseBody).toContain('Unauthorized key')
  })

  // Checks also send the provider's custom headers, so an echoed header value is a credential too.
  it('masks an echoed custom header value before showing the failure detail', async () => {
    const user = userEvent.setup()
    const headerToken = 'hdr-Hd83kLq0ZpW1'
    health.extraHeaders = { 'X-Gateway-Token': headerToken }
    const error = {
      name: 'Error',
      message: `Unauthorized gateway token ${headerToken}`,
      stack: null,
      statusCode: 401,
      responseBody: `{"error":{"message":"token ${headerToken} rejected"}}`
    }
    const entry = health.apiKeyEntries[0]
    health.singleModelResult = {
      kind: 'failed',
      model: chatModel,
      status: HealthStatus.FAILED,
      keyResults: [
        { kind: 'failed', status: HealthStatus.FAILED, checking: false, credential: { kind: 'api-key', entry }, error }
      ],
      checking: false,
      error
    }

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    const report = JSON.stringify(showErrorDetailPopup.mock.calls[0]?.[0])
    expect(report).not.toContain(headerToken)
    expect(report).toContain('Unauthorized gateway token')
  })

  it('gives an identical failure from a retry started outside the dialog its own occurrence', async () => {
    const user = userEvent.setup()
    const entry = health.apiKeyEntries[0]
    const failedRun = (): ModelWithStatus => {
      const error = { name: 'Error', message: 'Invalid API key', stack: null, statusCode: 401 }
      return {
        kind: 'failed',
        model: chatModel,
        status: HealthStatus.FAILED,
        keyResults: [
          {
            kind: 'failed',
            status: HealthStatus.FAILED,
            checking: false,
            credential: { kind: 'api-key', entry },
            error
          }
        ],
        checking: false,
        error
      }
    }
    health.singleModelResult = failedRun()
    const view = render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))
    const first = showErrorDetailPopup.mock.calls[0]?.[0] as { errorContext: { id: string } }

    health.singleModelResult = failedRun()
    view.rerender(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))
    const retried = showErrorDetailPopup.mock.calls[1]?.[0] as { errorContext: { id: string } }

    expect(retried.errorContext.id).not.toBe(first.errorContext.id)
  })

  it('replaces the snapshot when a new check fails with the same text', async () => {
    const user = userEvent.setup()
    const error = {
      name: 'Error',
      message: 'Invalid API key',
      stack: null,
      statusCode: 401,
      responseBody: '{"error":"invalid"}'
    }
    const entry = health.apiKeyEntries[0]
    health.singleModelResult = {
      kind: 'failed',
      model: chatModel,
      status: HealthStatus.FAILED,
      keyResults: [
        {
          kind: 'failed',
          status: HealthStatus.FAILED,
          checking: false,
          credential: { kind: 'api-key', entry },
          error
        }
      ],
      checking: false,
      error
    }
    const later = {
      name: 'Error',
      message: 'Invalid API key',
      stack: null,
      statusCode: 503,
      responseBody: '{"error":"later"}'
    }
    startSingleModelCheck.mockImplementationOnce(async () => {
      health.singleModelResult = {
        kind: 'failed',
        model: chatModel,
        status: HealthStatus.FAILED,
        keyResults: [
          {
            kind: 'failed',
            status: HealthStatus.FAILED,
            checking: false,
            credential: { kind: 'api-key', entry },
            error: later
          }
        ],
        checking: false,
        error: later
      }
      return 'failed'
    })

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))
    const first = showErrorDetailPopup.mock.calls[0]?.[0] as {
      errorContext: { id: string; responseBody?: string }
    }
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))
    const second = showErrorDetailPopup.mock.calls[1]?.[0] as { errorContext: { id: string } }
    expect(second.errorContext.id).toBe(first.errorContext.id)
    expect(first.errorContext.responseBody).toBe('{"error":"invalid"}')

    await user.click(screen.getByRole('button', { name: 'settings.models.check.start' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeEnabled())
    showErrorDetailPopup.mockClear()
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    expect(showErrorDetailPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        error: later,
        errorContext: expect.objectContaining({
          modelId: 'chat',
          providerId: 'openai',
          statusCode: 503,
          responseBody: '{"error":"later"}'
        })
      })
    )
    const third = showErrorDetailPopup.mock.calls[0]?.[0] as { errorContext: { id: string } }
    expect(third.errorContext.id).not.toBe(first.errorContext.id)
  })

  it('marks a non-chat model so diagnosis skips the conversation probe', async () => {
    const user = userEvent.setup()
    const embedModel: Model = {
      ...chatModel,
      id: 'openai::embed',
      name: 'Embed',
      capabilities: ['embedding']
    }
    health.models = [embedModel]
    const error = {
      name: 'Error',
      message: 'embed failed',
      stack: null,
      statusCode: 400,
      responseBody: '{"error":"embed"}'
    }
    const entry = health.apiKeyEntries[0]
    health.singleModelResult = {
      kind: 'failed',
      model: embedModel,
      status: HealthStatus.FAILED,
      keyResults: [
        {
          kind: 'failed',
          status: HealthStatus.FAILED,
          checking: false,
          credential: { kind: 'api-key', entry },
          error
        }
      ],
      checking: false,
      error
    }

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    expect(showErrorDetailPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        errorContext: expect.objectContaining({
          source: 'settings.provider',
          operation: 'model.check',
          modelId: 'embed',
          providerId: 'openai',
          imageOnly: true,
          statusCode: 400,
          responseBody: '{"error":"embed"}'
        })
      })
    )
  })

  it('keeps the conversation probe for a chat-primary model that also advertises embeddings', async () => {
    const user = userEvent.setup()
    const gatewayModel: Model = {
      ...chatModel,
      id: 'new-api::deepseek-v4-flash',
      providerId: 'new-api',
      name: 'deepseek-v4-flash',
      capabilities: ['embedding'],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
    }
    health.models = [gatewayModel]
    const error = { name: 'Error', message: 'chat failed', stack: null, statusCode: 500 }
    health.singleModelResult = {
      kind: 'failed',
      model: gatewayModel,
      status: HealthStatus.FAILED,
      keyResults: [
        {
          kind: 'failed',
          status: HealthStatus.FAILED,
          checking: false,
          credential: { kind: 'api-key', entry: health.apiKeyEntries[0] },
          error
        }
      ],
      checking: false,
      error
    }

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: /common\.detail/ }))

    const shown = showErrorDetailPopup.mock.calls[0]?.[0] as { errorContext: { modelId?: string; imageOnly?: boolean } }
    expect(shown.errorContext.modelId).toBe('deepseek-v4-flash')
    expect(shown.errorContext.imageOnly).toBeUndefined()
  })

  it('disables a single-model run with an unsupported-only placeholder', async () => {
    const user = userEvent.setup()
    health.models = [imageModel]

    render(<ModelCheckDialog />)

    const modelCombobox = screen.getByRole('button', { name: /button.select_model/ })
    expect(modelCombobox).toBeDisabled()
    expect(modelCombobox).toHaveTextContent('settings.provider.no_models_for_check')
    expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' }))
    expect(screen.getByRole('button', { name: 'settings.models.check.start' })).toBeEnabled()
  })

  it('allows an all-model run when every model will be skipped', async () => {
    const user = userEvent.setup()
    health.models = [imageModel]

    render(<ModelCheckDialog />)
    await user.click(screen.getByRole('button', { name: 'settings.models.check.model_button_caption' }))
    const startButton = screen.getByRole('button', { name: 'settings.models.check.start' })
    expect(startButton).toBeEnabled()

    await user.click(startButton)
    await waitFor(() =>
      expect(startHealthCheck).toHaveBeenCalledWith({
        keySelection: { mode: 'all' },
        isConcurrent: true,
        timeout: 15000
      })
    )
  })
})
