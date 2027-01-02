import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useRef } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { ComposerSurfaceActions, ComposerSurfaceProps } from '@renderer/components/composer/ComposerSurface'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { dictationService, voiceTargetManager } from '@renderer/services/voice'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import type { FileEntry } from '@shared/data/types/file'
import type { EndpointType } from '@shared/data/types/model'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import type { PaintingData } from '../../model/types/paintingData'
import type { ImageNaturalSize } from '../../utils/computeImageNaturalSize'

// Keep t() returning raw keys: the renderer setup now initializes real i18n, but
// these assertions match the params button on its stable `common.settings` key.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

const captured = { surfaceProps: undefined as ComposerSurfaceProps | undefined }
const mockUseImageGenerationSupport = vi.hoisted(() => vi.fn())
const mockComputeImageNaturalSize = vi.hoisted(() => vi.fn<(src: string) => Promise<ImageNaturalSize | null>>())
const mockMaterializeInputs = vi.hoisted(() => vi.fn())
const mockIsEditImageModel = vi.hoisted(() => vi.fn(() => false))
// The composer's live draft attachments. Mutable because the image-required gate
// reads them, and its whole contract is that it tracks the draft rather than the
// last-generated `painting.inputFiles`.
const composerState = vi.hoisted(() => ({
  files: [] as ComposerAttachment[],
  vertexLoaded: true,
  filteredEndpoint: undefined as EndpointType | undefined,
  vertexEndpoint: 'google-generate-content' as EndpointType
}))

const imageGenerationSupportWithFields = {
  modes: {
    generate: {
      supports: {
        background: { type: 'enum', options: ['auto', 'transparent', 'opaque'], default: 'auto' },
        numImages: { type: 'range', min: 1, max: 10, default: 1 },
        quality: { type: 'enum', options: ['auto', 'low', 'medium', 'high'], default: 'auto' },
        size: { type: 'enum', options: ['auto', '1024x1024', '1536x1024', '1024x1536'], default: '1024x1024' }
      }
    }
  }
}

// Stand in for the Tiptap surface: expose the text + send wiring the variant drives.
vi.mock('@renderer/components/composer/ComposerSurface', () => ({
  default: function ComposerSurfaceStandIn(props: ComposerSurfaceProps) {
    captured.surfaceProps = props
    const input = useRef<HTMLTextAreaElement>(null)
    const { onActionsChange } = props
    useEffect(() => {
      onActionsChange?.({ focus: () => input.current?.focus() } as ComposerSurfaceActions)
    }, [onActionsChange])
    const { targetId, sourceEntityId } = props.voiceTarget ?? {}
    // Binds like the real surface, so dictation can only start for a target that exists.
    useEffect(() => {
      if (!targetId || !sourceEntityId) return
      return voiceTargetManager.bind({
        targetId,
        sourceEntityId,
        owner: window,
        captureReplaceRange: () => ({ from: 0, to: 0 }),
        replaceRange: () => true
      })
    }, [targetId, sourceEntityId])
    return (
      <div>
        {props.queueContent}
        {props.topContent}
        <textarea
          ref={input}
          aria-label="prompt"
          value={props.text}
          disabled={props.sendDisabled && false}
          onChange={(event) => props.onTextChange(event.target.value)}
        />
        <button
          type="button"
          aria-label="send"
          disabled={props.sendDisabled}
          onClick={() => props.onSendDraft({ text: props.text, tokens: [] })}>
          send
        </button>
        {props.renderLeftControls?.(undefined, { available: true, open: () => undefined })}
      </div>
    )
  }
}))

vi.mock('@renderer/components/composer/ComposerToolRuntime', () => ({
  ComposerToolRuntimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ComposerToolDerivedStateProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ComposerToolRuntimeHost: () => null,
  useComposerToolState: () => ({ files: composerState.files, isExpanded: false }),
  useComposerToolDispatch: () => ({ setFiles: vi.fn(), setIsExpanded: vi.fn() }),
  useComposerToolLauncherActions: () => ({ getLaunchers: () => [], dispatchLauncher: vi.fn() }),
  useComposerToolLauncherVersion: () => 0,
  useComposerTokenReconcile: () => vi.fn()
}))

vi.mock('@renderer/components/composer/tools/registry', () => ({
  getComposerToolConfig: () => ({ enableQuickPanel: true, enableDragDrop: true })
}))

vi.mock('@renderer/components/composer/variants/shared/ComposerControlScaffolding', () => ({
  COMPOSER_ICON_ONLY_LABEL_CLASS: 'sr-only',
  COMPOSER_ICON_ONLY_SELECTOR_BUTTON_CLASS: 'w-8 justify-center px-0',
  COMPOSER_SELECTOR_BUTTON_CLASS: '',
  ComposerToolbarControls: ({
    renderContextControls,
    unifiedPanelControl
  }: {
    renderContextControls: (a: { side: string; iconOnly: boolean }) => React.ReactNode
    unifiedPanelControl?: { available: boolean }
  }) => (
    <div>
      {renderContextControls({ side: 'bottom', iconOnly: false })}
      {unifiedPanelControl?.available ? <div data-testid="painting-plus-control" /> : null}
    </div>
  )
}))

