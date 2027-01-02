import type * as RouterModule from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest'

import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { cacheService } from '@data/CacheService'
import type * as DataApiModule from '@data/DataApiService'
import type { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import * as localModelHooks from '@renderer/hooks/useLocalModel'
import { WindowFrameContext, type WindowFrameMode } from '@renderer/hooks/useWindowFrame'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import {
  LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalModelBundleId,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'

import LocalModelsSection from '../LocalModelsSection'

function renderSection(mode: WindowFrameMode = 'embedded', initialId?: string) {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <WindowFrameContext value={{ mode }}>
        <LocalModelsSection initialId={initialId} />
      </WindowFrameContext>
    </SWRConfig>
  )
}

const mockRequest = vi.fn()
const navigate = vi.fn()
const getModelOrProvider = vi.hoisted(() => vi.fn())
vi.mock('@data/DataApiService', async (original) => ({
  ...(await original<typeof DataApiModule>()),
  dataApiService: { get: getModelOrProvider }
}))
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof RouterModule>()),
  useRouter: () => ({ state: { location: { pathname: '/settings/local-models' } }, navigate })
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/AgentCreateDialog', () => ({
  AgentCreateDialog: ({ initialModelId, onStartConversation }: ComponentProps<typeof AgentCreateDialog>) => (
    <div role="dialog">
      {initialModelId}
      <button type="button" onClick={() => void onStartConversation('new-agent')}>
        Start conversation
      </button>
    </div>
  )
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
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US', exists: (key: string) => key.endsWith('.ocr.name') || key.endsWith('.embedding.name') }
  })
}))

const EMBEDDING = 'qwen3-embedding-0.6b'
const OCR = 'pp-ocrv6-medium'

function listedChat(id: string) {
  const release = bundledLocalModels.models.find((model) => model.id === id)
  if (!release) throw new Error(`Missing catalog fixture: ${id}`)
  const { name, vendor, quant, summary, repoLinks, modelId, format } = release
  return { id, task: 'llm', display: { name, vendor, quant, summary, repoLinks, modelId, format } }
}

const HOST = {
  platform: 'darwin',
  arch: 'arm64',
  cpu: 'Apple M5',
  gpu: 'Apple M5 GPU',
  backend: 'metal' as const,
  totalBytes: 24 * 1024 ** 3,
  availableBytes: 17 * 1024 ** 3,
  diskFreeBytes: 200 * 1024 ** 3,
  engines: [{ backend: 'metal', status: 'available' }]
}

/** What the registry reports as installable; the cards are rendered from it. */
const LISTED_MODELS = {
  host: HOST,
  models: [
    {
      id: EMBEDDING,
      task: 'embedding',
      display: {
        name: 'Qwen3 Embedding 0.6B',
        format: 'onnx',
        engine: 'transformers',
        quant: 'Q8',
        files: [{ relPath: 'onnx/model_quantized.onnx', sizeBytes: 613527631 }]
      }
    },
    {
      id: OCR,
      task: 'ocr',
      display: {
        name: 'PP-OCRv6 medium',
        format: 'onnx',
        engine: 'paddle-ocr',
        repoLinks: ['PaddlePaddle/PP-OCRv6_medium_det_onnx', 'PaddlePaddle/PP-OCRv6_medium_rec_onnx']
      }
    }
  ]
}

/** Answer `local_model.list` for every test, and layer the test's own routes over it. */
function mockRoutes(handler: (route: string, input?: { id: string }) => unknown): void {
  mockRequest.mockImplementation((route: string, input?: { id: string }) =>
    route === 'local_model.list' ? Promise.resolve(LISTED_MODELS) : Promise.resolve(handler(route, input))
  )
}

const cardNamed = (name: string) => screen.getByRole('article', { name })
const embeddingCard = () => cardNamed('Qwen3 Embedding 0.6B')

async function openSearch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'common.search' }))
  return screen.getByRole('searchbox', { name: 'common.search' })
}

async function openModel(name?: string) {
  const list = within(await screen.findByRole('list'))
  await userEvent.click(name ? list.getByText(name) : list.getAllByRole('button')[0])
  return screen.findByRole('article', { name })
}

async function closeModel() {
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('article')).not.toBeInTheDocument())
}

async function openMonitor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.monitor' }))
}

