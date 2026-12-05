import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode, Ref } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as I18nLabelModule from '@renderer/i18n/label'
import { MODEL_CAPABILITY, SERVER_TOOL, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { ModelSelectorDetailCard, ModelSelectorDetailCardContent } from '../ModelSelectorDetailCard'
import type { ModelSelectorModelItem } from '../types'

const { mockHoverCardContentProps, mockHoverCardProps, mockHoverCardOpenChange } = vi.hoisted(() => ({
  mockHoverCardContentProps: [] as Array<{
    className?: string
    side?: string
    align?: string
    collisionBoundary?: Element
    collisionPadding?: number
    avoidCollisions?: boolean
    portalContainer?: DocumentFragment | Element | null
  }>,
  mockHoverCardProps: [] as Array<{
    openDelay?: number
    closeDelay?: number
  }>,
  mockHoverCardOpenChange: { current: undefined as ((open: boolean) => void) | undefined }
}))

vi.mock('@renderer/i18n/label', async (importOriginal) => ({
  ...(await importOriginal<typeof I18nLabelModule>()),
  getProviderLabel: (id: string) => id
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => {
      const labels: Record<string, string> = {
        'assistants.settings.reasoning_effort.default': 'Default',
        'assistants.settings.reasoning_effort.label': 'Reasoning Effort',
        'assistants.settings.reasoning_effort.max': 'Max',
        'assistants.settings.reasoning_effort.ultra': 'Ultra',
        'assistants.settings.reasoning_effort.xhigh': 'Extra High',
        'models.detail.context_window': 'Context window',
        'models.detail.max_input_tokens': 'Max input tokens',
        'models.detail.max_output_tokens': 'Max output tokens',
        'models.detail.model_id': 'Model ID',
        'models.detail.provider': 'Provider'
      }
      return labels[key] ?? key
    }
  })
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: vi.fn()
}))

vi.mock('@renderer/components/tags/Model', () => ({
  getModelDisplayTags: () => [],
  ModelTag: () => null
}))

vi.mock('@cherrystudio/ui', () => ({
  HoverCard: ({
    children,
    openDelay,
    closeDelay,
    onOpenChange
  }: {
    children: ReactNode
    openDelay?: number
    closeDelay?: number
    onOpenChange?: (open: boolean) => void
  }) => {
    mockHoverCardProps.push({ openDelay, closeDelay })
    mockHoverCardOpenChange.current = onOpenChange
    return <>{children}</>
  },
  HoverCardContent: ({
    children,
    className,
    side,
    align,
    collisionBoundary,
    collisionPadding,
    avoidCollisions,
    portalContainer
  }: {
    children: ReactNode
    className?: string
    side?: string
    align?: string
    collisionBoundary?: Element
    collisionPadding?: number
    avoidCollisions?: boolean
    portalContainer?: DocumentFragment | Element | null
  }) => {
    mockHoverCardContentProps.push({
      className,
      side,
      align,
      collisionBoundary,
      collisionPadding,
      avoidCollisions,
      portalContainer
    })
    return <div className={className}>{children}</div>
  },
  HoverCardTrigger: ({ children, ref }: { children: ReactNode; ref?: Ref<HTMLSpanElement> }) => (
    <span ref={ref}>{children}</span>
  )
}))

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  apiKeys: [],
  authType: 'api-key',
  reportsActualCost: false,
  settings: {},
  isEnabled: true
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'openai::gpt-4o-mini',
    providerId: provider.id,
    apiModelId: 'gpt-4o-mini',
    name: 'GPT-4o mini',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    ...overrides
  }
}

function makeItem(model: Model): ModelSelectorModelItem {
  return {
    key: model.id,
    type: 'model',
    groupKind: 'provider',
    model,
    provider,
    modelId: model.id,
    modelIdentifier: model.apiModelId ?? model.id.split('::')[1],
    isPinned: false,
    showIdentifier: false
  }
}