vi.mock('@renderer/components/composer/variants/shared/composerTokens', () => ({
  fileToComposerToken: vi.fn()
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => [
    key === 'chat.message.font_size' ? 14 : key === 'feature.voice.recognition.model_id' ? null : false
  ]
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: vi.fn((query?: { providerId?: string }) => ({
    models: [
      { providerId: 'openai', apiModelId: 'gpt-image-1', name: 'GPT Image', type: ['image_gen'] },
      { providerId: 'gemini', apiModelId: 'gemini-nano-banana-3', name: 'Nano Banana 3', type: ['image_gen'] },
      {
        providerId: 'vertexai',
        apiModelId: 'gemini-nano-banana-3',
        name: 'Nano Banana 3',
        type: ['image_gen'],
        endpointTypes: [
          query?.providerId && composerState.filteredEndpoint
            ? composerState.filteredEndpoint
            : composerState.vertexEndpoint
        ]
      }
    ].filter((model) => composerState.vertexLoaded || model.providerId !== 'vertexai')
  }))
}))

vi.mock('@shared/utils/model', () => ({ isEditImageModel: mockIsEditImageModel }))

vi.mock('../PaintingImageGallery', () => ({
  PaintingImageGallery: ({
    maskEditable,
    hasMask,
    onEditMask,
    onClearMask
  }: {
    maskEditable?: boolean
    hasMask?: boolean
    onEditMask?: () => void
    onClearMask?: () => void
  }) => (
    <div data-testid="painting-image-gallery">
      {maskEditable && (
        <button type="button" onClick={onEditMask}>
          {hasMask ? 'paintings.mask.active' : 'paintings.mask.edit'}
        </button>
      )}
      {maskEditable && hasMask && (
        <button type="button" onClick={onClearMask}>
          paintings.mask.clear
        </button>
      )}
    </div>
  ),
  PaintingImageAddButton: () => <button type="button" data-testid="painting-image-add" />
}))

vi.mock('../../hooks/usePaintingComposerInputFiles', () => ({
  usePaintingComposerInputFiles: () => ({ materializeInputs: mockMaterializeInputs })
}))

vi.mock('../../hooks/useImageGenerationSupport', () => ({
  useImageGenerationSupport: mockUseImageGenerationSupport
}))

vi.mock('../PaintingModelSelector', () => ({
  default: () => <div data-testid="painting-model-selector" />
}))

vi.mock('../../utils/computeImageNaturalSize', () => ({
  computeImageNaturalSize: mockComputeImageNaturalSize
}))

vi.mock('../PaintingSettings', () => ({
  default: ({ upscale8kDisabled }: { upscale8kDisabled?: boolean }) => (
    <div data-testid="painting-settings" data-upscale8k-disabled={upscale8kDisabled ?? false} />
  )
}))

// Imported after mocks are registered.
const { default: PaintingComposer } = await import('../PaintingComposer')

const makePainting = (overrides: Partial<PaintingData> = {}): PaintingData => ({
  id: 'p1',
  providerId: 'openai',
  model: 'gpt-image-1',
  mode: 'generate',
  prompt: '',
  files: [],
  ...overrides
})

const renderComposer = (props: Partial<React.ComponentProps<typeof PaintingComposer>> = {}) => {
  const onPromptChange = vi.fn()
  const onGenerate = vi.fn()
  const handlers = {
    painting: makePainting(),
    generating: false,
    submitting: false,
    onPromptChange,
    onGenerate,
    onCancel: vi.fn(),
    onModelSelect: vi.fn(),
    onConfigChange: vi.fn(),
    onGenerateRandomSeed: vi.fn(),
    ...props
  }
  const view = render(<PaintingComposer {...(handlers as React.ComponentProps<typeof PaintingComposer>)} />, {
    wrapper: QuickPanelProvider
  })
  return {
    onPromptChange,
    onGenerate,
    rerenderPainting: (painting: PaintingData) => view.rerender(<PaintingComposer {...handlers} painting={painting} />)
  }
}

const imageAttachment = (id: string): ComposerAttachment => ({
  fileTokenSourceId: id,
  path: `/tmp/${id}.png` as AbsoluteFilePath,
  name: id,
  origin_name: `${id}.png`,
  ext: '.png',
  size: 1,
  type: FILE_TYPE.IMAGE
})

/** Edit-only: an `edit` mode and no `generate` mode ⇒ an image is mandatory. */
const editOnlySupport = { modes: { edit: { supports: {} } } }

describe('PaintingComposer params entry point', () => {
  beforeEach(() => {
    mockUseImageGenerationSupport.mockReset()
    // A model with no registry parameter fields: the popover would hold only the timeout.
    mockUseImageGenerationSupport.mockReturnValue(undefined)
  })

  it('stays reachable for a fieldless model whose transport applies the timeout', () => {
    renderComposer({
      painting: makePainting({ providerId: 'modelscope', model: 'AI-ModelScope/stable-diffusion-xl-base-1.0' })
    })

    expect(screen.getByLabelText('common.settings')).toBeInTheDocument()
  })

  it('stays hidden for a fieldless model whose transport ignores the timeout', () => {
    renderComposer({ painting: makePainting({ providerId: 'dmxapi', model: 'doubao-seedream-5.0-lite' }) })

    expect(screen.queryByLabelText('common.settings')).not.toBeInTheDocument()
  })
})