describe('LocalModelsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
  })

  it('opens the catalog with only list and residency IPC requests', async () => {
    mockRoutes(() => undefined)
    renderSection()
    await screen.findAllByRole('listitem')
    expect(mockRequest.mock.calls.map(([route]) => route).sort()).toEqual([
      'local_model.get_loaded_models',
      'local_model.list'
    ])
  })

  it('keeps search and keyboard focus when closing the selected model drawer', async () => {
    mockRoutes(() => undefined)
    const user = userEvent.setup()
    renderSection()
    const search = await openSearch(user)
    await user.type(search, 'PP-OCR')
    const row = within(screen.getByRole('list')).getByRole('button', { name: /PP-OCRv6 medium/ })
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
    await user.click(row)
    expect(within(await screen.findByRole('dialog')).getByRole('article', { name: 'PP-OCRv6 medium' })).toBeVisible()
    await closeModel()
    expect(search).toHaveValue('PP-OCR')
    await waitFor(() => expect(row).toHaveFocus())
  })

  it('opens a linked model directly without defaulting to the first row', async () => {
    mockRoutes(() => undefined)
    renderSection('embedded', OCR)
    expect(within(await screen.findByRole('dialog')).getByRole('article', { name: 'PP-OCRv6 medium' })).toBeVisible()
  })

  it('offers discovery without an empty toolbar and keeps search editable when there are no matches', async () => {
    mockRoutes(() => undefined)
    const user = userEvent.setup()
    renderSection()
    await user.click(await screen.findByRole('tab', { name: 'settings.skills.source.local' }))
    expect(screen.getByRole('status')).toHaveTextContent('settings.dependencies.localModels.emptyLocal')
    expect(screen.queryByRole('button', { name: 'common.search' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'extensions.nav.discover' }))
    const search = await openSearch(user)
    await user.type(search, 'no-such-model')
    expect(screen.getByRole('status')).toHaveTextContent('settings.dependencies.localModels.noMatches')
    await user.clear(search)
    expect(screen.getByText('Qwen3 Embedding 0.6B')).toBeVisible()
  })

  it('shows the engine and files for an embedding model without a chat release', async () => {
    mockRoutes(() => undefined)
    renderSection()
    const detail = within(await openModel())
    expect(detail.getByText('ONNX')).toBeVisible()
    expect(detail.getByText('transformers')).toBeVisible()
    expect(detail.getByText('Q8')).toBeVisible()
    await userEvent.click(detail.getByRole('tab', { name: /title.files/ }))
    expect(detail.getByText('onnx/model_quantized.onnx')).toBeVisible()
  })

  it('uses refreshed catalog metadata for known releases in both search and the row', async () => {
    const display = {
      name: 'Renamed Qwen',
      quant: 'CustomQuant',
      vendor: 'New Publisher',
      summary: 'Updated description'
    }
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list' ? { models: [{ id: 'qwen3.5-4b-q4_k_m', task: 'llm', display }] } : undefined
    )
    renderSection()
    const user = userEvent.setup()
    await user.type(await openSearch(user), 'CustomQuant')
    await openModel(display.name)
    expect(screen.getByText(display.summary)).toBeInTheDocument()
  })

  it('shows the planned context on a recommended model instead of the release preset', async () => {
    const id = 'qwen3.8-flash-next-iq4_nl'
    const model = {
      id,
      task: 'llm',
      display: { name: 'Qwen Flash' },
      memory: { fit: 'recommended', contextSize: 32768, mode: 'cpu' },
      versions: { available: { engine: 'llama-server', contextSize: 65536 } }
    }
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list' ? { host: HOST, models: [model] } : undefined
    )
    renderSection()
    const card = await openModel()
    expect(within(card).getByTitle('agent.right_pane.info.context')).toHaveTextContent('32K')
  })

  it('switches from installed to available context after uninstall without a catalog refresh', async () => {
    const id = 'installed-gguf'
    const installed = { engine: 'llama-server', contextSize: 32768, capabilities: ['function-call'] }
    const available = { engine: 'llama-server', contextSize: 65536, capabilities: ['image-recognition', 'reasoning'] }
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: HOST,
            models: [
              {
                id,
                task: 'llm',
                display: { name: 'Installed' },
                memory: { contextSize: 32768 },
                versions: { installed, available }
              }
            ]
          }
        : {}
    )
    renderSection()
    await openModel()
    expect(within(cardNamed('Installed')).getByText('32K')).toBeInTheDocument()
    act(() => publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0 }))
    expect(await screen.findByText('64K')).toBeInTheDocument()
  })

  it('finds the original OCR model name from the localized download instructions', async () => {
    mockRoutes(() => ({ supported: false }))
    renderSection()
    const user = userEvent.setup()
    await user.type(await openSearch(user), 'settings.dependencies.localModels.ocr.name')
    expect(screen.getByText('PP-OCRv6 medium')).toBeVisible()
    expect(screen.queryByText('Qwen3 Embedding 0.6B')).not.toBeInTheDocument()
  })

  it('links model sources without mixing system speech resources into local models', async () => {
    const user = userEvent.setup()
    mockRoutes(() => ({ supported: false }))
    renderSection()
    await screen.findAllByRole('listitem')
    await user.click(screen.getByRole('button', { name: /PP-OCRv6 medium/ }))
    await user.click(within(cardNamed('PP-OCRv6 medium')).getByRole('button', { name: /common\.more/ }))
    expect(
      screen.queryByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' })
    ).not.toBeInTheDocument()
    const sources = await screen.findAllByRole('menuitem', { name: /PaddlePaddle\// })
    expect(sources.map((item) => item.getAttribute('href'))).toEqual([
      'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx',
      'https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_rec_onnx'
    ])
    expect(mockRequest.mock.calls.every(([route]) => route.startsWith('local_model.'))).toBe(true)
    expect(screen.queryByText('settings.voice.resources.system')).not.toBeInTheDocument()
  })

  it('confirms uninstall from the model menu and keeps an embedding model in use', async () => {
    const user = userEvent.setup()
    publishLocalModelStatus(EMBEDDING, { status: 'ready', percent: 100 })
    mockRoutes((route) => (route === 'local_model.remove' ? { removed: false } : undefined))
    vi.mocked(popup.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    renderSection()
    await openModel()
    const uninstall = async () => {
      await user.click(within(embeddingCard()).getByRole('button', { name: /common\.more/ }))
      const item = await screen.findByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' })
      expect(screen.queryByRole('menuitem', { name: 'common.settings' })).not.toBeInTheDocument()
      await user.click(item)
    }
    await uninstall()
    expect(popup.confirm).toHaveBeenCalledTimes(1)
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.remove', { id: EMBEDDING })
    await uninstall()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.dependencies.localModels.notice.inUse'))
    expect(mockRequest).toHaveBeenCalledWith('local_model.remove', { id: EMBEDDING })
    expect(within(embeddingCard()).getByText('settings.dependencies.localModels.status.ready')).toBeInTheDocument()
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
      if (route === 'local_model.list') return { models: [listedChat(id)] }
      if (route === 'local_model.get_chat_settings') return { defaults, settings: defaults, maxContextSize: 262_144 }
      return undefined
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    const user = userEvent.setup()
    renderSection()
    await openModel()
    await user.click(await screen.findByRole('button', { name: /common\.more/ }))
    expect(
      await screen.findByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' })
    ).toBeInTheDocument()
    await user.click(await screen.findByRole('menuitem', { name: 'common.settings' }))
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
    expect(dialog.getByRole('button', { name: 'settings.dependencies.localModels.uninstall' })).toBeInTheDocument()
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

  it('reads runtime installations on demand and persists the embedding and OCR acceleration switch', async () => {
    const user = userEvent.setup()
    mockRoutes((route) =>
      route === 'local_model.get_runtime_info'
        ? {
            onnxProvider: 'coreml',
            runtimes: [
              { id: 'onnxruntime-node', installed: true },
              { id: 'mlx-node', installed: false }
            ]
          }
        : undefined
    )
    renderSection()
    await openMonitor(user)
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.get_runtime_info')
    expect(screen.getByText('Apple M5 GPU')).toBeInTheDocument()
    const toggle = screen.getByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    await user.click(toggle)
    expect(screen.getByText('ONNX Runtime').parentElement?.parentElement).toHaveTextContent(
      'settings.dependencies.localModels.machine.installed'
    )
    expect(screen.getByText('MLX').parentElement?.parentElement).toHaveTextContent(
      'settings.dependencies.localModels.machine.notInstalled'
    )
    await user.click(await screen.findByRole('button', { name: 'ONNX Runtime · common.settings' }))
    const acceleration = await screen.findByRole('switch', {
      name: /settings\.dependencies\.localModels\.acceleration\.label/
    })
    expect(acceleration).not.toBeChecked()
    await user.click(acceleration)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.hardware_acceleration.enabled')).toBe(true)
    await user.click(screen.getByRole('button', { name: 'common.close' }))
    await user.click(screen.getByRole('tab', { name: 'extensions.nav.discover' }))
    expect(screen.queryByText('ONNX Runtime')).not.toBeInTheDocument()
  })

  it('lists installed runtimes without an acceleration switch on CPU-only hosts', async () => {
    mockRoutes(() => ({ onnxProvider: 'cpu', runtimes: [{ id: 'onnxruntime-node', installed: true }] }))
    renderSection()
    await userEvent.click(
      await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    )
    expect(await screen.findByText('ONNX Runtime')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('keeps hardware details visible if runtime discovery fails', async () => {
    const error = new Error('runtime probe failed')
    const warnSpy = vi.spyOn(mockRendererLoggerService, 'warn').mockImplementation(() => {})
    mockRoutes((route) => (route === 'local_model.get_runtime_info' ? Promise.reject(error) : undefined))
    renderSection()
    await userEvent.click(
      await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    )
    await waitFor(() => expect(warnSpy).toHaveBeenCalledWith('Failed to read local runtimes', error))
    await openMonitor(userEvent.setup())
    expect(screen.getByText('Apple M5 GPU')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('renders only the downloading row when progress changes', async ({ onTestFinished }) => {
    const reads = vi.spyOn(localModelHooks, 'useLocalModelSnapshot')
    onTestFinished(() => reads.mockRestore())
    mockRoutes(() => undefined)
    publishLocalModelStatus(OCR, { status: 'ready', percent: 100 })
    publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 12 })
    renderSection()
    await screen.findByText(/12%/)
    reads.mockClear()
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 37 }))
    expect(screen.getByText(/37%/)).toBeInTheDocument()
    expect(reads).not.toHaveBeenCalledWith(OCR)
    expect(reads).toHaveBeenCalledWith(EMBEDDING)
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

    renderSection()
    await openModel()

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.download'))
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 0 }))
    await closeModel()

    act(() => publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 45 }))
    expect(within(screen.getByRole('list')).getByText(/45%/)).toBeVisible()
    await openModel('Qwen3 Embedding 0.6B')
    expect(within(embeddingCard()).getByText('45%')).toBeInTheDocument()
    const cancel = within(embeddingCard()).getByRole('button', { name: 'settings.dependencies.localModels.cancel' })

    await user.click(cancel)
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.cancel', { id: EMBEDDING }))
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 }))

    await waitFor(() =>
      expect(within(embeddingCard()).getByText('settings.dependencies.localModels.download')).toBeInTheDocument()
    )
    expect(screen.queryByText('settings.dependencies.localModels.notice.short.downloadFailed')).not.toBeInTheDocument()
  })

  it('surfaces a failure notice when the download genuinely fails', async () => {
    const user = userEvent.setup()
    mockRoutes((route, input) => {
      if (route === 'local_model.download' && input?.id === EMBEDDING) return Promise.reject(new Error('boom'))
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })

    renderSection()
    await openModel()

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.download'))

    // No cancel in play → the failure is real and must be shown.
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.short.downloadFailed')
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

    renderSection()

    expect(await screen.findByText('settings.dependencies.localModels.notice.short.missingRuntime')).toBeVisible()
    const modelCard = await openModel('PP-OCRv6 medium')

    expect(
      within(modelCard).getByText('settings.dependencies.localModels.notice.short.missingRuntime')
    ).toBeInTheDocument()
    expect(within(modelCard).getByText('settings.dependencies.localModels.complete')).toBeInTheDocument()
  })

  it('shows a shared failure as retryable when reopening settings', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.download') return Promise.resolve({ result: 'ready' })
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, {
      status: 'error',
      percent: 0,
      errorCode: 'download_failed',
      errorDetail: {
        target: 'weights',
        attempts: [
          { url: 'https://github.com/weights', status: 404, reason: 'HTTP 404' },
          { url: 'https://mirror.test/weights', reason: 'net::ERR_ADDRESS_INVALID' }
        ]
      }
    })

    renderSection()
    await openModel()

    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.short.downloadFailed')
      ).toBeInTheDocument()
    )
    expect(within(embeddingCard()).getByText(/HTTP 404.*github.com\/weights/)).toBeInTheDocument()
    expect(within(embeddingCard()).getByText(/ERR_ADDRESS_INVALID.*mirror.test\/weights/)).toBeInTheDocument()
    await user.click(within(embeddingCard()).getByText('common.retry'))

    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id: EMBEDDING }))
    act(() => publishLocalModelStatus(EMBEDDING, { status: 'ready', percent: 100 }))
    expect(screen.queryByText(/HTTP 404|ERR_ADDRESS_INVALID/)).not.toBeInTheDocument()
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.remove', { id: EMBEDDING })
  })

  it('replaces a stale incomplete-cache notice when the retry itself fails in transport', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.download') return Promise.reject(new Error('ipc transport failed'))
      return Promise.resolve()
    })
    publishLocalModelStatus(EMBEDDING, { status: 'error', percent: 0, errorCode: 'incomplete_cache' })

    renderSection()
    await openModel()
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.short.incompleteCache')
      ).toBeInTheDocument()
    )

    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.repair'))

    // The failed retry is a download/transport failure — the repair wording must not
    // survive it via an errorCode left behind by the earlier status probe.
    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.short.downloadFailed')
      ).toBeInTheDocument()
    )
    expect(
      within(embeddingCard()).queryByText('settings.dependencies.localModels.notice.short.incompleteCache')
    ).not.toBeInTheDocument()
  })

  it('words an incomplete-cache error as repair-by-redownload, not a connection problem', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(EMBEDDING, { status: 'error', percent: 0, errorCode: 'incomplete_cache' })

    renderSection()
    await openModel()

    await waitFor(() =>
      expect(
        within(embeddingCard()).getByText('settings.dependencies.localModels.notice.short.incompleteCache')
      ).toBeInTheDocument()
    )
    // The generic connection wording would be wrong on both counts here.
    expect(screen.queryByText('settings.dependencies.localModels.notice.short.downloadFailed')).not.toBeInTheDocument()
    expect(
      within(embeddingCard()).getByTitle('settings.dependencies.localModels.notice.incompleteCache')
    ).toBeInTheDocument()
    expect(within(embeddingCard()).getByText('settings.dependencies.localModels.repair')).toBeInTheDocument()
  })

  it('says which stage a download is in and which mirror serves the model files', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(EMBEDDING, { status: 'downloading', percent: 5, stage: 'runtime', source: 'stale.example' })

    renderSection()
    await openModel()

    expect(
      await within(embeddingCard()).findByText('settings.dependencies.localModels.stage.runtime')
    ).toBeInTheDocument()
    expect(within(embeddingCard()).queryByText(/stale\.example/)).not.toBeInTheDocument()

    act(() =>
      publishLocalModelStatus(EMBEDDING, {
        status: 'downloading',
        percent: 5,
        runtimePercent: 43,
        stage: 'runtime',
        source: 'github.com'
      })
    )
    expect(within(embeddingCard()).getByText(/github\.com/)).toBeInTheDocument()
    expect(within(embeddingCard()).getByText(/43%/)).toBeInTheDocument()

    act(() =>
      publishLocalModelStatus(EMBEDDING, {
        status: 'downloading',
        percent: 30,
        stage: 'weights',
        source: 'hf-mirror.com'
      })
    )
    expect(within(embeddingCard()).getByText('settings.dependencies.localModels.stage.weights')).toBeInTheDocument()
    expect(within(embeddingCard()).getByText(/hf-mirror\.com/)).toBeInTheDocument()

    act(() =>
      publishLocalModelStatus(EMBEDDING, {
        status: 'downloading',
        percent: 64,
        stage: 'weights',
        source: 'modelscope.cn',
        bytesPerSecond: 10 * 1024 * 1024,
        etaSeconds: 75
      })
    )
    expect(within(embeddingCard()).getByText(/10(\.0)? MB\/s/)).toBeInTheDocument()
    expect(within(embeddingCard()).getByText(/1m 15s/)).toBeInTheDocument()
    expect(within(embeddingCard()).getByText(/64%/)).toBeInTheDocument()

    act(() =>
      publishLocalModelStatus(EMBEDDING, {
        status: 'downloading',
        percent: 99,
        stage: 'verifying',
        source: 'modelscope.cn'
      })
    )
    expect(within(embeddingCard()).getByText('settings.dependencies.localModels.stage.verifying')).toBeInTheDocument()
    expect(within(embeddingCard()).queryByText(/MB\/s/)).not.toBeInTheDocument()
  })

  it.each([
    { status: 'error', errorCode: 'incomplete_cache' },
    // Weights kept but the projector missing reads as not_downloaded, not as a broken install.
    { status: 'not_downloaded' }
  ] as const)('offers to resume an interrupted download that kept some files ($status)', async (state) => {
    const user = userEvent.setup()
    mockRoutes(() => Promise.resolve({ result: 'ready' }))
    publishLocalModelStatus(EMBEDDING, {
      ...state,
      percent: 0,
      keptBytes: 600 * 1024 ** 2,
      remainingDownloadBytes: 14 * 1024 ** 2
    })

    renderSection()
    await openModel()

    expect(
      await within(embeddingCard()).findByText('settings.dependencies.localModels.notice.short.partial')
    ).toBeInTheDocument()
    expect(screen.queryByText('settings.dependencies.localModels.notice.short.incompleteCache')).not.toBeInTheDocument()
    await user.click(within(embeddingCard()).getByText('settings.dependencies.localModels.resume'))
    expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id: EMBEDDING })
  })

  it('lets a paused chat model with kept files delete them from the menu', async () => {
    const user = userEvent.setup()
    const id = 'qwen3.5-4b-q4_k_m'
    const keptBytes = 24 * 1024 ** 2
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.remove') {
        publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0 })
        return { removed: true }
      }
      return { status: 'not_downloaded', percent: 0, keptBytes }
    })
    publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0, keptBytes })
    vi.mocked(popup.confirm).mockResolvedValueOnce(true)

    renderSection()
    const card = await openModel()
    expect(within(card).getByText('settings.dependencies.localModels.notice.short.partial')).toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: /common\.more/ }))
    await user.click(await screen.findByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' }))

    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.remove', { id }))
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'settings.dependencies.localModels.uninstallConfirm' })
    )
  })

  it('keeps delete local files available for a paused embedding model with kept files', async () => {
    const user = userEvent.setup()
    mockRoutes((route) => {
      if (route === 'local_model.remove') {
        publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })
        return { removed: true }
      }
      return undefined
    })
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0, keptBytes: 600 * 1024 ** 2 })
    vi.mocked(popup.confirm).mockResolvedValueOnce(true)

    renderSection()
    const card = await openModel()
    await user.click(within(card).getByRole('button', { name: /common\.more/ }))
    await user.click(await screen.findByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' }))

    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.remove', { id: EMBEDDING }))
  })

  it('shows an explicit unsupported state once both cards report unsupported (e.g. Intel Mac)', async () => {
    mockRoutes(() => Promise.resolve())
    publishLocalModelStatus(EMBEDDING, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus(OCR, { status: 'unsupported', percent: 0 })

    renderSection()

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
      if (route === 'local_model.list')
        return { models: [{ id: asr, task: 'asr', display: { nameKey: 'settings.voice.model.funasr' } }] }
      if (route === 'local_model.download') return { result: 'ready' }
      if (route === 'ai.voice.models.list') return { models: [] }
      return undefined
    })
    renderSection()
    const card = await openModel()
    expect(within(card).getByText('settings.voice.model.funasr')).toBeInTheDocument()
    await userEvent
      .setup()
      .click(within(card).getByRole('button', { name: 'settings.dependencies.localModels.download' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id: asr })
    act(() => publishLocalModelStatus(asr, { status: 'ready', percent: 100 }))
    const readyBadge = within(card).getByText('settings.dependencies.localModels.status.ready')
    expect(readyBadge).toBeInTheDocument()
    // The ready state stays in the success family: it must not fall back to the brand colour (#26612).
    expect(readyBadge).not.toHaveClass('text-primary')
    expect(card.querySelector('.text-primary')).toBeNull()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.voice.recognition.model_id')).toBe(
      'local-voice::apple-system-asr'
    )
  })

  it('shows all supported tasks in one list and filters speech models together', async () => {
    const chat = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') {
        return {
          host: HOST,
          models: [
            ...LISTED_MODELS.models,
            { id: 'funasr-nano-int8', task: 'asr', display: { nameKey: 'settings.voice.model.funasr' } },
            { id: 'kokoro-multi-lang-v1.1', task: 'tts', display: { nameKey: 'settings.voice.model.kokoro_tts' } },
            listedChat(chat)
          ]
        }
      }
      return undefined
    })
    publishLocalModelStatus(chat, { status: 'unsupported', percent: 0 })

    renderSection()

    expect(await screen.findAllByRole('listitem')).toHaveLength(5)
    expect(screen.queryByText('5')).not.toBeInTheDocument()
    for (const key of ['embedding', 'ocr', 'asr', 'tts']) {
      expect(
        within(screen.getByRole('list')).getByText(`settings.dependencies.localModels.group.${key}`)
      ).toBeInTheDocument()
    }
    await userEvent.click(await screen.findByRole('button', { name: 'models.filter' }))
    const tabs = within(await screen.findByRole('menu'))
    expect(tabs.getAllByRole('menuitem').map((tab) => tab.textContent?.replace(/\d+$/, ''))).toEqual([
      'common.all',
      'settings.dependencies.localModels.category.llm',
      'settings.dependencies.localModels.category.embedding',
      'settings.dependencies.localModels.category.ocr',
      'settings.dependencies.localModels.category.audio'
    ])
    await userEvent.click(screen.getByRole('menuitem', { name: /category\.audio/ }))
    const audio = screen.getAllByRole('listitem').map((card) => card.textContent)
    expect(audio).toHaveLength(2)
    expect(audio.some((text) => text?.includes('settings.dependencies.localModels.group.asr'))).toBe(true)
    expect(audio.some((text) => text?.includes('settings.dependencies.localModels.group.tts'))).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'models.filter' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /^common\.all/ }))
    expect(await screen.findByText('settings.dependencies.localModels.fit.not_recommended')).toBeInTheDocument()
    await openModel('Qwen3.5 4B')
    expect(
      within(cardNamed('Qwen3.5 4B')).getByRole('button', { name: 'settings.dependencies.localModels.download' })
    ).toBeDisabled()
  })

  it('updates the runtime without requesting a model download or opening the wizard', async () => {
    const id = 'ryzen-test'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list')
        return {
          models: [
            {
              id,
              task: 'llm',
              display: { name: 'Ryzen' },
              versions: {
                installed: {
                  engine: 'ryzen-hybrid-bridge',
                  capabilities: [],
                  contextSize: 32768,
                  runtimeVersion: '0.1.2'
                },
                available: {
                  engine: 'ryzen-hybrid-bridge',
                  capabilities: [],
                  contextSize: 32768,
                  runtimeVersion: '0.1.3'
                },
                runtimeUpdateVersion: '0.1.3',
                runtimeUpdate: true
              }
            }
          ]
        }
      if (route === 'local_model.update_runtime') return 'ready'
      if (route === 'local_model.get_loaded_models') return null
      return { status: 'ready' }
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    renderSection()
    await openModel()
    await userEvent.click(await screen.findByRole('button', { name: /common\.more/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: /updateRuntime.*0.1.3/ }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.update_runtime', { id })
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.download', { id })
  })

  it('configures global keep-alive, storage directory, and cache cleanup in Advanced', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.get_runtime_info')
        return { onnxProvider: 'cpu', runtimes: [{ id: 'mlx-node', installed: true, version: '1.2.3' }] }
      if (route === 'local_model.get_storage_info')
        return {
          modelsDir: '/data/runtime/models',
          modelsBytes: 2 * 1024 ** 3,
          runtimesBytes: 128 * 1024 ** 2,
          cacheBytes: 64 * 1024 ** 2
        }
      if (route === 'local_model.clean_cache') return { freedBytes: 64 * 1024 ** 2 }
      return null
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    renderSection()
    await userEvent.click(
      await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    )
    expect(await screen.findByText('v1.2.3')).toBeInTheDocument()
    expect(await screen.findByText('/data/runtime/models')).toBeInTheDocument()

    const idleInput = screen.getByLabelText('settings.dependencies.localModels.idleUnloadMinutes')
    await userEvent.clear(idleInput)
    await userEvent.type(idleInput, '25')
    await userEvent.tab()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(25)

    await userEvent.click(screen.getByRole('button', { name: 'library.skill_detail.open_folder' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.open_models_dir')

    await userEvent.click(
      screen.getByRole('button', { name: 'settings.dependencies.localModels.advanced.storage.cleanCache' })
    )
    expect(mockRequest).toHaveBeenCalledWith('local_model.clean_cache')
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.get_monitor')
  })

  it('rejects fractional idle unload minutes on blur and keeps the previous value across tab switches', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.get_runtime_info') return { onnxProvider: 'cpu', runtimes: [] }
      if (route === 'local_model.get_storage_info')
        return { modelsDir: '/data/runtime/models', modelsBytes: 0, runtimesBytes: 0, cacheBytes: 0 }
      return null
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    MockUsePreferenceUtils.setPreferenceValue('feature.local_model.idle_unload_minutes', 5)
    const user = userEvent.setup()
    renderSection()

    const advancedTab = await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    const discoverTab = screen.getByRole('tab', { name: 'extensions.nav.discover' })
    await user.click(advancedTab)

    const getIdleInput = () => screen.getByLabelText('settings.dependencies.localModels.idleUnloadMinutes')
    const queryNever = () => screen.queryByText('settings.dependencies.localModels.advanced.idleUnload.never')

    expect(getIdleInput()).toHaveValue(5)
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
    expect(queryNever()).not.toBeInTheDocument()

    // Issue #31443: entering 0.5 and tabbing out twice must not truncate to 0 (Never).
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.clear(getIdleInput())
      await user.type(getIdleInput(), '0.5')
      await user.tab()

      expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
      expect(getIdleInput()).toHaveValue(5)
      expect(queryNever()).not.toBeInTheDocument()

      await user.click(discoverTab)
      await user.click(advancedTab)

      expect(getIdleInput()).toHaveValue(5)
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
      expect(queryNever()).not.toBeInTheDocument()
    }
  })

  it('rejects non-integer, negative, empty, and out-of-range idle unload minutes on Enter', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.get_runtime_info') return { onnxProvider: 'cpu', runtimes: [] }
      if (route === 'local_model.get_storage_info')
        return { modelsDir: '/data/runtime/models', modelsBytes: 0, runtimesBytes: 0, cacheBytes: 0 }
      return null
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    MockUsePreferenceUtils.setPreferenceValue('feature.local_model.idle_unload_minutes', 5)
    const user = userEvent.setup()
    renderSection()
    await user.click(await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' }))

    const idleInput = screen.getByLabelText('settings.dependencies.localModels.idleUnloadMinutes')
    const queryNever = () => screen.queryByText('settings.dependencies.localModels.advanced.idleUnload.never')

    for (const raw of ['0.5', '5.5', '-1', '', '35792']) {
      await user.clear(idleInput)
      if (raw) await user.type(idleInput, raw)
      await user.keyboard('{Enter}')

      expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
      expect(idleInput).toHaveDisplayValue('5')
      expect(idleInput).toHaveValue(5)
      expect(queryNever()).not.toBeInTheDocument()
    }
  })

  it('saves 0 as Never, restores positive integers, and normalizes leading zeros', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.get_runtime_info') return { onnxProvider: 'cpu', runtimes: [] }
      if (route === 'local_model.get_storage_info')
        return { modelsDir: '/data/runtime/models', modelsBytes: 0, runtimesBytes: 0, cacheBytes: 0 }
      return null
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    MockUsePreferenceUtils.setPreferenceValue('feature.local_model.idle_unload_minutes', 5)
    const user = userEvent.setup()
    renderSection()

    const advancedTab = await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    const discoverTab = screen.getByRole('tab', { name: 'extensions.nav.discover' })
    const reopenAdvanced = async () => {
      await user.click(discoverTab)
      await user.click(advancedTab)
    }
    await user.click(advancedTab)

    const getIdleInput = () => screen.getByLabelText('settings.dependencies.localModels.idleUnloadMinutes')
    const queryNever = () => screen.queryByText('settings.dependencies.localModels.advanced.idleUnload.never')

    await user.clear(getIdleInput())
    await user.type(getIdleInput(), '0')
    await user.tab()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(0)
    expect(getIdleInput()).toHaveValue(0)
    expect(queryNever()).toBeInTheDocument()

    await reopenAdvanced()
    expect(getIdleInput()).toHaveValue(0)
    expect(queryNever()).toBeInTheDocument()

    await user.clear(getIdleInput())
    await user.type(getIdleInput(), '5')
    await user.keyboard('{Enter}')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
    expect(getIdleInput()).toHaveValue(5)
    expect(queryNever()).not.toBeInTheDocument()

    // Remount so the mocked preference store reflects 5 before the next clear.
    await reopenAdvanced()
    await user.clear(getIdleInput())
    await user.type(getIdleInput(), '05')
    await user.tab()
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(5)
    expect(getIdleInput()).toHaveDisplayValue('5')
    expect(queryNever()).not.toBeInTheDocument()

    await user.clear(getIdleInput())
    await user.type(getIdleInput(), '0')
    await user.keyboard('{Enter}')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(0)
    expect(getIdleInput()).toHaveValue(0)
    expect(queryNever()).toBeInTheDocument()

    await reopenAdvanced()
    await user.clear(getIdleInput())
    await user.type(getIdleInput(), '00')
    await user.keyboard('{Enter}')
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.local_model.idle_unload_minutes')).toBe(0)
    expect(getIdleInput()).toHaveDisplayValue('0')
    expect(queryNever()).toBeInTheDocument()
  })

  it('updates outdated shared runtimes and opens installed runtime and model folders', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    let updated = false
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.get_runtime_info')
        return {
          onnxProvider: 'cpu',
          runtimes: [
            {
              id: 'mlx-node',
              installed: true,
              version: updated ? '1.3.0' : '1.2.3',
              ...(updated ? {} : { availableVersion: '1.3.0' })
            },
            { id: 'llama-server', installed: false, version: '0.1.0' }
          ]
        }
      if (route === 'local_model.update_shared_runtime') {
        updated = true
        return undefined
      }
      if (route === 'local_model.open_folder' || route === 'local_model.open_runtime_folder') return undefined
      return null
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    renderSection()
    await openModel()
    await userEvent.click(await screen.findByRole('button', { name: /common\.more/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'library.skill_detail.open_folder' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.open_folder', { id })
    await userEvent.click(await screen.findByRole('button', { name: 'common.close' }))

    await userEvent.click(
      await screen.findByRole('tab', { name: 'settings.dependencies.localModels.machine.advanced' })
    )
    expect(await screen.findByText('v1.2.3 → v1.3.0')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /llama-server.*open_folder/ })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'MLX · library.skill_detail.open_folder' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.open_runtime_folder', { id: 'mlx-node' })

    await userEvent.click(screen.getByRole('button', { name: 'settings.dependencies.localModels.updateRuntime' }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.update_shared_runtime', { id: 'mlx-node' })
    expect(await screen.findByText('v1.3.0')).toBeInTheDocument()
  })

  it('loads and releases a downloaded model without removing its files', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    let loaded = false
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [listedChat(id)] }
      if (route === 'local_model.load') loaded = true
      if (route === 'local_model.unload') loaded = false
      if (route === 'local_model.get_loaded_models')
        return loaded
          ? { id, state: 'loaded', session: { engine: 'llama-server', backend: 'cpu', fallbackReason: 'allocation' } }
          : null
      return { status: 'ready' }
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    renderSection()
    await openModel()
    await userEvent.click(await screen.findByRole('button', { name: 'settings.dependencies.localModels.load' }))
    await userEvent.click(await screen.findByRole('button', { name: 'settings.dependencies.localModels.unload' }))
    expect(await screen.findByRole('button', { name: 'settings.dependencies.localModels.load' })).toBeEnabled()
    expect(mockRequest.mock.calls.filter(([route]) => route === 'local_model.list')).toHaveLength(1)
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.remove', { id })
  })

  it.each([
    { mode: 'window', installed: true },
    { mode: 'embedded', installed: false }
  ] as const)('starts a conversation from $mode (model installed: $installed)', async ({ mode, installed }) => {
    const user = userEvent.setup()
    const chat = 'qwen3.5-4b-q4_k_m'
    const status = installed ? 'ready' : 'not_downloaded'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [listedChat(chat)] }
      if (route === 'local_model.download') return { result: 'ready' }
      return { status }
    })
    getModelOrProvider.mockResolvedValue({ isEnabled: true })
    publishLocalModelStatus(chat, { status, percent: installed ? 100 : 0 })
    renderSection(mode)
    await openModel()
    await user.click(
      await screen.findByRole('button', {
        name: installed ? 'settings.dependencies.localModels.use' : 'settings.dependencies.localModels.download'
      })
    )
    expect(await screen.findByText('local-llm::' + chat)).toBeVisible()
    expect(mockRequest.mock.calls.filter(([route]) => route === 'local_model.download')).toHaveLength(installed ? 0 : 1)

    await user.click(screen.getByRole('button', { name: 'Start conversation' }))
    if (mode === 'window') {
      expect(mockRequest).toHaveBeenCalledWith('navigation.open_route_in_main', {
        path: '/app/agents?agentId=new-agent'
      })
      expect(navigate).not.toHaveBeenCalled()
    } else {
      expect(navigate).toHaveBeenCalledWith({ to: '/app/agents', search: { agentId: 'new-agent' } })
      expect(mockRequest).not.toHaveBeenCalledWith('navigation.open_route_in_main', expect.anything())
    }
  })

  it('repairs only the GPU package and waits for a usable runtime before opening an Agent', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    const user = userEvent.setup()
    let missingAccelerator = true
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [{ id, task: 'llm' }] }
      if (route === 'local_model.download') return { result: 'ready' }
      return { status: 'ready', missingAccelerator }
    })
    getModelOrProvider.mockResolvedValue({ isEnabled: true })
    publishLocalModelStatus(id, { status: 'ready', percent: 100, missingAccelerator })
    renderSection()
    await openModel()
    const repair = await screen.findByRole('button', { name: 'settings.dependencies.localModels.repair' })
    await user.click(repair)
    expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id, repairAccelerator: true })
    expect(screen.queryByRole('button', { name: 'Start conversation' })).not.toBeInTheDocument()
    mockRequest.mockImplementationOnce(async () => ({ status: 'ready', missingAccelerator: true }))
    missingAccelerator = false
    await user.click(repair)
    expect(await screen.findByText('local-llm::' + id)).toBeVisible()
  })

  it('offers a new runtime for the installed weights without opening another Agent', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    const user = userEvent.setup()
    const versions = { installed: { releaseId: 'old' }, available: { releaseId: 'new' }, runtimeUpdate: false }
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [{ id, task: 'llm', versions, updateBytes: 0 }] }
      if (route === 'local_model.download') return { result: 'ready' }
      return { status: 'ready' }
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    renderSection()
    await openModel()
    const more = await screen.findByRole('button', { name: /common.more/ })
    await user.click(more)
    await user.click(await screen.findByRole('menuitem', { name: /settings.dependencies.update/ }))
    expect(mockRequest).toHaveBeenCalledWith('local_model.download', { id, releaseId: 'new' })
    expect(screen.queryByRole('button', { name: 'Start conversation' })).not.toBeInTheDocument()
  })

  it('returns to download after uninstalling a disabled chat model from the menu', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    const user = userEvent.setup()
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(id)] }
      if (route === 'local_model.remove') {
        publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0 })
        return { removed: true }
      }
      return { status: 'ready' }
    })
    getModelOrProvider.mockResolvedValue({ isEnabled: false })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    vi.mocked(popup.confirm).mockResolvedValueOnce(true)
    renderSection()
    await openModel()
    await user.click(await screen.findByRole('button', { name: 'settings.dependencies.localModels.use' }))
    await screen.findByRole('button', { name: 'settings.dependencies.localModels.enable' })
    await user.click(screen.getByRole('button', { name: /common\.more/ }))
    await user.click(await screen.findByRole('menuitem', { name: 'settings.dependencies.localModels.uninstall' }))
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.remove', { id }))
    expect(await screen.findByRole('button', { name: 'settings.dependencies.localModels.download' })).toBeEnabled()
  })

  it('re-enables a disabled local provider in place and then opens the wizard', async () => {
    const chat = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { host: HOST, models: [listedChat(chat)] }
      return { status: 'ready' }
    })
    getModelOrProvider.mockResolvedValueOnce({ isEnabled: true }).mockResolvedValueOnce({ isEnabled: false })
    publishLocalModelStatus(chat, { status: 'ready', percent: 100 })
    renderSection()
    await openModel()

    await userEvent.click(await screen.findByRole('button', { name: 'settings.dependencies.localModels.use' }))
    expect(
      await screen.findByText('settings.dependencies.localModels.notice.short.modelUnavailable')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start conversation' })).not.toBeInTheDocument()

    getModelOrProvider.mockResolvedValue({ isEnabled: true })
    await userEvent.click(screen.getByRole('button', { name: 'settings.dependencies.localModels.enable' }))
    expect(await screen.findByText('local-llm::' + chat)).toBeVisible()
  })

  it('offers deployment for an unrated model and places a larger downloaded model ahead of it', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    const larger = 'qwen3.5-4b-q4_k_m'
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            models: [
              { ...listedChat(larger), weightBytes: 2_740_937_888 },
              { ...listedChat(id), weightBytes: 730_895_168 }
            ]
          }
        : undefined
    )
    publishLocalModelStatus(larger, { status: 'ready', percent: 100, remainingDownloadBytes: 0 })
    renderSection()
    const [cached, option] = await screen.findAllByRole('listitem')
    expect(within(cached).getByText('Qwen3.5 4B')).toBeInTheDocument()
    await userEvent.click(within(cached).getByRole('button'))
    expect(screen.getByRole('button', { name: 'settings.dependencies.localModels.use' })).toBeEnabled()
    await closeModel()
    await userEvent.click(within(option).getByRole('button'))
    const card = screen.getByRole('article')
    expect(within(card).getByText('LFM2.5-1.2B-Instruct')).toBeInTheDocument()
    expect(within(card).getByText('settings.dependencies.localModels.fit.unverified')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'settings.dependencies.localModels.download' })).toBeEnabled()
  })

  it('only shows remaining download size when it differs at display precision', async () => {
    const id = 'qwen3.5-9b-q4_k_m'
    const weightBytes = 11 * 1024 ** 3
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list' ? { models: [{ ...listedChat(id), weightBytes }] } : undefined
    )
    publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0, remainingDownloadBytes: weightBytes + 1024 })
    renderSection()
    const detail = await openModel()
    expect(detail).not.toHaveTextContent('settings.dependencies.localModels.remainingDownload')
    act(() => publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0, remainingDownloadBytes: 1024 ** 3 }))
    await waitFor(() => expect(detail).toHaveTextContent('settings.dependencies.localModels.remainingDownload'))
  })

  it('labels a chat model with how its memory need fits this machine', async () => {
    const chat = 'qwen3.5-9b-q4_k_m'
    mockRequest.mockImplementation(async (route) => {
      if (route !== 'local_model.list') return undefined
      return {
        models: [
          LISTED_MODELS.models[0],
          { ...listedChat(chat), memory: { bytes: 9_135_007_808, contextSize: 65_536, fit: 'runnable' } }
        ]
      }
    })

    renderSection()

    const chatCard = await openModel('Qwen3.5 9B')

    expect(within(chatCard).getByText('settings.dependencies.localModels.fit.runnable')).toBeInTheDocument()
    expect(
      within(chatCard).getByText('Use its long context to ask follow-up questions about a document.')
    ).toBeInTheDocument()
    await closeModel()
    await userEvent.click(screen.getByRole('button', { name: 'models.filter' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /category\.embedding/ }))
    const embedding = await openModel('Qwen3 Embedding 0.6B')
    expect(within(embedding).queryByText(/settings\.dependencies\.localModels\.fit\./)).not.toBeInTheDocument()
  })

  it('defaults to recommended models in Discover and allows searching for or showing other models', async () => {
    const user = userEvent.setup()
    const fits = 'qwen3.5-4b-q4_k_m'
    const tooLarge = 'qwen3.8-flash-next-iq4_nl'
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: HOST,
            models: [
              { ...listedChat(fits), memory: { fit: 'recommended' } },
              { ...listedChat(tooLarge), memory: { fit: 'not_recommended' } }
            ]
          }
        : undefined
    )
    renderSection()

    expect(await screen.findByText('Qwen3.5 4B')).toBeVisible()
    expect(screen.queryByText('Qwen3.8-Flash-Next')).not.toBeInTheDocument()

    await user.type(await openSearch(user), 'flash')
    expect(screen.getByText('Qwen3.8-Flash-Next')).toBeVisible()
    expect(screen.queryByText('Qwen3.5 4B')).not.toBeInTheDocument()

    await user.clear(screen.getByRole('searchbox'))
    expect(screen.queryByText('Qwen3.8-Flash-Next')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'models.filter' }))
    await user.click(
      screen.getByRole('menuitemcheckbox', { name: 'settings.dependencies.localModels.fit.recommended', checked: true })
    )
    await user.click(screen.getByRole('button', { name: /Qwen3.8-Flash-Next/ }))
    expect(
      within(cardNamed('Qwen3.8-Flash-Next')).getByRole('button', {
        name: 'settings.dependencies.localModels.download'
      })
    ).toBeEnabled()
    await closeModel()
    await user.click(screen.getByRole('tab', { name: 'settings.skills.source.local' }))
    await user.click(screen.getByRole('tab', { name: 'extensions.nav.discover' }))
    expect(screen.getByText('Qwen3.5 4B')).toBeVisible()
    expect(screen.queryByText('Qwen3.8-Flash-Next')).not.toBeInTheDocument()
  })

  it('keeps an installed variant available when another variant fails, including after reopening settings', async () => {
    const user = userEvent.setup()
    const installed = 'qwen3.5-4b-q4_0'
    const preferred = 'qwen3.5-4b-q4_k_m'
    const failure = { status: 'error', percent: 0, errorCode: 'download_failed' } as const
    publishLocalModelStatus(installed, { status: 'ready', percent: 100 })
    publishLocalModelStatus(preferred, failure)
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: HOST,
            models: [
              { ...listedChat(preferred), memory: { fit: 'recommended' } },
              { ...listedChat(installed), memory: { fit: 'runnable' } }
            ]
          }
        : null
    )
    const first = renderSection()
    const row = () => within(screen.getByRole('list')).getByRole('button', { name: /Qwen3.5 4B/ })
    const ready = 'settings.dependencies.localModels.status.ready'
    const failed = 'settings.dependencies.localModels.notice.short.downloadFailed'
    await screen.findByText('Qwen3.5 4B')
    expect(within(row()).getByText(ready)).toBeVisible()
    expect(within(row()).queryByText(failed)).not.toBeInTheDocument()

    act(() => publishLocalModelStatus(preferred, { status: 'downloading', percent: 37 }))
    expect(within(row()).getByText(/37%/)).toBeVisible()
    act(() => publishLocalModelStatus(preferred, failure))
    expect(within(row()).getByText(ready)).toBeVisible()
    const detail = within(await openModel('Qwen3.5 4B'))
    expect(detail.getByText(failed)).toBeVisible()
    expect(detail.getByRole('button', { name: 'common.retry' })).toBeEnabled()
    await closeModel()
    await user.click(screen.getByRole('tab', { name: 'settings.skills.source.local' }))
    const local = within(await openModel('Qwen3.5 4B'))
    expect(local.getByText(ready)).toBeVisible()
    expect(local.getByRole('button', { name: 'settings.dependencies.localModels.use' })).toBeEnabled()
    first.unmount()

    renderSection()
    await screen.findByText('Qwen3.5 4B')
    expect(within(row()).getByText(ready)).toBeVisible()
    act(() => publishLocalModelStatus(installed, { status: 'not_downloaded', percent: 0 }))
    expect(within(row()).getByText(failed)).toBeVisible()
    expect(within(row()).queryByText(ready)).not.toBeInTheDocument()
  })

  it('lists vendor-tuned variants by default and keeps downloaded models first', async () => {
    const user = userEvent.setup()
    publishLocalModelStatus('qwen3.5-9b-q4_k_m', { status: 'ready', percent: 100 })
    publishLocalModelStatus('qwen3.5-9b-q4_0', { status: 'ready', percent: 100 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: { ...HOST, gpuVendor: 'apple' },
            models: [
              {
                ...listedChat('qwen3.5-4b-q4_k_m'),
                weightBytes: 3_200_000_000,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('qwen3.5-9b-q4_k_m'),
                weightBytes: 6_200_000_000,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('qwen3.5-4b-q4_0'),
                tunedFor: 'amd',
                weightBytes: 3_000_000_000,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('qwen3.5-9b-q4_0'),
                tunedFor: 'amd',
                weightBytes: 6_000_000_000,
                memory: { fit: 'recommended' }
              }
            ]
          }
        : undefined
    )
    renderSection()

    await screen.findAllByRole('listitem')
    expect(screen.queryByRole('button', { name: /vendor\./ })).not.toBeInTheDocument()

    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Qwen3.5 9B')).toBeInTheDocument()
    expect(within(rows[1]).getByText(/2 settings.dependencies.localModels.variants/)).toBeVisible()
    await openModel('Qwen3.5 9B')
    await user.click(screen.getByRole('button', { name: /Q4_0/ }))
    await user.click(screen.getByRole('menuitem', { name: /Q4_K_M/ }))
    expect(screen.getByRole('button', { name: /Q4_K_M/ })).toHaveAttribute('aria-expanded', 'false')
    await closeModel()
    await user.type(await openSearch(user), 'Q4_0')
    await user.click(screen.getByRole('button', { name: /Qwen3.5 4B/ }))
    expect(within(screen.getByRole('article')).getByText('Q4_0')).toBeInTheDocument()
  })

  it.each([
    ['CN', 'www.modelscope.cn', 'cn-owner/cn-model/resolve/ms-pin'],
    ['US', 'huggingface.co', 'owner/model/raw/hf-pin']
  ])('loads the pinned model card for %s and keeps the download action available', async (country, host, path) => {
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) =>
        String(input).endsWith('/README.md')
          ? new Response('---\nlicense: hidden\n---\n# Model guide')
          : Response.json(host === 'huggingface.co' ? { likes: 32 } : { Data: { Stars: 32 } })
      )
    onTestFinished(() => request.mockRestore())
    mockRequest.mockImplementation(async (route) =>
      route === 'system.get_ip_country'
        ? country
        : route === 'local_model.list'
          ? {
              host: HOST,
              models: [
                {
                  id: 'example',
                  task: 'llm',
                  display: {
                    name: 'Test',
                    repository: 'owner/model',
                    revision: 'hf-pin',
                    modelScope: { repo: 'cn-owner/cn-model', revision: 'ms-pin' }
                  }
                }
              ]
            }
          : null
    )
    renderSection()
    await openModel()
    expect(await screen.findByText('Model guide')).toBeInTheDocument()
    expect(screen.queryByText(/license: hidden/)).not.toBeInTheDocument()
    expect(request).toHaveBeenCalledWith(
      'https://' + host + (country === 'CN' ? '/models/' : '/') + path + '/README.md',
      expect.anything()
    )
    expect(screen.getByText('32')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.dependencies.localModels.download' })).toBeEnabled()
  })
  it('keeps the registry description available when the model card fails to load', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Offline'))
    onTestFinished(() => request.mockRestore())
    mockRequest.mockImplementation(async (route) =>
      route === 'system.get_ip_country'
        ? 'US'
        : route === 'local_model.list'
          ? {
              host: HOST,
              models: [
                {
                  id: 'example',
                  task: 'llm',
                  display: { name: 'Test', summary: 'Offline summary', repository: 'owner/model', revision: 'pin' }
                }
              ]
            }
          : null
    )
    renderSection()
    await openModel()
    expect(await screen.findByText('Offline summary')).toBeInTheDocument()
    expect(request).toHaveBeenCalledWith('https://huggingface.co/owner/model/raw/pin/README.md', expect.anything())
    expect(screen.getByRole('button', { name: 'settings.dependencies.localModels.download' })).toBeEnabled()
  })
  it('selects the recommended binding, switches its files and limits Local to installed variants', async () => {
    const user = userEvent.setup()
    const model = (id: string, fit: string, quant: string, engine: string) => ({
      id,
      task: 'llm',
      display: {
        modelId: 'example',
        name: 'Example',
        quant,
        files: [{ relPath: quant + '.gguf', sizeBytes: 100 }]
      },
      versions: { available: { engine, contextSize: 4096, capabilities: [] } },
      memory: { fit }
    })
    publishLocalModelStatus('installed', { status: 'ready', percent: 100 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: HOST,
            models: [
              model('installed', 'runnable', 'Q4', 'llama-server'),
              model('preferred', 'recommended', 'Q3', 'ryzen-hybrid-bridge'),
              { ...model('other', 'runnable', 'Q5', 'llama-server'), display: { modelId: 'other', name: 'Other' } }
            ]
          }
        : null
    )
    renderSection()
    await screen.findByText('Example')

    expect(within(screen.getByRole('list')).queryByText('Other')).not.toBeInTheDocument()
    const detail = await openModel('Example')
    expect(within(detail).getByRole('button', { name: /ryzen-hybrid-bridge/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.queryByText('Q3.gguf')).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: /title\.files/ }))
    expect(screen.getByText('Q3.gguf')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /ryzen-hybrid-bridge/ }))
    await user.click(screen.getByRole('menuitem', { name: /Q4/ }))
    await user.click(screen.getByRole('tab', { name: /title\.files/ }))
    expect(screen.getByText('Q4.gguf')).toBeInTheDocument()
    await closeModel()
    await user.click(screen.getByRole('tab', { name: 'settings.skills.source.local' }))
    await openModel('Example')
    expect(within(screen.getByRole('article')).getByText('Q4')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Q4/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Q3.gguf')).not.toBeInTheDocument()
  })

  it('orders non-downloaded models by cloud priority before weight while keeping downloaded models pinned at top', async () => {
    publishLocalModelStatus('gpt-oss-20b-mxfp4', { status: 'ready', percent: 100 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: { ...HOST, gpuVendor: 'apple' },
            models: [
              {
                ...listedChat('qwen3.5-4b-q4_k_m'),
                weightBytes: 3_200_000_000,
                priority: 5,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('qwen3.5-9b-q4_k_m'),
                weightBytes: 6_200_000_000,
                priority: 1,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('lfm2.5-1.2b-q4_k_m'),
                weightBytes: 700_000_000,
                memory: { fit: 'recommended' }
              },
              {
                ...listedChat('gpt-oss-20b-mxfp4'),
                weightBytes: 12_000_000_000,
                priority: 9,
                memory: { fit: 'recommended' }
              }
            ]
          }
        : undefined
    )
    renderSection()

    const rows = await screen.findAllByRole('listitem')
    const orderedNames = rows.map(
      (row) => within(row).getByText(/^(?:gpt-oss-20b|Qwen3\.5 9B|Qwen3\.5 4B|LFM2\.5-1\.2B-Instruct)$/).textContent
    )
    expect(orderedNames).toEqual(['gpt-oss-20b', 'Qwen3.5 9B', 'Qwen3.5 4B', 'LFM2.5-1.2B-Instruct'])
  })

  it('renders and searches the selected release metadata even when its ID has a built-in card', async () => {
    const user = userEvent.setup()
    const id = 'lfm2.5-1.2b-q4_k_m'
    const display = {
      name: 'Liquid Instruct',
      vendor: 'Liquid AI',
      quant: 'Q5_K_M',
      summary: { 'en-US': 'For short chats.' },
      repoLinks: ['LiquidAI/current']
    }
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? { host: HOST, models: [{ id, task: 'llm', display, memory: { fit: 'runnable' } }] }
        : undefined
    )
    renderSection()
    const row = await screen.findByRole('listitem')
    await user.type(await openSearch(user), 'short chats')
    const detail = await openModel('Liquid Instruct')
    expect(within(row).getByText('Liquid Instruct')).toBeInTheDocument()
    expect(within(detail).getByText('For short chats.')).toBeInTheDocument()
    expect(within(detail).getByText('Q5_K_M')).toBeInTheDocument()

    await user.click(within(detail).getByRole('button', { name: /more/i }))
    expect(await screen.findByRole('menuitem', { name: 'LiquidAI/current' })).toHaveAttribute(
      'href',
      'https://huggingface.co/LiquidAI/current'
    )
  })

  it('renders and searches dynamic cloud models missing from static MODEL_CARDS', async () => {
    const user = userEvent.setup()
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: { ...HOST, gpuVendor: 'amd' },
            models: [
              {
                id: 'qwen4-35b-a3b-ud-q4_k_m',
                task: 'llm' as const,
                weightBytes: 19_000_000_000,
                priority: 1,
                display: {
                  modelId: 'qwen4-35b-a3b',
                  format: 'gguf',
                  name: { 'en-US': 'Qwen4 35B A3B', 'zh-CN': 'Qwen4 35B A3B' },
                  vendor: 'Qwen',
                  quant: 'UD-Q4_K_M',
                  summary: { 'en-US': 'Fast MoE local model.', 'zh-CN': '高吞吐稀疏混合专家模型。' },
                  repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF']
                },
                memory: { fit: 'recommended', contextSize: 65_536 }
              },
              {
                ...listedChat('qwen3.5-4b-q4_k_m'),
                weightBytes: 3_200_000_000,
                priority: 2,
                memory: { fit: 'recommended' }
              }
            ]
          }
        : undefined
    )
    renderSection()

    const rows = await screen.findAllByRole('listitem')
    expect(within(rows[0]).getByText('Qwen4 35B A3B')).toBeInTheDocument()
    await openModel('Qwen4 35B A3B')
    expect(screen.getByText('UD-Q4_K_M')).toBeInTheDocument()
    expect(
      within(screen.getByRole('article')).getByText('settings.dependencies.localModels.fit.recommended')
    ).toBeInTheDocument()
    await closeModel()

    await user.type(await openSearch(user), 'UD-Q4_K_M')
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Qwen4 35B A3B')).toBeVisible()
  })

  it('keeps an installed incompatible_runtime model visible in Local tab with uninstall action and notice', async () => {
    const user = userEvent.setup()
    const id = 'qwen4-35b-a3b-ud-iq2_xs'
    publishLocalModelStatus(id, { status: 'unsupported', hintCode: 'incompatible_runtime', percent: 0 })
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') {
        return {
          host: HOST,
          models: [
            {
              id,
              task: 'llm',
              weightBytes: 25_000_000_000,
              display: {
                modelId: 'qwen4-35b-a3b',
                format: 'gguf',
                name: 'Qwen4 35B A3B',
                vendor: 'Qwen',
                quant: 'UD-IQ2_XS'
              },
              versions: { installed: { engine: 'llama-server', contextSize: 32768 } }
            }
          ]
        }
      }
      if (route === 'local_model.remove') return { removed: true }
      return undefined
    })

    renderSection()
    await user.click(await screen.findByRole('tab', { name: 'settings.skills.source.local' }))
    const detail = within(await openModel('Qwen4 35B A3B'))
    expect(detail.getByText('settings.dependencies.localModels.notice.short.incompatibleRuntime')).toBeVisible()
    expect(detail.getByText('settings.dependencies.localModels.notice.incompatibleRuntime')).toBeVisible()
    expect(detail.queryByRole('button', { name: 'settings.dependencies.localModels.download' })).not.toBeInTheDocument()
    expect(detail.queryByRole('button', { name: 'settings.dependencies.localModels.use' })).not.toBeInTheDocument()

    vi.mocked(popup.confirm).mockResolvedValueOnce(true)
    const uninstallBtn = detail.getByRole('button', { name: 'settings.dependencies.localModels.uninstall' })
    expect(uninstallBtn).toBeEnabled()
    await user.click(uninstallBtn)
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith('local_model.remove', { id }))
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'settings.dependencies.localModels.uninstallConfirm' })
    )
  })

  it('hides an uninstalled incompatible_runtime model from Local tab and disables download in Discover', async () => {
    const user = userEvent.setup()
    const id = 'qwen4-35b-a3b-ud-iq2_xs'
    publishLocalModelStatus(id, { status: 'unsupported', hintCode: 'incompatible_runtime', percent: 0 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: HOST,
            models: [
              {
                id,
                task: 'llm',
                weightBytes: 25_000_000_000,
                display: {
                  modelId: 'qwen4-35b-a3b',
                  format: 'gguf',
                  name: 'Qwen4 35B A3B',
                  vendor: 'Qwen',
                  quant: 'UD-IQ2_XS'
                },
                versions: { available: { engine: 'llama-server', contextSize: 32768 } }
              }
            ]
          }
        : undefined
    )

    renderSection()
    const detail = within(await openModel('Qwen4 35B A3B'))
    expect(detail.getByText('settings.dependencies.localModels.notice.short.incompatibleRuntime')).toBeVisible()
    expect(detail.getByRole('button', { name: 'settings.dependencies.localModels.download' })).toBeDisabled()
    await closeModel()

    await user.click(screen.getByRole('tab', { name: 'settings.skills.source.local' }))
    expect(screen.getByRole('status')).toHaveTextContent('settings.dependencies.localModels.emptyLocal')
  })

  it('lists a detected NPU under advanced and leaves the row out when none was found', async () => {
    const user = userEvent.setup()
    const listWith = (host: typeof HOST & { npu?: string }) =>
      mockRequest.mockImplementation(async (route) =>
        route === 'local_model.list' ? { host, models: LISTED_MODELS.models } : undefined
      )

    listWith({ ...HOST, npu: 'NPU Compute Accelerator Device' })
    const { unmount } = renderSection()
    await openMonitor(user)
    expect(await screen.findByText('NPU Compute Accelerator Device')).toBeInTheDocument()
    unmount()

    listWith(HOST)
    renderSection()
    await openMonitor(user)
    await screen.findByText('Apple M5 GPU')
    expect(screen.queryByText('settings.dependencies.localModels.machine.npu')).not.toBeInTheDocument()
  })

  it('switches to All and clears search on Free up space so downloaded models sorted at the top are visible', async () => {
    const user = userEvent.setup()
    const recommendedId = 'qwen3.5-4b-q4_k_m'
    const amdId = 'qwen3.5-4b-q4_0'
    publishLocalModelStatus(EMBEDDING, { status: 'ready', percent: 100 })
    publishLocalModelStatus(OCR, { status: 'error', percent: 0, errorCode: 'insufficient_disk' })
    publishLocalModelStatus(recommendedId, { status: 'error', percent: 0, errorCode: 'insufficient_disk' })
    publishLocalModelStatus(amdId, { status: 'ready', percent: 100 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? {
            host: { ...HOST, gpuVendor: 'apple' },
            models: [
              { ...LISTED_MODELS.models[0], weightBytes: 600_000_000 },
              { ...LISTED_MODELS.models[1], weightBytes: 130_000_000 },
              { ...listedChat(recommendedId), weightBytes: 3_200_000_000, memory: { fit: 'recommended' } },
              {
                ...listedChat(amdId),
                tunedFor: 'amd',
                weightBytes: 3_000_000_000,
                memory: { fit: 'recommended' }
              }
            ]
          }
        : undefined
    )
    renderSection()

    await screen.findAllByRole('listitem')
    await user.click(screen.getByRole('button', { name: 'models.filter' }))
    await user.click(screen.getByRole('menuitem', { name: /settings\.dependencies\.localModels\.category\.ocr/ }))
    expect(screen.queryByText('Q4_0')).not.toBeInTheDocument()
    await openModel('PP-OCRv6 medium')

    await user.click(
      within(cardNamed('PP-OCRv6 medium')).getByRole('button', {
        name: 'settings.dependencies.localModels.freeSpace'
      })
    )

    await openModel('Qwen3.5 4B')
    await waitFor(() => expect(screen.getByText('Q4_0')).toBeInTheDocument())
    await closeModel()
    expect(screen.getByRole('tab', { name: 'settings.skills.source.local' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Qwen3 Embedding 0.6B')).toBeInTheDocument()
  })

  it('retries a failed catalog request without treating failure as an empty catalog', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('probe failed')).mockResolvedValue(LISTED_MODELS)
    mockRequest.mockImplementation(async (route) => (route === 'local_model.list' ? list() : null))
    renderSection()
    const alert = await screen.findByRole('alert')
    expect(screen.queryByText('settings.dependencies.localModels.noMatches')).not.toBeInTheDocument()
    await userEvent.click(within(alert).getByRole('button', { name: 'common.retry' }))
    expect(await screen.findAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('holds a loading placeholder instead of an empty result until the model list arrives', async () => {
    let resolveList: ((value: typeof LISTED_MODELS) => void) | undefined
    mockRequest.mockImplementation((route: string) =>
      route === 'local_model.list'
        ? new Promise((resolve) => (resolveList = resolve))
        : Promise.resolve({ supported: false })
    )
    const { container } = renderSection()

    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument()
    expect(screen.queryByText('settings.dependencies.localModels.noMatches')).not.toBeInTheDocument()
    await act(async () => resolveList?.(LISTED_MODELS))
    expect(await screen.findAllByRole('listitem')).toHaveLength(2)
    expect(container.querySelector('[aria-busy="true"]')).not.toBeInTheDocument()
  })

  it('shows hardware without empty inference cards until a model has run', async () => {
    mockRoutes((route) =>
      route === 'local_model.get_monitor' ? { cpu: 42, availableBytes: 1024, recent: [] } : undefined
    )
    renderSection()
    await openMonitor(userEvent.setup())
    await waitFor(() => expect(screen.getByRole('region', { name: 'CPU' })).toHaveTextContent('42%'))
    for (const name of ['settings.usage.table.tps', 'settings.usage.table.ttft', 'agent.right_pane.info.context']) {
      expect(screen.queryByRole('region', { name })).not.toBeInTheDocument()
    }
  })

  it('keeps the latest request visible after the model is unloaded', async () => {
    mockRoutes((route) =>
      route === 'local_model.get_monitor'
        ? {
            availableBytes: 1024,
            recent: [{ id: 'qwen', timeFirstTokenMs: 125, timeCompletionMs: 350, outputTokens: 4 }]
          }
        : undefined
    )
    renderSection()
    await openMonitor(userEvent.setup())
    expect(await screen.findByText('settings.dependencies.localModels.machine.recent')).toBeVisible()
    expect(screen.getByRole('region', { name: 'settings.usage.table.ttft' })).toHaveTextContent('125 ms')
  })

  it('shows only the resident model metrics and distinguishes an idle GPU from a missing reading', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    mockRoutes((route) => {
      if (route === 'local_model.get_loaded_models')
        return { id, state: 'loaded', session: { engine: 'llama-server', loadMs: 350 } }
      if (route === 'local_model.get_monitor')
        return {
          gpu: 0,
          availableBytes: 1024,
          diskTotalBytes: 1000 * 1024 ** 3,
          diskFreeBytes: 250 * 1024 ** 3,
          recent: [
            { id, inputTokens: 10, outputTokens: 20, timeFirstTokenMs: 150, timeCompletionMs: 1150, contextSize: 100 },
            { id: 'other', timeFirstTokenMs: 777, timeCompletionMs: 900, outputTokens: 10, contextSize: 200 }
          ]
        }
      return undefined
    })
    renderSection()
    await openMonitor(userEvent.setup())
    expect(await screen.findByText('150 ms')).toBeInTheDocument()
    expect(screen.getByText('350 ms')).toBeInTheDocument()
    expect(screen.queryByText('777 ms')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'GPU' })).toHaveTextContent('0%')
    expect(screen.getByRole('progressbar', { name: 'agent.right_pane.info.context' })).toHaveAttribute('value', '30')
    expect(screen.getByRole('region', { name: 'agent.right_pane.info.context' })).toHaveTextContent('30%')
    expect(screen.getByRole('region', { name: 'settings.dependencies.localModels.machine.storage' })).toHaveTextContent(
      '75%'
    )
  })

  it('shows system thermal pressure without inventing sensor temperatures or NPU utilization', async () => {
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { ...LISTED_MODELS, host: { ...HOST, npu: 'Apple Neural Engine' } }
      if (route === 'local_model.get_monitor')
        return {
          thermal: 'fair',
          cpu: 42,
          cpuUser: 30,
          cpuSystem: 12,
          availableBytes: 1024,
          readBps: 0,
          writeBps: 1024,
          recent: []
        }
      return null
    })
    renderSection()
    await openMonitor(userEvent.setup())
    const card = (key: string) =>
      screen.getByRole('region', { name: 'settings.dependencies.localModels.machine.' + key })
    expect(
      screen.queryByRole('region', { name: 'settings.dependencies.localModels.machine.temperature' })
    ).not.toBeInTheDocument()
    expect(screen.getByText(/settings.dependencies.localModels.machine.fair/)).toBeInTheDocument()
    expect(screen.queryByText(/°C/)).not.toBeInTheDocument()
    expect(card('npu')).toHaveTextContent('Apple Neural Engine')
    expect(card('npu')).not.toHaveTextContent('%')
    expect(card('storage')).toHaveTextContent('settings.dependencies.localModels.machine.write')
    expect(screen.getByRole('region', { name: 'CPU' })).toHaveTextContent('30%')
  })

  it('places temperature readings on the corresponding processor rows and hides coarse thermal state', async () => {
    mockRoutes((route) =>
      route === 'local_model.get_monitor'
        ? { availableBytes: 1024, cores: 10, thermal: 'fair', cpuTemp: 63, gpuTemp: 52, recent: [] }
        : undefined
    )
    renderSection()
    await openMonitor(userEvent.setup())
    expect(screen.getByRole('region', { name: 'CPU' })).toHaveTextContent(
      'settings.dependencies.localModels.machine.celsius'
    )
    expect(screen.getByRole('region', { name: 'GPU' })).toHaveTextContent(
      'settings.dependencies.localModels.machine.celsius'
    )
    expect(screen.queryByText(/settings\.dependencies\.localModels\.machine\.fair/)).not.toBeInTheDocument()
  })

  it('only samples memory while visible, without reloading the model list or overlapping requests', async () => {
    const user = userEvent.setup()
    const reading = Promise.withResolvers<number>()
    const read = vi.fn().mockReturnValueOnce(reading.promise).mockResolvedValue(1024)
    mockRoutes((route) =>
      route === 'local_model.get_monitor'
        ? read().then((availableBytes: number) => ({ availableBytes, recent: [] }))
        : undefined
    )
    renderSection()
    await screen.findAllByRole('listitem')
    expect(read).not.toHaveBeenCalled()
    await openMonitor(user)
    expect(read).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()
    const hidden = vi.spyOn(document, 'hidden', 'get')
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000)
      })
      expect(read).toHaveBeenCalledTimes(1)
      await act(async () => {
        reading.resolve(2048)
        await reading.promise
      })
      const progress = screen.getByRole('progressbar', { name: 'settings.dependencies.localModels.machine.unified' })
      expect(progress).toHaveAttribute('value', '2048')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(progress).toHaveAttribute('value', '1024')
      hidden.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000)
      })
      expect(read).toHaveBeenCalledTimes(2)
      // The SWR provider registered its focus callback before the polling clock was mocked.
      vi.useRealTimers()
      hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
      expect(mockRequest.mock.calls.filter(([route]) => route === 'local_model.list')).toHaveLength(1)
    } finally {
      hidden.mockRestore()
      vi.useRealTimers()
    }
    await user.click(screen.getByRole('tab', { name: 'extensions.nav.discover' }))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('shows a single unified memory pool on Apple Silicon alongside technical details', async () => {
    mockRoutes(() => undefined)
    renderSection()
    await openMonitor(userEvent.setup())
    expect(screen.getByText('Apple M5')).toBeInTheDocument()
    expect(screen.getByText('macOS · arm64')).toBeInTheDocument()
    expect(
      screen.getByRole('progressbar', { name: 'settings.dependencies.localModels.machine.unified' })
    ).toHaveAttribute('value', String(HOST.availableBytes))
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    expect(screen.getByText('Metal')).toBeInTheDocument()
  })

  it.each([undefined, 0, 2 * 1024 ** 3])(
    'shows dedicated VRAM without inventing a free capacity (%s)',
    async (freeBytes) => {
      const host = {
        ...HOST,
        platform: 'win32',
        arch: 'x64',
        cpu: 'Intel Core',
        gpu: 'GeForce RTX',
        gpuVendor: 'nvidia',
        vram: { totalBytes: 8 * 1024 ** 3, freeBytes },
        engines: [
          { backend: 'cuda', status: 'available' },
          { backend: 'cpu', status: 'available' }
        ]
      }
      mockRequest.mockImplementation(async (route) => {
        if (route === 'local_model.list') return { ...LISTED_MODELS, host }
        if (route === 'local_model.get_loaded_models')
          return {
            id: 'chat',
            state: 'loaded',
            session: { engine: 'llama-server', backend: 'cpu', fallbackReason: 'allocation' }
          }
        return undefined
      })
      renderSection()
      await openMonitor(userEvent.setup())
      expect(screen.getByText('GeForce RTX')).toBeInTheDocument()
      expect(screen.getByText('settings.dependencies.localModels.engine.fallback')).toBeInTheDocument()
      expect(screen.getAllByRole('progressbar')).toHaveLength(freeBytes === undefined ? 1 : 2)
      expect(
        screen.getByText(
          freeBytes === undefined
            ? 'settings.dependencies.localModels.machine.vram'
            : 'settings.dependencies.localModels.machine.freeVram'
        )
      ).toBeInTheDocument()
    }
  )

  it('hides unsupported model downloads while retaining the supported ASR card', async () => {
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list')
        return {
          models: [
            ...LISTED_MODELS.models,
            { id: 'funasr-nano-int8', task: 'asr', display: { nameKey: 'settings.voice.model.funasr' } }
          ]
        }
      if (route === 'ai.voice.models.list') return { models: [] }
      return undefined
    })
    publishLocalModelStatus(EMBEDDING, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus(OCR, { status: 'unsupported', percent: 0 })
    publishLocalModelStatus('funasr-nano-int8', { status: 'not_downloaded', percent: 0 })
    renderSection()
    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('settings.voice.model.funasr')).toBeVisible()
  })

  it('lets a memory-constrained model resume a partial download', async () => {
    const id = 'qwen3.8-flash-next-iq4_nl'
    publishLocalModelStatus(id, { status: 'not_downloaded', percent: 0, keptBytes: 1024 * 1024 })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list'
        ? { host: HOST, models: [{ ...listedChat(id), memory: { fit: 'not_recommended' } }] }
        : undefined
    )

    renderSection()
    await openModel()
    expect(
      within(cardNamed('Qwen3.8-Flash-Next')).getByRole('button', {
        name: 'settings.dependencies.localModels.resume'
      })
    ).toBeEnabled()
  })

  it('shows the active capped context notice in settings when effectiveContextSize is smaller than configured and clears it on edit', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    getModelOrProvider.mockResolvedValueOnce({ name: 'Qwen3.5 4B', group: 'Qwen', supportsStreaming: true })
    const defaults = {
      contextSize: 131072,
      maxInputTokens: 0,
      maxOutputTokens: 0,
      temperature: 1,
      topK: 20,
      topP: 0.95,
      idleUnloadMinutes: 10
    }
    mockRequest.mockImplementation(async (route) => {
      if (route === 'local_model.list') return { models: [listedChat(id)] }
      if (route === 'local_model.get_chat_settings') {
        return { defaults, settings: defaults, maxContextSize: 262_144, effectiveContextSize: 69376 }
      }
      return undefined
    })
    publishLocalModelStatus(id, { status: 'ready', percent: 100 })
    const user = userEvent.setup()
    renderSection()
    await openModel()

    await user.click(await screen.findByRole('button', { name: /common\.more/ }))
    await user.click(await screen.findByRole('menuitem', { name: 'common.settings' }))
    const dialog = within(await screen.findByRole('dialog'))

    expect(
      await dialog.findByText('settings.dependencies.localModels.parameters.effectiveContextNotice')
    ).toBeInTheDocument()

    const context = dialog.getByRole('spinbutton', { name: 'models.detail.context_window' })
    await user.clear(context)
    await user.type(context, '65536')
    await user.tab()

    await waitFor(() =>
      expect(
        dialog.queryByText('settings.dependencies.localModels.parameters.effectiveContextNotice')
      ).not.toBeInTheDocument()
    )
  })

  it('auto-refreshes when registry revision advances and matches hyphenated searches against spaced names', async () => {
    const user = userEvent.setup()
    let includeDynamic = false
    mockRequest.mockImplementation(async (route) => {
      if (route !== 'local_model.list') return undefined
      return {
        host: HOST,
        models: includeDynamic
          ? [
              {
                ...listedChat('qwen3-4b-instruct-2507-q4_k_m'),
                weightBytes: 2_500_000_000,
                priority: 1,
                memory: { fit: 'recommended' },
                display: {
                  name: { 'en-US': 'Qwen3 4B Instruct 2507', 'zh-CN': 'Qwen3 4B Instruct 2507' },
                  vendor: 'Qwen',
                  quant: 'Q4_K_M'
                }
              },
              {
                ...listedChat('qwen3.5-4b-q4_k_m'),
                weightBytes: 3_200_000_000,
                priority: 2,
                memory: { fit: 'recommended' }
              }
            ]
          : [
              {
                ...listedChat('qwen3.5-4b-q4_k_m'),
                weightBytes: 3_200_000_000,
                priority: 2,
                memory: { fit: 'recommended' }
              }
            ]
      }
    })

    renderSection()
    expect(await screen.findByText('Qwen3.5 4B')).toBeVisible()
    expect(screen.queryByText('Qwen3 4B Instruct 2507')).not.toBeInTheDocument()

    includeDynamic = true
    act(() => {
      cacheService.setShared(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY, 1)
    })

    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2))
    expect(within(screen.getAllByRole('listitem')[0]).getByText('Qwen3 4B Instruct 2507')).toBeInTheDocument()

    await user.type(await openSearch(user), 'Qwen3-4B-Instruct-2507')
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Qwen3 4B Instruct 2507')).toBeVisible()
  })

  it('imports a runtime folder from the card instead of downloading', async () => {
    mockRoutes((route) => (route === 'file.select_folder' ? '/offline/runtime' : undefined))
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })
    renderSection()
    const card = await openModel('Qwen3 Embedding 0.6B')

    await userEvent.click(within(card).getByRole('button', { name: 'settings.dependencies.localModels.importRuntime' }))

    await waitFor(() =>
      expect(mockRequest).toHaveBeenCalledWith('local_model.import_runtime', {
        id: EMBEDDING,
        sourcePath: '/offline/runtime'
      })
    )
    expect(mockRequest).not.toHaveBeenCalledWith('local_model.download', expect.anything())
  })

  it('does not offer the offline import on a chat model whose first download failed', async () => {
    const chat = 'qwen3.5-4b-q4_k_m'
    publishLocalModelStatus(chat, { status: 'error', percent: 0, errorCode: 'download_failed' })
    mockRequest.mockImplementation(async (route) =>
      route === 'local_model.list' ? { host: HOST, models: [listedChat(chat)] } : null
    )
    renderSection()
    const card = await openModel()
    expect(
      within(card).queryByRole('button', { name: 'settings.dependencies.localModels.importRuntime' })
    ).not.toBeInTheDocument()
  })

  it('reports a failed import on the card', async () => {
    mockRoutes((route) => {
      if (route === 'file.select_folder') return '/offline/runtime'
      if (route === 'local_model.import_runtime') return Promise.reject(new Error('bad runtime'))
      return undefined
    })
    publishLocalModelStatus(EMBEDDING, { status: 'not_downloaded', percent: 0 })
    renderSection()
    const card = await openModel('Qwen3 Embedding 0.6B')

    await userEvent.click(within(card).getByRole('button', { name: 'settings.dependencies.localModels.importRuntime' }))

    expect(await screen.findByText('settings.dependencies.localModels.notice.short.importFailed')).toBeVisible()
  })
})