describe('ModelSelectorDetailCard', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    mockHoverCardContentProps.length = 0
    mockHoverCardProps.length = 0
    mockHoverCardOpenChange.current = undefined
  })

  it('renders a caller-provided model description', () => {
    const model = makeModel()

    render(
      <ModelSelectorDetailCard
        item={makeItem(model)}
        provider={provider}
        description="Limited-time free, available only in the Work module">
        <button type="button">GPT-4o mini</button>
      </ModelSelectorDetailCard>
    )

    expect(screen.getByText('Limited-time free, available only in the Work module')).toBeInTheDocument()
  })

  it('renders numeric zero descriptions', () => {
    const model = makeModel()

    render(
      <ModelSelectorDetailCard item={makeItem(model)} provider={provider} description={0}>
        <button type="button">GPT-4o mini</button>
      </ModelSelectorDetailCard>
    )

    expect(screen.getByText('0')).toBeInTheDocument()
  })

  it('renders reasoning options derived from the descriptor', () => {
    const model = makeModel({
      id: 'openai::gpt-5-codex-max',
      apiModelId: 'gpt-5-codex-max',
      name: 'GPT-5 Codex Max',
      reasoning: {
        selectableEfforts: ['max']
      }
    })

    render(
      <ModelSelectorDetailCard item={makeItem(model)} provider={provider}>
        <button type="button">GPT-5 Codex Max</button>
      </ModelSelectorDetailCard>
    )

    // Derived from the descriptor via deriveThinkingOptions ('default' is
    // filtered out of the display; 'max' renders its i18n label).
    expect(screen.getByText('Reasoning Effort')).toBeInTheDocument()
    expect(screen.getByText('Max')).toBeInTheDocument()
  })

  it('renders the localized Ultra effort for GPT-6 Astra', () => {
    const model = makeModel({
      id: 'openai-codex::gpt-6-astra',
      providerId: 'openai-codex',
      apiModelId: 'gpt-6-astra',
      name: 'GPT-6 Astra',
      reasoning: { selectableEfforts: ['ultra'] }
    })

    render(
      <ModelSelectorDetailCard item={makeItem(model)} provider={provider}>
        <button type="button">GPT-6 Astra</button>
      </ModelSelectorDetailCard>
    )

    expect(screen.getByText('Ultra')).toBeInTheDocument()
  })
})

