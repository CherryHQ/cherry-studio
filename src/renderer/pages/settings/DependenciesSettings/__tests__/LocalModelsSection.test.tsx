import type * as RouterModule from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type * as DataApiModule from '@data/DataApiService'
import {
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalModelBundleId,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'

import LocalModelsSection from '../LocalModelsSection'

const mockRequest = vi.fn()
const getModelOrProvider = vi.hoisted(() => vi.fn())
vi.mock('@data/DataApiService', async (original) => ({
  ...(await original<typeof DataApiModule>()),
  dataApiService: { get: getModelOrProvider }
}))
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof RouterModule>()),
  useNavigate: () => vi.fn()
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/AgentCreateDialog', () => ({
  AgentCreateDialog: ({ initialModelId }: { initialModelId: string }) => <div role="dialog">{initialModelId}</div>
}))

vi.unmock('@data/hooks/useCache')
vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => mockRequest(...args) }
}))

function publishLocalModelStatus(id: LocalModelBundleId, snapshot: LocalModelStatusSnapshot): void {
  const snapshots = cacheService.getSharedSnapshot(LOCAL_MODEL_STATUS_CACHE_KEY) ?? {}
  cacheService.setShared(LOCAL_MODEL_STATUS_CACHE_KEY, { ...snapshots, [id]: snapshot })
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const EMBEDDING = 'qwen3-embedding-0.6b'
const OCR = 'pp-ocrv6-medium'

/** What the registry reports as installable; the cards are rendered from it. */
const LISTED_MODELS = {
  models: [
    { id: EMBEDDING, capability: 'embedding' },
    { id: OCR, capability: 'ocr' }
  ]
}

/** Answer `local_model.list` for every test, and layer the test's own routes over it. */
function mockRoutes(handler: (route: string, input?: { id: string }) => unknown): void {
  mockRequest.mockImplementation((route: string, input?: { id: string }) =>
    route === 'local_model.list' ? Promise.resolve(LISTED_MODELS) : Promise.resolve(handler(route, input))
  )
}

/** The embedding card is the first of the two rendered list items. */
const embeddingCard = () => screen.getAllByRole('listitem')[0]

describe('LocalModelsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
  })

  it('links model sources without mixing system speech resources into local models', async () => {
    mockRoutes(() => ({ supported: false }))
    render(<LocalModelsSection />)
    expect(await screen.findByRole('link', { name: 'onnx-community/Qwen3-Embedding-0.6B-ONNX' })).toHaveAttribute(
      'href',
      'https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX'
    )
    expect(screen.getAllByRole('link')).toHaveLength(3)
    expect(mockRequest.mock.calls.every(([route]) => route.startsWith('local_model.'))).toBe(true)
    expect(screen.queryByText('settings.voice.resources.system')).not.toBeInTheDocument()
  })

  it('opens settings for the installed model and saves its sampling and context values without removing it', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    getModelOrProvider.mockResolvedValueOnce({ name: 'Qwen3.5 4B', group: 'Qwen', supportsStreaming: true })
    const defaults = {
      contextSize: 65536,
      maxInputTokens: 0,
      maxOutputTokens: 0,
      temperature: 1,
      topK: 20,
      topP: 0.95,
      idleUnloadMinutes: 10
    }
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [{ id, capability: 'llm' }] }
      if (route === 'local_model.get_chat_settings') return { defaults, settings: defaults, maxContextSize: 262_144 }
      return undefined
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    const user = userEvent.setup()
    render(<LocalModelsSection />)
    await user.click(await screen.findByRole('button', { name: /common.settings/ }))
    const dialog = within(await screen.findByRole('dialog'))
    const context = await dialog.findByRole('spinbutton', { name: 'models.detail.context_window' })
    expect(dialog.getAllByRole('slider')).toHaveLength(6)
    const unloadLabel = { name: 'settings.dependencies.localModels.idleUnloadMinutes' }
    expect(dialog.queryByRole('slider', unloadLabel)).not.toBeInTheDocument()
    const unload = dialog.getByRole('spinbutton', unloadLabel)
    expect(unload).toHaveValue(10)
    for (const minutes of [10_080, 0]) {
      await user.clear(unload)
      await user.type(unload, `${minutes}{Enter}`)
      expect(mockRequest).toHaveBeenCalledWith('local_model.set_chat_settings', {
        id,
        settings: { idleUnloadMinutes: minutes }
      })
    }
    const help = dialog.getByRole('button', { name: 'models.detail.context_window' })
    await user.hover(help)
    expect(await dialog.findByRole('tooltip')).toHaveTextContent(
      'settings.dependencies.localModels.parameters.contextSize'
    )
    await user.click(context)
    await user.clear(context)
    await user.type(context, '131072')
    const contextSlider = dialog.getByRole('slider', { name: 'models.detail.context_window' })
    expect(context).toHaveAttribute('max', '262144')
    expect(contextSlider).toHaveAttribute('aria-valuemax', '262144')
    expect(contextSlider).toHaveAttribute('aria-valuenow', '131072')
    contextSlider.focus()
    await user.keyboard('{ArrowRight}')
    expect(context).toHaveValue(131584)
    const inputLimit = dialog.getByRole('spinbutton', { name: 'settings.models.add.max_input_tokens.label' })
    await user.clear(inputLimit)
    await user.type(inputLimit, '4096')
    const outputSlider = dialog.getByRole('slider', { name: 'settings.models.add.max_output_tokens.label' })
    outputSlider.focus()
    await user.keyboard('{Home}{ArrowRight}')
    expect(dialog.getByRole('spinbutton', { name: 'settings.models.add.max_output_tokens.label' })).toHaveValue(128)
    const topK = dialog.getByRole('spinbutton', { name: 'library.config.basic.top_k' })
    await user.clear(topK)
    await user.type(topK, '250')
    expect(dialog.getByRole('slider', { name: 'library.config.basic.top_k' })).toHaveAttribute('aria-valuenow', '250')
    const temperature = dialog.getByRole('slider', { name: 'library.config.basic.temperature' })
    temperature.focus()
    await user.keyboard('{Home}{ArrowRight}')
    expect(dialog.getByRole('spinbutton', { name: 'library.config.basic.temperature' })).toHaveValue(0.05)
    expect(dialog.getByRole('button', { name: 'settings.models.manage.remove_model' })).toBeInTheDocument()
    expect(dialog.queryByRole('button', { name: 'common.save' })).not.toBeInTheDocument()
    for (const [field, value] of Object.entries({
      contextSize: 131584,
      maxInputTokens: 4096,
      maxOutputTokens: 128,
      temperature: 0.05,
      topK: 250
    })) {
      expect(mockRequest).toHaveBeenCalledWith('local_model.set_chat_settings', { id, settings: { [field]: value } })
    }
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.remove', { id })
  })

  it('shows a supported acceleration switch and persists the user choice', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.get_acceleration_capability') return Promise.resolve({ supported: true })
      return Promise.resolve()
    })

    render(<LocalModelsSection />)

    const acceleration = await screen.findByRole('switch', {
      name: /settings\.dependencies\.localModels\.acceleration\.label/
    })
    expect(acceleration).not.toBeChecked()

    await user.click(acceleration)

    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.hardware_acceleration.enabled')).toBe(true)
  })

  it('hides the acceleration switch when the main process reports no supported provider', async () => {
    mockRoutes((route) => {
      if (route === 'local_model.get_acceleration_capability') return Promise.resolve({ supported: false })
      return Promise.resolve()
    })

    render(<LocalModelsSection />)

    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.get_acceleration_capability'))
    expect(
      screen.queryByRole('switch', { name: /settings\.dependencies\.localModels\.acceleration\.label/ })
    ).not.toBeInTheDocument()
  })

  it('logs acceleration capability probe failures while keeping the switch hidden', async () => {
    const error = new Error('capability probe failed')
    const warnSpy = vi.spyOn(mockRendererLoggerService, 'warn').mockImplementation(() => {})
    mockRoutes((route) => {
      if (route === 'local_model.get_acceleration_capability') return Promise.reject(error)
      return Promise.resolve()
    })

    render(<LocalModelsSection />)

    await waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith('Failed to detect local inference hardware acceleration', error)
    )
    expect(
      screen.queryByRole('switch', { name: /settings\.dependencies\.localModels\.acceleration\.label/ })
    ).not.toBeInTheDocument()
  })

  it('renders live percent, and cancelling neither fails nor shows a failure notice', async () => {
    const user = userEvent.setup()
    let resolveDownload: ((result: { result: 'cancelled' }) => void) | undefined
    mockRoutes((route, input) => {
      if (route === 'local_model.download' && input?.id === EMBEDDING) {
        return new Promise<{ result: 'cancelled' }>((resolve) => (resolveDownload = resolve))
      }
      if (route === 'local_model.cancel' && input?.id === EMBEDDING) {
        resolveDownload?.({ result: 'cancelled' })
      }
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })

    render(<LocalModelsSection />)
    await screen.findAllByRole('listitem')

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.download'))
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 0 }))
    await waitFor(() =>
      expect(within(embeddingCard()).getByText('settings.dependencies.localModels.cancel')).toBeInTheDocument()
    )

    act(() => publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 45 }))
    expect(within(embeddingCard()).getByText('45%')).toBeInTheDocument()

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.cancel'))
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.cancel', { id: EMBEDDING }))
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 }))

    await waitFor(() =>
      expect(within(embeddingCard()).getByText('settings.dependencies.localModels.download')).toBeInTheDocument()
    )
    expect(screen.queryByText('settings.dependencies.localModels.notice.downloadFailed')).not.toBeInTheDocument()
  })

  it('surfaces a failure notice when the download genuinely fails', async () => {
    const user = userEvent.setup()
    mockRoutes((route, input) => {
      if (route === 'local_model.download' && input?.id === EMBEDDING) return Promise.reject(new Error('boom'))
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })

    render(<LocalModelsSection />)
    await screen.findAllByRole('listitem')

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.download'))

    // No cancel in play → the failure is real and must be shown.
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.downloadFailed')
      ).toBeInTheDocument()
    )
  })

  it('explains that installed model files need the missing shared runtime', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(OCR, {
      status: 'not_downloaded',
      percent: 0,
      hintCode: 'missing_shared_runtime'
    })

    render(<LocalModelsSection />)

    await screen.findAllByRole('listitem')
    const modelCard = screen.getAllByRole('listitem').find((item) => {
      return within(item).queryByText('settings.dependencies.localModels.ocr.name') !== null
    })
    expect(modelCard).toBeDefined()
    expect(within(modelCard!).getByText('settings.dependencies.localModels.notice.missingRuntime')).toBeInTheDocument()
    expect(within(modelCard!).getByText('settings.dependencies.localModels.download')).toBeInTheDocument()
  })

  it('shows a shared failure as retryable when reopening settings', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.download') return Promise.resolve({ result: 'ready' })
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'error', percent: 0, errorCode: 'download_failed' })

    render(<LocalModelsSection />)

    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.downloadFailed')
      ).toBeInTheDocument()
    )
    await user.click(within(embeddingCard()).getByText('common.retry'))

    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id: EMBEDDING }))
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.remove', { id: EMBEDDING })
  })

  it('replaces a stale incomplete-cache notice when the retry itself fails in transport', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.download') return Promise.reject(new Error('ipc transport failed'))
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'error', percent: 0, errorCode: 'incomplete_cache' })

    render(<LocalModelsSection />)
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.incompleteCache')
      ).toBeInTheDocument()
    )

    await user.click(within(embeddingCard()).getByText('common.retry'))

    // The failed retry is a download/transport failure — the repair wording must not
    // survive it via an errorCode left behind by the earlier status probe.
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.downloadFailed')
      ).toBeInTheDocument()
    )
    expect(
      within(embeddingCard()).queryByText('settings.dependencies.localModels.notice.incompleteCache')
    ).not.toBeInTheDocument()
  })

  it('words an incomplete-cache error as repair-by-redownload, not a connection problem', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(EMBEDDING, { status: 'error', percent: 0, errorCode: 'incomplete_cache' })

    render(<LocalModelsSection />)

    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.incompleteCache')
      ).toBeInTheDocument()
    )
    // The generic connection wording would be wrong on both counts here.
    expect(screen.queryByText('settings.dependencies.localModels.notice.downloadFailed')).not.toBeInTheDocument()
    expect(within(embeddingCard()).getByText('common.retry')).toBeInTheDocument()
  })

  it('shows an explicit unsupported state once both cards report unsupported (e.g. Intel Mac)', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(EMBEDDING, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus(OCR, { status: 'unsupported', percent: 0 })

    render(<LocalModelsSection />)

    // The cards give way to one explanation, rather than each offering a download
    // that could only fail.
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    expect(screen.getByText('settings.dependencies.localModels.title')).toBeInTheDocument()
  })
  it('offers an ASR download in Local Models without changing the selected recognizer', async () => {
    const asr = 'funasr-nano-int8'
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'local-voice::apple-system-asr')
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [{ id: asr, capability: 'asr' }] }
      if (route === 'local_model.download') return { result: 'ready' }
      if (route === 'ai.voice.models.list') return { models: [] }
      return undefined
    })
    render(<LocalModelsSection />)
    const card = await screen.findByRole('listitem')
    expect(within(card).getByText('settings.voice.model.funasr')).toBeInTheDocument()
    await userEvent
      .setup()
      .click(within(card).getByRole('button', { name: 'settings.dependencies.localModels.download' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id: asr })
    act(() => publishLocalModelStatus(asr, { status: 'ready', percent: 100 }))
    expect(within(card).getByText('settings.dependencies.localModels.status.ready')).toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.voice.recognition.model_id')).toBe(
      'local-voice::apple-system-asr'
    )
  })

  it('groups cards by what they are for and drops a group this platform cannot run', async () => {
    const chat = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [...LISTED_MODELS.models, { id: chat, capability: 'llm' }] }
      return undefined
    })
    publishLocalModelStatus(chat, { status: 'unsupported', percent: 0 })

    render(<LocalModelsSection />)

    expect(
      await screen.findByRole('heading', { name: 'settings.dependencies.localModels.group.embedding' })
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'settings.dependencies.localModels.group.ocr' })).toBeInTheDocument()
    expect(await screen.findByText('settings.dependencies.localModels.fit.not_recommended')).toBeInTheDocument()
  })

  it.each([true, false])('opens the wizard for the selected model (already installed: %s)', async (installed) => {
    const chat = 'qwen3.5-4b-q4_k_m'
    const status = installed ? 'ready' : 'not_downloaded'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [{ id: chat, capability: 'llm' }] }
      if (route === 'local_model.download') return { result: 'ready' }
      return { status }
    })
    getModelOrProvider.mockResolvedValue({ isEnabled: true })
    publishLocalModelStatus(chat, { status, percent: installed ? 100 : 0 })
    render(<LocalModelsSection />)
    await userEvent.click(
      await screen.findByRole('button', {
        name: installed ? 'settings.dependencies.localModels.use' : 'settings.dependencies.localModels.deployAgent'
      })
    )
    expect(await screen.findByRole('dialog')).toHaveTextContent('local-llm::' + chat)
    expect(mockRequest.mock.calls.filter(([route]) => route === 'local_model.download')).toHaveLength(installed ? 0 : 1)
  })

  it('offers deployment for an unrated model and sorts by total weights even when a larger model is cached', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    const larger = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            models: [
              { id: larger, capability: 'llm', weightBytes: 2_740_937_888 },
              { id, capability: 'llm', weightBytes: 730_895_168 }
            ]
          }
        : undefined
    )
    publishLocalModelStatus(larger, { status: 'ready', percent: 100, remainingDownloadBytes: 0 })
    render(<LocalModelsSection />)
    const [card, cached] = await screen.findAllByRole('listitem')
    expect(within(card).getByText('LFM2.5-1.2B-Instruct')).toBeInTheDocument()
    expect(within(card).getByText('settings.dependencies.localModels.fit.unverified')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'settings.dependencies.localModels.deployAgent' })).toBeEnabled()
    expect(within(cached).getByRole('button', { name: 'settings.dependencies.localModels.use' })).toBeEnabled()
  })

  it('labels a chat model with how its memory need fits this machine', async () => {
    const chat = 'qwen3.5-9b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route !== 'local_model.list') return undefined
      return {
        models: [
          { id: EMBEDDING, capability: 'embedding' },
          { id: chat, capability: 'llm', memory: { bytes: 9_135_007_808, contextSize: 65_536, fit: 'runnable' } }
        ]
      }
    })

    render(<LocalModelsSection />)

    const [embedding, chatCard] = await screen.findAllByRole('listitem')
    expect(within(chatCard).getByText('settings.dependencies.localModels.fit.runnable')).toBeInTheDocument()
    expect(
      within(chatCard).getByText('settings.dependencies.localModels.summary.qwen3.5-9b-q4_k_m')
    ).toBeInTheDocument()
    expect(within(embedding).queryByText(/settings\.dependencies\.localModels\.fit\./)).not.toBeInTheDocument()
  })

  it('hides unsupported model downloads while retaining the supported ASR card', async () => {
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list')
        return { models: [...LISTED_MODELS.models, { id: 'funasr-nano-int8', capability: 'asr' }] }
      if (route === 'ai.voice.models.list') return { models: [] }
      return undefined
    })
    publishLocalModelStatus(EMBEDDING, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus(OCR, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus('funasr-nano-int8', { status: 'not_downloaded', percent: 0 })
    render(<LocalModelsSection />)
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1))
    expect(screen.getByText('settings.voice.model.funasr')).toBeInTheDocument()
  })
})
