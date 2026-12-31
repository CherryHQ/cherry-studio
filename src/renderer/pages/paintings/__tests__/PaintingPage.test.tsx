import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ImgHTMLAttributes } from 'react'
import { useEffect, useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { TabIdContext } from '@renderer/hooks/tab'
import type { EndpointType } from '@shared/data/types/model'

import type * as ArtboardModule from '../components/Artboard'
import type { ArtboardProps } from '../components/Artboard'
import { usePaintingGenerationSubmit } from '../hooks/usePaintingGenerationSubmit'
import { usePaintingInitialDraft } from '../hooks/usePaintingInitialDraft'
import { usePaintingModelSwitch } from '../hooks/usePaintingModelSwitch'
import type { PaintingData } from '../model/types/paintingData'
import { PAINTING_MODEL_PARAMS_CACHE_KEY, writePersistedPaintingParams } from '../model/utils/persistedPaintingParams'

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  activeTab: false,
  files: [] as PaintingData['files'],
  generate: vi.fn(),
  generating: false,
  historyItems: [] as PaintingData[],
  historyIsLoading: false,
  draftModelId: undefined as string | undefined,
  draftProviderId: 'provider-1',
  endpoint: 'google-generate-content' as EndpointType,
  modelOptions: [{ value: 'model-1', isEnabled: true }] as { value: string; isEnabled?: boolean }[],
  persistedAt: undefined as string | undefined,
  saveCurrent: vi.fn(),
  submitting: false,
  templates: [] as { id: string; imageUrl: string; label: string; prompt: string }[]
}))

