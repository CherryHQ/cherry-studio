vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { CherryCloudPlanModel } from '@shared/ipc/schemas/cherryCloud'

const harness = vi.hoisted(() => ({
  defaultModel: undefined as Model | undefined,
  quickModel: undefined as Model | undefined,
  translateModel: undefined as Model | undefined,
  setDefaultModel: vi.fn(),
  setQuickModel: vi.fn(),
  setTranslateModel: vi.fn(),
  setPaintingModel: vi.fn(),
  onDefaultModelSelected: vi.fn(),
  selectorCallbacks: [] as Array<(model: Model | undefined) => void>,
  selectorFilters: [] as Array<
    ((model: Model, provider?: { id: string; presetProviderId?: string | null } | null) => boolean) | undefined
  >,
  offerFilters: [] as Array<((offer: CherryCloudPlanModel) => boolean) | undefined>,
  providers: [] as Array<{ id: string; presetProviderId?: string | null }>,
  preferenceValues: {} as Record<string, unknown>,
  preferenceSetters: {} as Record<string, ReturnType<typeof vi.fn>>,
  modelsById: {} as Record<string, Model | undefined>,
  topicPanelModuleEvaluated: vi.fn(),
  translatePanelModuleEvaluated: vi.fn()
}))

const setTimeoutTimerMock = vi.hoisted(() => vi.fn())
const matchMediaMock = vi.hoisted(() => vi.fn())

Element.prototype.scrollIntoView = vi.fn()

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()

  return {
    ...actual,
    Avatar: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    AvatarFallback: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    Button: ({
      children,
      onClick,
      'aria-label': ariaLabel,
      'aria-describedby': ariaDescribedBy
    }: {
      children: ReactNode
      onClick?: ComponentProps<'button'>['onClick']
      'aria-label'?: string
      'aria-describedby'?: string
    }) => (
      <button type="button" aria-label={ariaLabel} aria-describedby={ariaDescribedBy} onClick={onClick}>
        {children}
      </button>
    ),
    Divider: () => <hr />,
    Input: (props: ComponentProps<'input'>) => <input {...props} />,
    PageSidePanel: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: ComponentProps<'button'> & { checked?: boolean; onCheckedChange?: (checked: boolean) => void }) => (
      <button type="button" aria-pressed={checked} onClick={() => onCheckedChange?.(!checked)} {...props} />
    ),
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
  }
})

vi.mock('@cherrystudio/ui/icons', () => ({
  useIcon: () => undefined
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const setter = (harness.preferenceSetters[key] ??= vi.fn())
    return [harness.preferenceValues[key], setter]
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: vi.fn() })
  }
}))

vi.mock('@renderer/components/ModelSelector', () => ({
  getProviderDisplayName: () => undefined,
  ModelSelector: ({
    onSelect,
    trigger,
    filter,
    offerFilter
  }: {
    onSelect: (model: Model | undefined) => void
    trigger: ReactNode
    filter?: (model: Model, provider?: { id: string; presetProviderId?: string | null } | null) => boolean
    offerFilter?: (offer: CherryCloudPlanModel) => boolean
  }) => {
    harness.selectorCallbacks.push(onSelect)
    harness.selectorFilters.push(filter)
    harness.offerFilters.push(offerFilter)
    return trigger
  }
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({
    defaultModel: harness.defaultModel,
    quickModel: harness.quickModel,
    translateModel: harness.translateModel,
    paintingModel: undefined,
    setDefaultModel: harness.setDefaultModel,
    setQuickModel: harness.setQuickModel,
    setTranslateModel: harness.setTranslateModel,
    setPaintingModel: harness.setPaintingModel
  }),
  useModelById: (modelId?: string | null) => ({
    model: modelId ? harness.modelsById[modelId] : undefined
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: harness.providers })
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: setTimeoutTimerMock })
}))

vi.mock('@renderer/components/translate/TranslateSettings', () => {
  harness.translatePanelModuleEvaluated()
  return { TranslateSettingsPanelContent: () => <div data-testid="translate-settings-panel" /> }
})

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('@renderer/utils/model', () => ({
  getModelLogoRef: () => undefined
}))