describe('PaintingComposer', () => {
  beforeEach(() => {
    captured.surfaceProps = undefined
    composerState.files = []
    mockUseImageGenerationSupport.mockReset()
    mockUseImageGenerationSupport.mockReturnValue(imageGenerationSupportWithFields)
    mockMaterializeInputs.mockReset()
    mockMaterializeInputs.mockResolvedValue({ entries: [], complete: true })
    mockIsEditImageModel.mockReset()
    mockIsEditImageModel.mockReturnValue(false)
  })

  describe('after dictation failed', () => {
    beforeEach(() => {
      const snapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue({
        phase: 'failed',
        error: 'locale_limit_reached',
        elapsedMs: 0,
        recoveryAvailable: false
      })
      return () => snapshot.mockRestore()
    })

    it('shows the reason above the prompt and retries into the painting that is open now', async () => {
      const start = vi.spyOn(dictationService, 'startScoped').mockReturnValue({
        result: Promise.resolve(),
        stop: async () => {},
        cancel: async () => {}
      })
      onTestFinished(() => start.mockRestore())
      const { rerenderPainting } = renderComposer()
      expect(screen.getByRole('status')).toHaveTextContent('settings.voice.status.locale_limit_reached')
      rerenderPainting(makePainting({ id: 'p2' }))

      await userEvent.setup().click(screen.getByRole('button', { name: 'common.retry' }))

      expect(start).toHaveBeenCalledOnce()
      expect(voiceTargetManager.captureCurrent()).toMatchObject({ sourceEntityId: 'p2' })
      expect(screen.getByLabelText('prompt')).toHaveFocus()
    })

    it('dismisses the notice and returns to the prompt', async () => {
      const discard = vi.spyOn(dictationService, 'discard').mockResolvedValue()
      onTestFinished(() => discard.mockRestore())
      renderComposer()

      await userEvent.setup().click(screen.getByRole('button', { name: 'settings.voice.action.discard' }))

      expect(discard).toHaveBeenCalledOnce()
      expect(screen.getByLabelText('prompt')).toHaveFocus()
    })
  })

  it('keeps the prompt as plain text', () => {
    renderComposer()

    expect(captured.surfaceProps?.markdownLivePreview).toBeFalsy()
  })

  it('gates send and shows a reason for edit-only models missing an image', () => {
    mockIsEditImageModel.mockReturnValue(true)
    mockUseImageGenerationSupport.mockReturnValue(editOnlySupport)
    renderComposer({ painting: makePainting({ prompt: 'make the sky purple' }) })
    // Blocked even with prompt text, because no image is attached (files mock is empty).
    expect(captured.surfaceProps?.sendDisabled).toBe(true)
    expect(captured.surfaceProps?.sendBlockedReason).toBe('paintings.edit.image_required')
    expect(captured.surfaceProps?.placeholder).toBe('paintings.prompt_placeholder_upload_required')
  })

  it('releases the edit-only gate as soon as an image is in the draft', () => {
    // The gate must read the draft, not `painting.inputFiles`. Inputs are only
    // materialized onto the painting at generate time, so on a fresh edit-only
    // painting `inputFiles` stays empty no matter how many images are attached —
    // gating on it left send permanently disabled and materialization unreachable.
    mockIsEditImageModel.mockReturnValue(true)
    mockUseImageGenerationSupport.mockReturnValue(editOnlySupport)
    composerState.files = [imageAttachment('a')]
    renderComposer({ painting: makePainting({ prompt: 'make the sky purple', inputFiles: [] }) })
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  it('re-arms the edit-only gate when the last draft image is removed', () => {
    // The mirror failure: a painting that already generated carries entries in
    // `inputFiles`, so a gate reading them stays open after the user clears the
    // tray — and the send would reach the model with no image at all.
    mockIsEditImageModel.mockReturnValue(true)
    mockUseImageGenerationSupport.mockReturnValue(editOnlySupport)
    composerState.files = []
    renderComposer({
      painting: makePainting({
        prompt: 'make the sky purple',
        inputFiles: [{ id: 'fe-1', ext: 'png' } as unknown as FileEntry]
      })
    })
    expect(captured.surfaceProps?.sendDisabled).toBe(true)
    expect(captured.surfaceProps?.sendBlockedReason).toBe('paintings.edit.image_required')
  })

  it('ignores non-image draft attachments when gating an edit-only model', () => {
    mockIsEditImageModel.mockReturnValue(true)
    mockUseImageGenerationSupport.mockReturnValue(editOnlySupport)
    composerState.files = [{ ...imageAttachment('doc'), ext: '.pdf', type: FILE_TYPE.DOCUMENT }]
    renderComposer({ painting: makePainting({ prompt: 'make the sky purple' }) })
    expect(captured.surfaceProps?.sendDisabled).toBe(true)
    expect(captured.surfaceProps?.sendBlockedReason).toBe('paintings.edit.image_required')
  })

  it('does not gate on image for edit models that can also generate from text', () => {
    mockIsEditImageModel.mockReturnValue(true)
    mockUseImageGenerationSupport.mockReturnValue({
      modes: { generate: { supports: {} }, edit: { supports: {} } }
    })
    renderComposer({ painting: makePainting({ prompt: 'a cat' }) })
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  it('reports prompt edits to the page', () => {
    const { onPromptChange } = renderComposer()
    fireEvent.change(screen.getByLabelText('prompt'), { target: { value: 'a cat' } })
    expect(onPromptChange).toHaveBeenCalledWith('a cat')
  })

  it('syncs an externally selected prompt into the composer', () => {
    const { rerenderPainting } = renderComposer()

    rerenderPainting(makePainting({ prompt: 'a cinematic coastal house' }))

    expect(screen.getByLabelText('prompt')).toHaveValue('a cinematic coastal house')
  })

  it('hands the request its input resolver rather than resolved inputs', async () => {
    // The composer no longer orchestrates the send: materialization is the first
    // step of the request, run by its owner only after the preconditions pass.
    // What it owes the page is the capability, not the data.
    const { onGenerate } = renderComposer({ painting: makePainting({ prompt: 'a cat' }) })
    fireEvent.click(screen.getByLabelText('send'))
    await waitFor(() => expect(onGenerate).toHaveBeenCalledTimes(1))
    expect(onGenerate).toHaveBeenCalledWith(mockMaterializeInputs)
    // Nothing is materialized by the act of pressing send.
    expect(mockMaterializeInputs).not.toHaveBeenCalled()
  })

  it('disables send while a request it started is in flight', () => {
    renderComposer({ submitting: true, painting: makePainting({ prompt: 'a cat' }) })
    expect(screen.getByLabelText('send')).toBeDisabled()
  })

  it('disables send while generating', () => {
    renderComposer({ generating: true, painting: makePainting({ prompt: 'a cat' }) })
    expect(screen.getByLabelText('send')).toBeDisabled()
  })

  it('disables send while a request is in flight without showing the generation spinner', () => {
    // `submitting` and `generating` disable the button alike, but only `generating`
    // means the model is actually working — the pre-request window (guard +
    // materialize) must not render as generation in progress.
    //
    // Note this asserts the *disabled* affordance only. Refusing a re-entrant send
    // is the request owner's job (`usePaintingGenerationSubmit` holds the ref that
    // blocks a second call in the same tick, covered by its own test); the composer
    // deliberately keeps no send state to guard with.
    renderComposer({ submitting: true, painting: makePainting({ prompt: 'a cat' }) })

    expect(screen.getByLabelText('send')).toBeDisabled()
    expect(captured.surfaceProps?.isLoading).toBe(false)
  })

  it('does not render the image params button when imageGeneration support is missing', () => {
    mockUseImageGenerationSupport.mockReturnValue(undefined)

    renderComposer({ painting: makePainting({ providerId: 'openrouter', model: 'gpt-5-image' }) })

    expect(screen.queryByRole('button', { name: /common\.settings/ })).not.toBeInTheDocument()
  })

  it('renders the image params button when imageGeneration support produces fields', () => {
    mockUseImageGenerationSupport.mockReturnValue({
      modes: {
        generate: {
          supports: {
            size: { type: 'enum', options: ['1024x1024'], render: 'chips' }
          }
        }
      }
    })

    renderComposer({ painting: makePainting({ providerId: 'gateway', model: 'gpt-image-1' }) })

    expect(screen.getByRole('button', { name: /common\.settings/ })).toBeInTheDocument()
  })

  // The summary is folded into the params button's accessible name, so match on the
  // stable settings prefix rather than the full label.
  const paramsButton = () => screen.getByRole('button', { name: /common\.settings/ })

  it('previews the selected size on the params button', () => {
    renderComposer({ painting: makePainting({ params: { size: '1536x1024' } }) })
    expect(paramsButton()).toHaveTextContent('1536×1024')
  })

  it('previews automatic size when nothing is stored', () => {
    renderComposer({ painting: makePainting({ params: {} }) })
    expect(paramsButton()).toHaveTextContent('paintings.image_size_options.auto')
  })

  it('localizes the selected size through the shared option label instead of the raw enum', () => {
    renderComposer({ painting: makePainting({ params: { size: 'auto' } }) })
    // The summary must route `auto` through resolveOptions/sizeOptionLabel (its
    // localized labelKey) like the chips and prompt bar — not surface the bare
    // `auto` enum that deriveChipLabel(value, value) previously leaked here.
    expect(paramsButton()).toHaveTextContent('paintings.image_size_options.auto')
  })

  it('previews custom dimensions when size is custom', () => {
    renderComposer({
      painting: makePainting({ params: { size: 'custom', customSize_width: 800, customSize_height: 600 } })
    })
    expect(paramsButton()).toHaveTextContent('800×600')
  })

  it('does not preview invalid custom dimensions', () => {
    renderComposer({
      painting: makePainting({ params: { size: 'custom', customSize_width: 0, customSize_height: 600 } })
    })
    expect(paramsButton()).not.toHaveTextContent('0×600')
  })

  it('previews count, quality and background alongside size', () => {
    renderComposer({ painting: makePainting({ params: { numImages: 6, quality: 'low', background: 'auto' } }) })
    const button = paramsButton()
    expect(button).toHaveTextContent('6')
    expect(button).toHaveTextContent('paintings.image_size_options.auto')
    // i18next has no instance in tests, so option labels fall back to their keys.
    expect(button).toHaveTextContent('paintings.quality_options.low')
    expect(button).toHaveTextContent('paintings.background_options.auto')
  })

  it('previews the typed slider fallback for a malformed stored value', () => {
    renderComposer({ painting: makePainting({ params: { numImages: true } }) })
    const summaryParts = paramsButton().textContent?.split(' · ') ?? []
    expect(summaryParts).toContain('1')
    expect(summaryParts).not.toContain('true')
  })

  it('uses typed catalog fallbacks for wrong-typed option and integer values', () => {
    renderComposer({ painting: makePainting({ params: { size: true, numImages: '2.5' } }) })
    const summaryParts = paramsButton().textContent?.split(' · ') ?? []

    expect(summaryParts).toContain('paintings.image_size_options.auto')
    expect(summaryParts).toContain('1')
    expect(summaryParts).not.toContain('true')
    expect(summaryParts).not.toContain('2.5')
  })

  it('folds the summary into the params button accessible name', () => {
    renderComposer({ painting: makePainting({ params: { size: '1536x1024' } }) })
    // Summary (incl. registry defaults) is appended after the settings label.
    expect(paramsButton()).toHaveAccessibleName(/^common\.settings: .*1536×1024/)
  })
})

// The manager owns resource IO; these cases isolate the composer's insertion and draft boundaries.
vi.mock('../PaintingPromptPresetsDialog', () => ({
  PaintingPromptPresetsDialog: ({
    open,
    onApply,
    onOpenChange
  }: {
    open: boolean
    onApply: (content: string) => void
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="presets">
        <button
          type="button"
          onClick={() => {
            onApply('X')
            onOpenChange(false)
          }}>
          Apply preset
        </button>
      </div>
    ) : null
}))

describe('PaintingComposer prompt presets', () => {
  it('keeps a labelled dialog entry available without a resolved model or parameter fields', () => {
    mockUseImageGenerationSupport.mockReturnValue(undefined)
    renderComposer({ painting: makePainting({ providerId: '', model: '' }) })
    const entry = screen.getByRole('button', { name: 'settings.prompts.title' })
    expect(entry).toBeEnabled()
    expect(entry).toHaveTextContent('settings.prompts.title')
    expect(entry).toHaveAttribute('aria-haspopup', 'dialog')
    expect(entry).toHaveAttribute('aria-expanded', 'false')
  })

  it('appends to the latest cold draft, closes the manager, and never generates', () => {
    const { onPromptChange, onGenerate, rerenderPainting } = renderComposer({
      painting: makePainting({ prompt: 'old' })
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.prompts.title' }))
    expect(screen.getByRole('dialog', { name: 'presets' })).toBeVisible()
    rerenderPainting(makePainting({ prompt: 'AB' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply preset' }))
    expect(onPromptChange).toHaveBeenCalledWith('ABX')
    expect(onGenerate).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'presets' })).not.toBeInTheDocument()
  })

  it('preserves attached files and model selection when applying a preset', () => {
    const files = [imageAttachment('preset-image')]
    composerState.files = files
    const onModelSelect = vi.fn()
    const onConfigChange = vi.fn()
    const { onPromptChange } = renderComposer({
      painting: makePainting({ prompt: 'AB' }),
      onModelSelect,
      onConfigChange
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.prompts.title' }))
    const setFiles = captured.surfaceProps?.setFiles
    fireEvent.click(screen.getByRole('button', { name: 'Apply preset' }))
    expect(onPromptChange).toHaveBeenCalledWith('ABX')
    expect(composerState.files).toBe(files)
    expect(captured.surfaceProps?.filesCount).toBe(1)
    expect(setFiles).not.toHaveBeenCalled()
    expect(onModelSelect).not.toHaveBeenCalled()
    expect(onConfigChange).not.toHaveBeenCalled()
  })
})

it('uses the adapter that mounts while the preset manager is already open', () => {
  composerState.files = []
  const { onPromptChange, onGenerate } = renderComposer({ painting: makePainting({ prompt: 'AB' }) })
  fireEvent.click(screen.getByRole('button', { name: 'settings.prompts.title' }))
  const adapter = {
    getText: () => 'AB',
    insertText: vi.fn(),
    replaceRange: vi.fn(),
    deleteTriggerRange: vi.fn(),
    focus: vi.fn()
  }
  // The runtime replaces the toolbar subtree; the manager must survive and use its new adapter.
  render(captured.surfaceProps?.renderLeftControls?.(adapter, { available: false, open: () => undefined }))
  expect(screen.getByRole('dialog', { name: 'presets' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Apply preset' }))
  expect(adapter.insertText).toHaveBeenCalledWith('X')
  expect(adapter.focus).toHaveBeenCalled()
  expect(adapter.replaceRange).not.toHaveBeenCalled()
  expect(onPromptChange).not.toHaveBeenCalled()
  expect(onGenerate).not.toHaveBeenCalled()
})

// Painting-specific composition: the editor itself is covered by PaintingMaskEditorDialog.test.tsx.
vi.mock('../PaintingMaskEditorDialog', () => ({
  PaintingMaskEditorDialog: ({
    open,
    imageUrl,
    onApply
  }: {
    open: boolean
    imageUrl: string
    onApply: (maskDataUrl: string) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="mask editor" data-image-url={imageUrl}>
        <button type="button" onClick={() => onApply('data:image/png;base64,TUFTSw==')}>
          Apply mask
        </button>
      </div>
    ) : null
}))

describe('PaintingComposer Nano Banana 3 controls', () => {
  const generateAndUpscaleSupport = {
    modes: {
      generate: {
        supports: {
          aspectRatio: { type: 'enum', options: ['ASPECT_1_1', 'ASPECT_16_9'], default: 'ASPECT_1_1' },
          imageResolution: { type: 'enum', render: 'chips', options: ['1K', '2K', '4K', '8K'], default: '1K' }
        }
      },
      upscale: {
        requirePrompt: false,
        supports: { imageResolution: { type: 'enum', render: 'chips', options: ['2K', '4K', '8K'], default: '2K' } }
      }
    }
  }
  const maskDataUrl = 'data:image/png;base64,TUFTSw=='

  beforeEach(() => {
    composerState.filteredEndpoint = undefined
    mockComputeImageNaturalSize.mockReset()
    mockComputeImageNaturalSize.mockResolvedValue(null)
    captured.surfaceProps = undefined
    composerState.files = []
    mockUseImageGenerationSupport.mockReset()
    mockUseImageGenerationSupport.mockReturnValue(generateAndUpscaleSupport)
    mockIsEditImageModel.mockReset()
    mockIsEditImageModel.mockReturnValue(true)
  })

  it('switches to upscale, seeding its resolution and dropping the mask', () => {
    const onConfigChange = vi.fn()
    renderComposer({
      painting: makePainting({ params: { aspectRatio: 'ASPECT_16_9', imageResolution: '1K' }, maskDataUrl }),
      onConfigChange
    })

    fireEvent.click(screen.getByRole('button', { name: 'paintings.mode.upscale' }))

    expect(onConfigChange).toHaveBeenCalledWith({
      mode: 'upscale',
      // 1K is not an upscale target; the generate-only aspect ratio is kept for toggling back.
      params: { aspectRatio: 'ASPECT_16_9', imageResolution: '2K' },
      maskDataUrl: undefined
    })
  })

  it('offers no mode switch to models without an upscale mode', () => {
    mockUseImageGenerationSupport.mockReturnValue(imageGenerationSupportWithFields)
    renderComposer()

    expect(screen.queryByRole('button', { name: 'paintings.mode.upscale' })).not.toBeInTheDocument()
  })

  it('requires an image but no prompt while upscaling', () => {
    const { rerenderPainting } = renderComposer({ painting: makePainting({ mode: 'upscale', prompt: '' }) })

    expect(captured.surfaceProps?.sendDisabled).toBe(true)
    expect(captured.surfaceProps?.sendBlockedReason).toBe('paintings.upscale.image_required')
    expect(captured.surfaceProps?.placeholder).toBe('paintings.upscale.prompt_placeholder')

    composerState.files = [imageAttachment('photo')]
    rerenderPainting(makePainting({ mode: 'upscale', prompt: '' }))

    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  function makeNanoBananaUpscale(overrides: Partial<PaintingData> = {}) {
    return makePainting({
      providerId: 'gemini',
      model: 'gemini-nano-banana-3',
      mode: 'upscale',
      params: { imageResolution: '8K' },
      ...overrides
    })
  }

  async function openSettings() {
    fireEvent.click(screen.getByRole('button', { name: /common\.settings/ }))
    return screen.findByTestId('painting-settings')
  }

  it('blocks sending the selected 8K tier with a small input and lifts the block at 2K', async () => {
    composerState.files = [imageAttachment('small')]
    mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
    const draft = makeNanoBananaUpscale()
    const { rerenderPainting } = renderComposer({ painting: draft })
    const settings = await openSettings()
    await waitFor(() => expect(captured.surfaceProps?.sendDisabled).toBe(true))
    expect(captured.surfaceProps?.sendBlockedReason).toBe('paintings.upscale.requires_2k_for_8k')
    expect(settings).toHaveAttribute('data-upscale8k-disabled', 'true')

    rerenderPainting({ ...draft, params: { imageResolution: '2K' } })
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
    expect(mockComputeImageNaturalSize).toHaveBeenCalledTimes(1)
  })

  it('allows 2K when an inactive resolution field still contains 8K', async () => {
    composerState.files = [imageAttachment('small')]
    mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
    renderComposer({ painting: makeNanoBananaUpscale({ params: { imageResolution: '2K', resolution: '8K' } }) })
    const settings = await openSettings()
    await waitFor(() => expect(settings).toHaveAttribute('data-upscale8k-disabled', 'true'))
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
  })

  it('discards a small image result that finishes after its large replacement', async () => {
    const small = Promise.withResolvers<ImageNaturalSize>()
    const large = Promise.withResolvers<ImageNaturalSize>()
    mockComputeImageNaturalSize.mockImplementation((src) =>
      src.endsWith('/small.png') ? small.promise : large.promise
    )
    composerState.files = [imageAttachment('small')]
    const draft = makeNanoBananaUpscale()
    const { rerenderPainting } = renderComposer({ painting: draft })
    const settings = await openSettings()
    composerState.files = [imageAttachment('large')]
    rerenderPainting(draft)
    expect(mockComputeImageNaturalSize).toHaveBeenNthCalledWith(1, expect.stringMatching(/small\.png$/))
    expect(mockComputeImageNaturalSize).toHaveBeenNthCalledWith(2, expect.stringMatching(/large\.png$/))
    await act(async () => large.resolve({ naturalWidth: 2048, naturalHeight: 2048 }))
    await act(async () => small.resolve({ naturalWidth: 512, naturalHeight: 512 }))

    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(settings).toHaveAttribute('data-upscale8k-disabled', 'false')
  })

  it.each([
    [2048, 2048],
    [4096, 512]
  ])('allows %i×%i input at 8K', async (naturalWidth, naturalHeight) => {
    composerState.files = [imageAttachment('large')]
    const decoded = Promise.withResolvers<ImageNaturalSize>()
    mockComputeImageNaturalSize.mockReturnValue(decoded.promise)
    renderComposer({ painting: makeNanoBananaUpscale() })
    const settings = await openSettings()
    await act(async () => decoded.resolve({ naturalWidth, naturalHeight }))
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(settings).toHaveAttribute('data-upscale8k-disabled', 'false')
  })

  it('clears the small input gate on switching to Generate with 8K selected', async () => {
    composerState.files = [imageAttachment('small')]
    mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
    const draft = makeNanoBananaUpscale()
    const { rerenderPainting } = renderComposer({ painting: draft })
    const settings = await openSettings()
    await waitFor(() => expect(settings).toHaveAttribute('data-upscale8k-disabled', 'true'))
    rerenderPainting({ ...draft, mode: 'generate', prompt: 'a banana' })
    expect(captured.surfaceProps?.sendDisabled).toBe(false)
    expect(settings).toHaveAttribute('data-upscale8k-disabled', 'false')
  })

  it('opens the mask editor on the first reference image and stores the applied mask', () => {
    composerState.files = [imageAttachment('base'), imageAttachment('style')]
    const onConfigChange = vi.fn()
    renderComposer({
      painting: makePainting({ providerId: 'gemini', model: 'gemini-nano-banana-3' }),
      onConfigChange
    })

    const maskButton = screen.getByRole('button', { name: 'paintings.mask.edit' })
    expect(screen.getByTestId('painting-image-gallery')).toContainElement(maskButton)
    fireEvent.click(maskButton)
    expect(screen.getByRole('dialog', { name: 'mask editor' })).toHaveAttribute(
      'data-image-url',
      'file:///tmp/base.png'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Apply mask' }))

    expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl })
  })

  it('hides the mask editor without a reference image, while upscaling, or on other models', () => {
    renderComposer({ painting: makePainting({ providerId: 'gemini', model: 'gemini-nano-banana-3' }) })
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
    cleanup()

    composerState.files = [imageAttachment('base')]
    const { rerenderPainting } = renderComposer({
      painting: makePainting({ providerId: 'gemini', model: 'gemini-nano-banana-3', mode: 'upscale' })
    })
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()

    rerenderPainting(makePainting({ providerId: 'gemini', model: 'gemini-2.5-flash-image' }))
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
  })

  function renderVertexComposer(endpoint: EndpointType, compatibleEndpoint?: EndpointType, mask?: string) {
    composerState.vertexEndpoint = endpoint
    composerState.files = composerState.vertexLoaded ? [imageAttachment('base')] : []
    const onConfigChange = vi.fn()
    const painting = makePainting({
      providerId: 'vertexai',
      model: 'gemini-nano-banana-3',
      prompt: 'edit',
      maskDataUrl: mask
    })
    const { rerenderPainting } = renderComposer({
      onConfigChange,
      painting,
      provider: {
        id: 'vertexai',
        name: 'VertexAI',
        apiKeys: [],
        authType: 'api-key',
        reportsActualCost: false,
        settings: {},
        isEnabled: true,
        defaultChatEndpoint: 'google-generate-content',
        endpointConfigs: {
          'google-generate-content': {
            baseUrl: 'https://us-central1-aiplatform.googleapis.com',
            adapterFamily: 'google-vertex'
          },
          ...(compatibleEndpoint && {
            [compatibleEndpoint]: { baseUrl: 'https://relay.example.com/v1', adapterFamily: 'openai-compatible' }
          })
        }
      }
    })
    return { onConfigChange, painting, rerenderPainting }
  }

  it('clears the hidden mask and keeps Send enabled when the same model refreshes to Vertex', () => {
    const { painting, rerenderPainting, onConfigChange } = renderVertexComposer(
      'openai-image-generation',
      'openai-image-generation',
      maskDataUrl
    )
    expect(screen.getByRole('button', { name: 'paintings.mask.active' })).toBeInTheDocument()
    expect(onConfigChange).not.toHaveBeenCalled()

    composerState.vertexEndpoint = 'google-generate-content'
    rerenderPainting(painting)
    expect(screen.queryByRole('button', { name: /paintings.mask/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'send' })).toBeEnabled()
    expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl: undefined })
  })

  it('keeps mask editing hidden when only the provider-filtered refresh succeeds', () => {
    const { painting, rerenderPainting } = renderVertexComposer('google-generate-content', 'openai-image-generation')
    composerState.filteredEndpoint = 'openai-image-generation'
    rerenderPainting(painting)

    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
  })

  it('can apply a new mask after the same model refreshes back from Vertex', () => {
    const { painting, rerenderPainting, onConfigChange } = renderVertexComposer(
      'google-generate-content',
      'openai-image-edit'
    )
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
    composerState.vertexEndpoint = 'openai-image-edit'
    rerenderPainting(painting)
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply mask' }))
    expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl })
  })

  it('preserves a compatible mask while the model and reference image load under a Vertex default', () => {
    composerState.vertexLoaded = false
    const { painting, rerenderPainting, onConfigChange } = renderVertexComposer(
      'openai-image-edit',
      'openai-image-edit',
      maskDataUrl
    )
    composerState.vertexLoaded = true
    rerenderPainting(painting)
    composerState.files = [imageAttachment('base')]
    rerenderPainting(painting)
    expect(onConfigChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'paintings.mask.active' })).toBeInTheDocument()
  })

  it('hides the mask entry where the provider adapter rejects masks', () => {
    renderVertexComposer('google-generate-content')
    expect(screen.getByTestId('painting-image-gallery')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
  })

  it('hides the mask entry for Vertex even with a compatible generation endpoint', () => {
    renderVertexComposer('google-generate-content', 'openai-image-generation')
    expect(screen.getByTestId('painting-image-gallery')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'paintings.mask.edit' })).not.toBeInTheDocument()
  })

  it.each(['openai-image-generation', 'openai-image-edit'] as const)(
    'opens and applies a mask on %s under a Vertex default',
    (endpoint) => {
      const { onConfigChange } = renderVertexComposer(endpoint, endpoint)
      const gallery = screen.getByTestId('painting-image-gallery')
      const maskButton = screen.getByRole('button', { name: 'paintings.mask.edit' })
      expect(gallery).toContainElement(maskButton)
      fireEvent.click(maskButton)
      expect(screen.getByRole('dialog', { name: 'mask editor' })).toHaveAttribute(
        'data-image-url',
        'file:///tmp/base.png'
      )
      fireEvent.click(screen.getByRole('button', { name: 'Apply mask' }))
      expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl })
    }
  )

  it('shows an applied mask with a quick remove action', () => {
    composerState.files = [imageAttachment('base')]
    const onConfigChange = vi.fn()
    renderComposer({
      painting: makePainting({ providerId: 'gemini', model: 'gemini-nano-banana-3', maskDataUrl }),
      onConfigChange
    })

    expect(screen.getByRole('button', { name: 'paintings.mask.active' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.clear' }))

    expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl: undefined })
  })

  it.each(['svg', 'SVG'])('blocks masked edits with %s output and allows either recovery', (outputFormat) => {
    composerState.files = [imageAttachment('base')]
    const onConfigChange = vi.fn()
    const painting = makePainting({
      providerId: 'gemini',
      model: 'gemini-nano-banana-3',
      prompt: 'make layers',
      maskDataUrl,
      params: { outputFormat }
    })
    const { onGenerate, rerenderPainting } = renderComposer({ painting, onConfigChange })
    const send = screen.getByRole('button', { name: 'send' })

    expect.soft(send).toBeDisabled()
    expect.soft(captured.surfaceProps?.sendDisabled).toBe(true)
    expect.soft(captured.surfaceProps?.sendBlockedReason).toBe('paintings.mask.svg_conflict')
    fireEvent.click(send)
    expect.soft(onGenerate).not.toHaveBeenCalled()
    expect.soft(onConfigChange).not.toHaveBeenCalled()
    onGenerate.mockClear()

    rerenderPainting({ ...painting, maskDataUrl: undefined, params: { outputFormat: 'svg' } })
    expect(send).not.toBeDisabled()
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
    fireEvent.click(send)
    expect(onGenerate).toHaveBeenCalledOnce()
    onGenerate.mockClear()

    rerenderPainting({ ...painting, params: { outputFormat: 'auto' } })
    expect(send).not.toBeDisabled()
    expect(captured.surfaceProps?.sendBlockedReason).toBeUndefined()
    fireEvent.click(send)
    expect(onGenerate).toHaveBeenCalledOnce()
  })

  it('drops the mask once its base image is replaced or removed', () => {
    composerState.files = [imageAttachment('base')]
    const onConfigChange = vi.fn()
    const painting = makePainting({ providerId: 'gemini', model: 'gemini-nano-banana-3', maskDataUrl })
    const { rerenderPainting } = renderComposer({ painting, onConfigChange })
    expect(onConfigChange).not.toHaveBeenCalled()

    composerState.files = [imageAttachment('base'), imageAttachment('extra')]
    rerenderPainting(painting)
    expect(onConfigChange).not.toHaveBeenCalled()

    composerState.files = [imageAttachment('other')]
    rerenderPainting(painting)
    expect(onConfigChange).toHaveBeenCalledWith({ maskDataUrl: undefined })
  })

  it('wires isClipboardFileSupported to the painting image allowlist', () => {
    renderComposer()
    const isSupported = captured.surfaceProps?.isClipboardFileSupported
    expect(isSupported).toBeTypeOf('function')
    expect(isSupported?.(imageAttachment('ok'))).toBe(true)
    expect(isSupported?.({ ...imageAttachment('bad'), ext: '.avif' })).toBe(false)
    expect(isSupported?.({ ...imageAttachment('heic'), ext: '.heic' })).toBe(false)
  })
})