vi.mock('@renderer/hooks/tab/useTabsContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalTabsContext: () => ({ activeTabId: mocks.activeTab ? 'paintings-tab' : 'other-tab', tabs: [] })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@data/hooks/useCache', () => ({
  useCache: () => [undefined]
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  QuickPanelProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('../hooks/usePaintingTemplateCatalog', () => ({
  usePaintingTemplateCatalog: () => ({
    templates: mocks.templates
  })
}))

vi.mock('../components/Artboard', async (importOriginal) => {
  const { default: Artboard } = await importOriginal<typeof ArtboardModule>()
  return {
    default: (props: ArtboardProps) => (
      <div data-testid="painting-artboard">
        <Artboard {...props} />
      </div>
    )
  }
})

vi.mock('@renderer/components/ImageViewer', () => ({
  default: ({ src, alt, onLoad }: ImgHTMLAttributes<HTMLImageElement>) => <img src={src} alt={alt} onLoad={onLoad} />
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (query?: { providerId?: string }) => ({
    models: [
      {
        providerId: 'vertexai',
        apiModelId: 'gemini-nano-banana-3',
        endpointTypes: [query?.providerId ? 'google-generate-content' : mocks.endpoint]
      },
      { providerId: 'provider-a', apiModelId: 'model-a', name: 'Flux Schnell' },
      { providerId: 'provider-1', apiModelId: 'model-b', name: 'Composer Model B' },
      { providerId: 'provider-1', apiModelId: 'model-1', name: 'Default Composer Model' }
    ]
  })
}))

vi.mock('../hooks/usePaintingSizeInfo', () => ({
  usePaintingSizeInfo: () => ({ ratio: null, sizeLabel: undefined })
}))

vi.mock('../components/PaintingTemplateShowcase', () => ({
  default: ({
    prompt,
    templates,
    onSelect
  }: {
    prompt: string
    templates: readonly { id: string; imageUrl: string; label: string; prompt: string }[]
    onSelect: (prompt: string) => void
  }) => (
    <div data-testid="painting-template-showcase" role="group" aria-label="paintings.showcase.styles_label">
      {templates.map((template) => (
        <button
          key={template.id}
          type="button"
          aria-label={template.label}
          aria-pressed={prompt === template.prompt}
          onClick={() => onSelect(template.prompt)}
        />
      ))}
    </div>
  )
}))

vi.mock('../components/PaintingComposer', () => ({
  default: function MockPaintingComposer({
    painting,
    submitting,
    onGenerate,
    onModelSelect,
    onConfigChange,
    onFocusTargetChange
  }: {
    painting: { model?: string; prompt?: string; providerId: string; params?: Record<string, unknown> }
    submitting: boolean
    onGenerate: () => void
    onModelSelect: (selection: { providerId: string; modelId: string }) => void
    onConfigChange: (updates: Partial<PaintingData>) => void
    onFocusTargetChange?: (focus: (() => boolean) | undefined) => void
  }) {
    const promptRef = useRef<HTMLTextAreaElement>(null)
    useEffect(() => {
      const prompt = promptRef.current
      if (!onFocusTargetChange || !prompt) return
      onFocusTargetChange(() => {
        prompt.focus()
        return document.activeElement === prompt
      })
      return () => onFocusTargetChange(undefined)
    }, [onFocusTargetChange])

    return (
      <div
        data-testid="painting-composer"
        data-model-id={painting.model}
        data-provider-id={painting.providerId}
        data-params={JSON.stringify(painting.params ?? {})}
        style={{ height: painting.prompt ? 180 : 64 }}>
        <textarea ref={promptRef} aria-label="painting prompt" value={painting.prompt ?? ''} readOnly />
        <button type="button" disabled={submitting} onClick={onGenerate}>
          generate
        </button>
        <button type="button" onClick={() => onModelSelect({ providerId: 'provider-1', modelId: 'model-b' })}>
          select model B
        </button>
        <button
          type="button"
          onClick={() => onConfigChange({ params: { ...painting.params, quality: 'low', size: '1536x1024' } })}>
          set quality low
        </button>
        <button type="button" onClick={() => onConfigChange({ params: { ...painting.params, quality: 'auto' } })}>
          set quality auto
        </button>
      </div>
    )
  }
}))

vi.mock('../components/PaintingStrip', () => ({
  default: () => <div data-testid="painting-strip" />
}))

vi.mock('../hooks/usePaintingGenerationSubmit', () => ({
  usePaintingGenerationSubmit: vi.fn(() => ({
    generating: mocks.generating,
    submitting: mocks.submitting,
    submit: mocks.generate,
    cancel: mocks.cancel
  }))
}))

vi.mock('../hooks/usePaintingHistory', () => ({
  usePaintingHistory: () => ({
    items: mocks.historyItems,
    isLoading: mocks.historyIsLoading,
    hasMore: false,
    loadMore: vi.fn()
  })
}))

vi.mock('../hooks/usePaintingDraftDefaults', () => ({
  usePaintingDraftDefaults: () => ({
    providerId: mocks.draftProviderId,
    modelId: mocks.draftModelId
  })
}))

vi.mock('../hooks/usePaintingInitialDraft', () => ({
  usePaintingInitialDraft: vi.fn()
}))

vi.mock('../hooks/usePaintingList', () => ({
  usePaintingList: () => ({
    add: vi.fn(),
    remove: vi.fn(),
    saveCurrent: mocks.saveCurrent,
    select: vi.fn()
  })
}))

vi.mock('../hooks/usePaintingModelCatalog', () => ({
  usePaintingModelCatalog: () => ({
    currentModelOptions: mocks.modelOptions,
    ensureCurrentCatalog: vi.fn(),
    ensureProviderCatalog: vi.fn()
  })
}))

vi.mock('../hooks/usePaintingModelSwitch', () => ({
  usePaintingModelSwitch: vi.fn(
    ({ onPaintingChange }: { onPaintingChange: (patch: Partial<PaintingData>) => void }) =>
      ({ providerId, modelId }: { providerId: string; modelId: string }) =>
        onPaintingChange({ providerId, model: modelId })
  )
}))

vi.mock('../hooks/usePaintingProviderOptions', () => ({
  usePaintingProviderOptions: () => []
}))

vi.mock('../hooks/usePaintingResultSync', () => ({
  usePaintingResultSync: vi.fn()
}))

vi.mock('../model/paintingPipeline', () => ({
  createDefaultPainting: ({
    providerId,
    modelId,
    params
  }: {
    providerId: string
    modelId?: string
    params?: Record<string, unknown>
  }) => ({
    id: 'painting-1',
    providerId,
    mode: 'generate',
    prompt: '',
    files: mocks.files,
    params: params ? { ...params } : {},
    model: modelId,
    persistedAt: mocks.persistedAt
  })
}))

vi.mock('../model/utils/paintingGenerationParams', () => ({
  cacheToPaintingGenerationState: () => ({})
}))

const { default: PaintingPage } = await import('../PaintingPage')

const generatedFile: PaintingData['files'][number] = {
  id: 'generated-image',
  name: 'generated-image.png',
  origin_name: 'generated-image.png',
  path: '/tmp/generated-image.png',
  ext: '.png',
  size: 100,
  type: 'image',
  created_at: '2026-01-01T00:00:00.000Z',
  count: 1
}

function loadDisplayedImage(width: number, height: number) {
  const image = screen.getByRole('presentation')
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height }
  })
  fireEvent.load(image)
}