describe('web search capability state (#19633)', () => {
  function makeNativeProvider(id: string, presetProviderId?: string): Provider {
    return {
      ...provider,
      id,
      ...(presetProviderId ? { presetProviderId } : {}),
      serverTools: [{ id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent', vendors: ['zhipu'] }]
    }
  }

  function makeGlmModel(apiModelId: string, name: string): Model {
    return makeModel({
      id: `zhipu::${apiModelId}`,
      providerId: 'zhipu',
      apiModelId,
      name,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
  }

  it.each(['zhipu', 'zai'])('renders native built-in search for GLM-5.3 text on %s', (providerId) => {
    const host = makeNativeProvider(providerId, providerId === 'zai' ? 'zhipu' : undefined)
    const model = makeGlmModel('glm-5-3', 'GLM-5.3')

    render(
      <ModelSelectorDetailCard item={{ ...makeItem(model), provider: host }} provider={host}>
        <button type="button">GLM-5.3</button>
      </ModelSelectorDetailCard>
    )

    expect(screen.getByText('models.detail.web_search')).toBeInTheDocument()
    expect(screen.getByText('models.detail.web_search_native')).toBeInTheDocument()
    expect(screen.queryByText('models.detail.web_search_open_settings')).not.toBeInTheDocument()
  })

  it('keeps Flash native on zhipu but external on zai (vision-only, function tools only)', () => {
    const zhipu = makeNativeProvider('zhipu')
    const zai = makeNativeProvider('zai', 'zhipu')
    const flash = makeGlmModel('glm-5-3-flash', 'GLM-5.3-Flash')

    const { unmount } = render(
      <ModelSelectorDetailCard item={{ ...makeItem(flash), provider: zhipu }} provider={zhipu}>
        <button type="button">GLM-5.3-Flash</button>
      </ModelSelectorDetailCard>
    )
    expect(screen.getByText('models.detail.web_search_native')).toBeInTheDocument()
    unmount()

    render(
      <ModelSelectorDetailCard item={{ ...makeItem(flash), provider: zai }} provider={zai}>
        <button type="button">GLM-5.3-Flash</button>
      </ModelSelectorDetailCard>
    )
    // Z.AI lists Flash/FlashX under ChatCompletionVisionRequest whose tools
    // accept only function tools — the picker must not claim built-in search.
    expect(screen.getByText('models.detail.web_search_external')).toBeInTheDocument()
    expect(screen.getByText('models.detail.web_search_open_settings')).toBeInTheDocument()
  })

  it('renders the external-provider path with a settings link when no native tool is declared', async () => {
    const user = userEvent.setup()
    const onNavigateToWebSearchSettings = vi.fn()
    const model = makeModel({ capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] })

    render(
      <ModelSelectorDetailCardContent
        name={model.name}
        modelIdentifier="gpt-4o-mini"
        providerName="OpenAI"
        tags={[]}
        model={model}
        webSearchState="external"
        onNavigateToWebSearchSettings={onNavigateToWebSearchSettings}
      />
    )

    expect(screen.getByText('models.detail.web_search_external')).toBeInTheDocument()
    expect(screen.getByText('models.detail.web_search_external_hint')).toBeInTheDocument()
    await user.click(screen.getByText('models.detail.web_search_open_settings'))
    expect(onNavigateToWebSearchSettings).toHaveBeenCalledTimes(1)
  })

  it('renders an unsupported reason instead of silently omitting web search', () => {
    const model = makeModel()

    render(
      <ModelSelectorDetailCard item={makeItem(model)} provider={provider}>
        <button type="button">GPT-4o mini</button>
      </ModelSelectorDetailCard>
    )

    expect(screen.getByText('models.detail.web_search_unsupported')).toBeInTheDocument()
    expect(screen.queryByText('models.detail.web_search_open_settings')).not.toBeInTheDocument()
  })

  it('omits the web search section when capability state is unknown', () => {
    render(
      <ModelSelectorDetailCardContent
        name="offer"
        modelIdentifier="offer-1"
        providerName="CherryAI"
        tags={[]}
        description="row"
      />
    )

    expect(screen.queryByText('models.detail.web_search')).not.toBeInTheDocument()
  })
})

describe('resolveWebSearchCapabilityState (picker-local presentation)', () => {
  // Lives beside the picker (see webSearchCapability.ts) — shared layer only
  // provides isBuiltinWebSearchAvailable / isFunctionCallingModel primitives.
  it('reports external when the provider declares no native tool but the model can call tools', async () => {
    const { resolveWebSearchCapabilityState } = await import('../webSearchCapability')
    const glmFlash = makeModel({
      id: 'custom::glm-5-3-flash',
      apiModelId: 'glm-5-3-flash',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    })
    const custom = { ...provider, id: 'custom', serverTools: [] }
    expect(resolveWebSearchCapabilityState(glmFlash, custom)).toBe('external')
    expect(resolveWebSearchCapabilityState(glmFlash, undefined)).toBe('external')
  })

  it('reports unsupported when the model can neither use native search nor call tools', async () => {
    const { resolveWebSearchCapabilityState } = await import('../webSearchCapability')
    const withoutTools = makeModel({ id: 'custom::glm-5-3-flash', apiModelId: 'glm-5-3-flash' })
    const custom = { ...provider, id: 'custom', serverTools: [] }
    expect(resolveWebSearchCapabilityState(withoutTools, custom)).toBe('unsupported')
    expect(resolveWebSearchCapabilityState(makeModel(), custom)).toBe('unsupported')
  })
})