vi.mock('@tanstack/react-router', () => ({
  useSearch: () => {
    throw new Error('useSearch must not be called from ModelSettings')
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../TopicNamingSettings', () => {
  harness.topicPanelModuleEvaluated()
  return { TopicNamingSettings: () => <div data-testid="topic-naming-settings-panel" /> }
})

import ModelSettings from '../ModelSettings'

const createModel = (providerId: string, apiModelId: string): Model => ({
  id: `${providerId}::${apiModelId}`,
  providerId,
  apiModelId,
  name: apiModelId,
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
})

describe('ModelSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: matchMediaMock.mockReturnValue({ matches: false })
    })
    harness.defaultModel = undefined
    harness.quickModel = undefined
    harness.translateModel = undefined
    harness.selectorCallbacks = []
    harness.selectorFilters = []
    harness.offerFilters = []
    harness.providers = [{ id: 'openai', presetProviderId: 'openai' }]
    harness.preferenceValues = {}
    harness.preferenceSetters = {}
    harness.modelsById = {}
    harness.setDefaultModel.mockResolvedValue(undefined)
    harness.setQuickModel.mockResolvedValue(undefined)
    harness.setTranslateModel.mockResolvedValue(undefined)
    harness.onDefaultModelSelected.mockResolvedValue(undefined)
  })

  it('shows quick-model explanations through one help entry', async () => {
    const user = userEvent.setup()
    const { container } = render(<ModelSettings />)
    const row = container.querySelector<HTMLElement>('#setting-model-quick-model')!
    const help = within(row).getAllByRole('img')

    expect(help).toHaveLength(1)
    await user.hover(help[0])
    const tooltip = await screen.findByRole('tooltip', {}, { timeout: 2500 })
    expect(tooltip).toHaveTextContent('settings.models.quick_model.description')
    expect(tooltip).toHaveTextContent('settings.models.quick_model.tooltip')
  })

  it('loads each optional settings panel only when that panel is activated', async () => {
    const onboarding = render(<ModelSettings compact showPaintingModel={false} showSettingsButton={false} />)

    expect(harness.topicPanelModuleEvaluated).not.toHaveBeenCalled()
    expect(harness.translatePanelModuleEvaluated).not.toHaveBeenCalled()
    onboarding.unmount()

    render(<ModelSettings showPaintingModel={false} />)

    fireEvent.click(screen.getByLabelText('settings.models.quick_model.setting_title'))
    await waitFor(() => expect(harness.topicPanelModuleEvaluated).toHaveBeenCalledTimes(1))
    expect(harness.translatePanelModuleEvaluated).not.toHaveBeenCalled()
    expect(await screen.findByTestId('topic-naming-settings-panel')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('settings.translate.title'))
    await waitFor(() => expect(harness.translatePanelModuleEvaluated).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('translate-settings-panel')).toBeInTheDocument()
  })

  it('forces related models to follow the first visible default selection', async () => {
    const hiddenModel = createModel('cherryai', 'built-in')
    const selectedModel = createModel('openai', 'gpt-4o')
    harness.defaultModel = hiddenModel
    harness.quickModel = hiddenModel
    harness.translateModel = hiddenModel

    render(
      <ModelSettings
        autoFillEmptyModels
        modelFilter={(model) => model.providerId !== 'cherryai'}
        onDefaultModelSelected={harness.onDefaultModelSelected}
        showPaintingModel={false}
        showSettingsButton={false}
      />
    )

    act(() => harness.selectorCallbacks[0](selectedModel))

    await waitFor(() => expect(harness.setDefaultModel).toHaveBeenCalledWith(selectedModel, { forceCascade: true }))
    expect(harness.onDefaultModelSelected).toHaveBeenCalledWith(selectedModel)
  })

  it('does not fill the other models when any visible model is already selected', async () => {
    const selectedModel = createModel('openai', 'gpt-4o')
    harness.quickModel = createModel('openai', 'gpt-4o-mini')

    render(
      <ModelSettings
        autoFillEmptyModels
        modelFilter={(model) => model.providerId !== 'cherryai'}
        showPaintingModel={false}
        showSettingsButton={false}
      />
    )

    act(() => harness.selectorCallbacks[0](selectedModel))

    await waitFor(() => expect(harness.setDefaultModel).toHaveBeenCalledWith(selectedModel))
    expect(harness.setQuickModel).not.toHaveBeenCalled()
    expect(harness.setTranslateModel).not.toHaveBeenCalled()
  })

  it('combines the onboarding provider filter with non-chat model filtering', () => {
    render(
      <ModelSettings
        modelFilter={(model) => model.providerId !== 'cherryai'}
        showPaintingModel={false}
        showSettingsButton={false}
      />
    )

    const filter = harness.selectorFilters[0]!
    expect(filter(createModel('openai', 'gpt-4o'))).toBe(true)
    expect(filter(createModel('cherryai', 'qwen'))).toBe(false)
    expect(
      filter({ ...createModel('openai', 'text-embedding-3-small'), capabilities: [MODEL_CAPABILITY.EMBEDDING] })
    ).toBe(false)
    expect(
      filter({
        ...createModel('new-api', 'opaque-embedding-model'),
        endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
      })
    ).toBe(false)
    expect(
      filter({
        ...createModel('openai', 'whisper-1'),
        capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION],
        inputModalities: ['audio'],
        outputModalities: ['text']
      })
    ).toBe(false)
  })

  it.each([
    ['default', 'settings.models.default_assistant_model'],
    ['translate', 'settings.models.translate_model']
  ] as const)('points to the %s model selector requested by the route', (focus, expectedTitle) => {
    render(<ModelSettings focus={focus} showPaintingModel={false} showSettingsButton={false} />)

    const scrollTarget = vi.mocked(Element.prototype.scrollIntoView).mock.instances[0]
    expect(scrollTarget).toHaveTextContent(expectedTitle)

    const focusGuide = screen.getByTestId('model-settings-focus-guide')
    expect(focusGuide).toBeInTheDocument()

    expect(screen.getAllByTestId('model-settings-focus-guide')).toHaveLength(1)

    const timerCallback = setTimeoutTimerMock.mock.calls[0][1]
    act(() => {
      void timerCallback()
    })
    expect(screen.queryByTestId('model-settings-focus-guide')).not.toBeInTheDocument()
  })

  it('avoids smooth scrolling when reduced motion is requested', () => {
    matchMediaMock.mockReturnValue({ matches: true })

    render(<ModelSettings focus="default" showPaintingModel={false} showSettingsButton={false} />)

    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'auto',
      block: 'center',
      inline: 'nearest'
    })
  })

  it('renders off-router (onboarding compact) without calling useSearch', () => {
    expect(() => render(<ModelSettings compact showPaintingModel={false} showSettingsButton={false} />)).not.toThrow()
  })

  it('keeps video vision off onboarding and on the default models page', () => {
    const onboarding = render(<ModelSettings compact showPaintingModel={false} showSettingsButton={false} />)

    expect(
      screen.queryByRole('button', { name: 'settings.tool.file_processing.video_vision.title' })
    ).not.toBeInTheDocument()
    onboarding.unmount()

    render(<ModelSettings />)

    expect(screen.getByRole('button', { name: 'settings.tool.file_processing.video_vision.title' })).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: 'settings.tool.file_processing.video_vision.description' })
    ).toBeInTheDocument()
  })

  it('writes a vision model selection to the media preference key', async () => {
    const provider = { id: 'openai', presetProviderId: 'openai' }
    const visionModel: Model = {
      ...createModel('openai', 'gpt-4o'),
      name: 'GPT-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    }
    const textModel = createModel('openai', 'gpt-4o-mini')
    const preferenceKey = 'feature.file_processing.default_video_vision_model'

    render(<ModelSettings />)

    const videoFilterIndex = harness.selectorFilters.findIndex(
      (filter) => filter?.(visionModel, provider) === true && filter?.(textModel, provider) === false
    )
    expect(videoFilterIndex).toBeGreaterThanOrEqual(0)
    const videoFilter = harness.selectorFilters[videoFilterIndex]!
    expect(videoFilter(visionModel, { id: 'qiniu', presetProviderId: 'qiniu' })).toBe(false)
    expect(videoFilter(visionModel, null)).toBe(false)
    expect(
      videoFilter(
        {
          ...createModel('openai', 'vision-image-gen'),
          capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.IMAGE_GENERATION]
        },
        provider
      )
    ).toBe(false)

    act(() => harness.selectorCallbacks[videoFilterIndex](visionModel))
    await waitFor(() => expect(harness.preferenceSetters[preferenceKey]).toHaveBeenCalledWith(visionModel.id))
    expect(harness.setDefaultModel).not.toHaveBeenCalled()
    expect(harness.setQuickModel).not.toHaveBeenCalled()
    expect(harness.setTranslateModel).not.toHaveBeenCalled()
    expect(harness.setPaintingModel).not.toHaveBeenCalled()

    act(() => harness.selectorCallbacks[videoFilterIndex](undefined))
    await waitFor(() => expect(harness.preferenceSetters[preferenceKey]).toHaveBeenLastCalledWith(null))
  })

  it('keeps text-only models and offers out of the vision model, including ones resolved by sign-in', async () => {
    const visionModel: Model = {
      ...createModel('openai', 'gpt-4o'),
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    }
    const textModel = createModel('openai', 'gpt-4o-mini')
    const preferenceKey = 'feature.file_processing.default_video_vision_model'
    const offer = (capabilities: string[]): CherryCloudPlanModel => ({
      id: 'offer',
      display_name: 'Offer',
      capabilities,
      available_features: ['chat']
    })

    render(<ModelSettings />)

    const visionIndex = harness.selectorFilters.findIndex(
      (filter) =>
        filter?.(visionModel, harness.providers[0]) === true && filter?.(textModel, harness.providers[0]) === false
    )
    const offerFilter = harness.offerFilters[visionIndex]!
    expect(offerFilter(offer([MODEL_CAPABILITY.IMAGE_RECOGNITION]))).toBe(true)
    expect(offerFilter(offer([]))).toBe(false)
    expect(offerFilter(offer([MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.IMAGE_GENERATION]))).toBe(false)

    act(() => harness.selectorCallbacks[visionIndex](textModel))
    act(() => harness.selectorCallbacks[visionIndex](visionModel))
    await waitFor(() => expect(harness.preferenceSetters[preferenceKey]).toHaveBeenCalledWith(visionModel.id))
    expect(harness.preferenceSetters[preferenceKey]).toHaveBeenCalledTimes(1)
  })

  it('renders the model already stored on the media preference', () => {
    const visionModel: Model = {
      ...createModel('openai', 'gpt-4o'),
      name: 'GPT-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    }
    const preferenceKey = 'feature.file_processing.default_video_vision_model'
    harness.preferenceValues[preferenceKey] = visionModel.id
    harness.modelsById[visionModel.id] = visionModel

    render(<ModelSettings />)

    expect(
      screen.getByRole('button', { name: 'settings.tool.file_processing.video_vision.title' })
    ).toHaveAccessibleDescription('GPT-4o')
    expect(harness.preferenceSetters[preferenceKey]).not.toHaveBeenCalled()
  })

  it('shows a stored vision model that lost image input as unset', () => {
    const preferenceKey = 'feature.file_processing.default_video_vision_model'
    const editedModel: Model = { ...createModel('openai', 'gpt-4o'), name: 'GPT-4o' }
    harness.preferenceValues[preferenceKey] = editedModel.id
    harness.modelsById[editedModel.id] = editedModel

    render(<ModelSettings />)

    const picker = screen.getByRole('button', { name: 'settings.tool.file_processing.video_vision.title' })
    expect(picker).toHaveTextContent('settings.models.empty')
    expect(picker).not.toHaveTextContent('GPT-4o')
  })
})