describe('PaintingPage showcase', () => {
  const hasExactText =
    (expected: string) =>
    (_content: string, element: Element | null): boolean =>
      element?.textContent === expected && Array.from(element.children).every((child) => child.textContent !== expected)

  beforeEach(() => {
    cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, {})
    mocks.activeTab = false
    mocks.cancel.mockReset()
    mocks.files = []
    mocks.generate.mockReset()
    mocks.generating = false
    mocks.historyItems = []
    mocks.historyIsLoading = false
    mocks.endpoint = 'google-generate-content'
    mocks.draftModelId = undefined
    mocks.draftProviderId = 'provider-1'
    mocks.modelOptions = [{ value: 'model-1', isEnabled: true }]
    mocks.persistedAt = undefined
    mocks.saveCurrent.mockReset()
    mocks.submitting = false
    mocks.templates = Array.from({ length: 25 }, (_, index) => ({
      id: index === 0 ? 'human-fragments-motion' : `template-${index}`,
      imageUrl: `/template-${index}.webp`,
      label: index === 0 ? 'Motion Step' : `painting template ${index}`,
      prompt: index === 0 ? 'Create a poster for ${CITY RHYTHM}' : `painting prompt ${index}`
    }))
  })

  it('uses the configured painting model for a new page draft', () => {
    mocks.draftProviderId = 'openai'
    mocks.draftModelId = 'dall-e-3'

    render(<PaintingPage />)

    expect(screen.getByTestId('painting-composer')).toHaveAttribute('data-provider-id', 'openai')
    expect(screen.getByTestId('painting-composer')).toHaveAttribute('data-model-id', 'dall-e-3')
  })

  it('passes the refreshed mask-compatible endpoint to generation without a catalog option', () => {
    mocks.draftProviderId = 'vertexai'
    mocks.draftModelId = 'gemini-nano-banana-3'
    const { rerender } = render(<PaintingPage />)
    const generationModel = () => vi.mocked(usePaintingGenerationSubmit).mock.lastCall?.[0].model
    expect.soft(generationModel()).toMatchObject({ endpointTypes: ['google-generate-content'] })

    mocks.endpoint = 'openai-image-generation'
    rerender(<PaintingPage />)
    expect(generationModel()).toMatchObject({ endpointTypes: ['openai-image-generation'] })
  })

  it('falls back to the first enabled model when the configured model is unavailable', () => {
    mocks.modelOptions = [
      { value: 'disabled-model', isEnabled: false },
      { value: 'enabled-model', isEnabled: true }
    ]

    render(<PaintingPage />)

    expect(screen.getByTestId('painting-composer')).toHaveAttribute('data-model-id', 'enabled-model')
  })

  it('blocks generation without a selected model', () => {
    mocks.submitting = true

    render(<PaintingPage />)

    expect(screen.getByRole('button', { name: 'generate' })).toBeDisabled()
  })

  it('keeps attributing output to the history receipt after selecting another composer model', async () => {
    const user = userEvent.setup()
    mocks.files = [generatedFile]
    mocks.draftModelId = 'model-a'
    mocks.historyItems = [
      {
        id: 'painting-1',
        providerId: 'provider-a',
        model: 'model-a',
        mode: 'generate',
        prompt: '',
        files: mocks.files
      }
    ]
    render(<PaintingPage />)
    loadDisplayedImage(4096, 2048)
    expect(screen.getByText(hasExactText('Flux Schnell · 4096×2048'))).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'paintings.prompt_dock.expand' }))
    await user.click(screen.getByRole('button', { name: 'select model B' }))

    expect(screen.getByTestId('painting-composer')).toHaveAttribute('data-model-id', 'model-b')
    expect(screen.getByText(hasExactText('Flux Schnell · 4096×2048'))).toBeVisible()
    expect(screen.queryByText(/Composer Model B/)).not.toBeInTheDocument()
  })

  it.each([undefined, 'model-b'])('does not attribute a model-less receipt to composer model %s', (draftModelId) => {
    mocks.files = [generatedFile]
    mocks.draftModelId = draftModelId
    mocks.historyItems = [
      {
        id: 'painting-1',
        providerId: 'provider-1',
        mode: 'generate',
        prompt: '',
        files: mocks.files
      }
    ]
    render(<PaintingPage />)
    loadDisplayedImage(4096, 2048)

    const artboard = within(screen.getByTestId('painting-artboard'))
    expect(artboard.getByText('4096×2048')).toBeVisible()
    expect(artboard.queryByText(/Default Composer Model|Composer Model B|model-1|model-b/)).not.toBeInTheDocument()
  })

  it('minimizes the prompt dock after images exist and restores it from the expand toggle', () => {
    // Regression: long prompts permanently stole artboard space after generate (#20739).
    mocks.files = [generatedFile]

    render(<PaintingPage />)

    expect(screen.getByTestId('painting-prompt-dock-collapsed')).toBeInTheDocument()
    expect(screen.queryByTestId('painting-composer')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'paintings.prompt_dock.expand' }))

    expect(screen.getByTestId('painting-composer')).toBeInTheDocument()
    const dock = screen.getByTestId('painting-prompt-dock')
    // The sizing boundary must include the dock's padding and its collapse control.
    expect(dock).toHaveAttribute('data-composer-dock-surface')
    const stage = dock.closest('[data-composer-stage]')
    expect(stage).toContainElement(screen.getByTestId('painting-artboard'))
    expect(dock).toContainElement(screen.getByRole('button', { name: 'paintings.prompt_dock.minimize' }))
    expect(screen.queryByTestId('painting-prompt-dock-collapsed')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'paintings.prompt_dock.minimize' }))

    expect(screen.getByTestId('painting-prompt-dock-collapsed')).toBeInTheDocument()
    expect(screen.queryByTestId('painting-composer')).not.toBeInTheDocument()
  })

  it('restores and focuses the prompt dock when returning to the paintings tab', () => {
    mocks.files = [generatedFile]
    const page = () => (
      <TabIdContext value="paintings-tab">
        <PaintingPage />
      </TabIdContext>
    )
    const view = render(page())
    expect(screen.getByRole('button', { name: 'paintings.prompt_dock.expand' })).toBeVisible()

    mocks.activeTab = true
    view.rerender(page())
    expect(screen.getByRole('textbox', { name: 'painting prompt' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'paintings.prompt_dock.minimize' }))
    expect(screen.getByRole('button', { name: 'paintings.prompt_dock.expand' })).toBeVisible()
  })

  it('keeps the prompt dock expanded on a blank draft without generated images', () => {
    render(<PaintingPage />)

    expect(screen.getByTestId('painting-composer')).toBeInTheDocument()
    expect(screen.queryByTestId('painting-prompt-dock-collapsed')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'paintings.prompt_dock.expand' })).not.toBeInTheDocument()
  })

  it('fills the prompt from a style choice without starting generation', () => {
    render(<PaintingPage />)

    const templateButton = screen.getByRole('button', {
      name: 'Motion Step'
    })
    fireEvent.click(templateButton)

    expect(screen.getByRole('textbox', { name: 'painting prompt' })).toHaveValue('Create a poster for ${CITY RHYTHM}')
    expect(templateButton).toHaveAttribute('aria-pressed', 'true')

    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'configured default model', draftModelId: 'gpt-image-2.6-flare', expectedModel: 'gpt-image-2.6-flare' },
    { label: 'fallback enabled model', draftModelId: undefined, expectedModel: 'model-1' }
  ])('persists selected quality and size across remount for $label', async ({ draftModelId, expectedModel }) => {
    const user = userEvent.setup()
    mocks.draftProviderId = 'provider-1'
    mocks.draftModelId = draftModelId
    mocks.modelOptions = [{ value: 'model-1', isEnabled: true }]

    const first = render(<PaintingPage />)
    await user.click(screen.getByRole('button', { name: 'set quality low' }))
    expect(vi.mocked(usePaintingGenerationSubmit).mock.lastCall?.[0].painting.params).toEqual({
      quality: 'low',
      size: '1536x1024'
    })

    first.unmount()

    const second = render(<PaintingPage />)
    expect(screen.getByTestId('painting-composer')).toHaveAttribute('data-model-id', expectedModel)
    expect(screen.getByTestId('painting-composer')).toHaveAttribute(
      'data-params',
      JSON.stringify({ quality: 'low', size: '1536x1024' })
    )
    expect(vi.mocked(usePaintingGenerationSubmit).mock.lastCall?.[0].painting.params).toEqual({
      quality: 'low',
      size: '1536x1024'
    })

    await user.click(screen.getByRole('button', { name: 'set quality auto' }))
    second.unmount()

    render(<PaintingPage />)
    expect(screen.getByTestId('painting-composer')).toHaveAttribute(
      'data-params',
      JSON.stringify({ quality: 'auto', size: '1536x1024' })
    )
  })

  it('passes fallback sourceModelId to usePaintingModelSwitch while keeping draft model undefined', () => {
    mocks.draftProviderId = 'openai'
    mocks.draftModelId = undefined
    mocks.modelOptions = [{ value: 'gpt-image-2.6-flare', isEnabled: true }]
    writePersistedPaintingParams('openai', 'gpt-image-2.6-flare', { numImages: 4, quality: 'low' })

    render(<PaintingPage />)

    const switchInput = vi.mocked(usePaintingModelSwitch).mock.lastCall?.[0]
    expect(switchInput?.sourceModelId).toBe('gpt-image-2.6-flare')
    expect(switchInput?.painting.model).toBeUndefined()
    expect(switchInput?.painting.params).toEqual({ numImages: 4, quality: 'low' })

    const initialDraftInput = vi.mocked(usePaintingInitialDraft).mock.lastCall?.[0]
    expect(initialDraftInput?.currentPainting.model).toBeUndefined()
    expect(initialDraftInput?.isParamsAutoHydrated).toBe(true)
  })
})
