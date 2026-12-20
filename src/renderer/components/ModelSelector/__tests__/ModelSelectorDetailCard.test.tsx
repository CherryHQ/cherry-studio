import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode, Ref } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as I18nLabelModule from '@renderer/i18n/label'
import { MODEL_CAPABILITY, SERVER_TOOL, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import {
  ModelSelectorDetailCard,
  ModelSelectorDetailCardContent,
  ModelSelectorHoverCard
} from '../ModelSelectorDetailCard'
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
        'assistants.settings.reasoning_effort.high': 'High',
        'assistants.settings.reasoning_effort.label': 'Reasoning Effort',
        'assistants.settings.reasoning_effort.low': 'Low',
        'assistants.settings.reasoning_effort.max': 'Max',
        'assistants.settings.reasoning_effort.medium': 'Medium',
        'assistants.settings.reasoning_effort.minimal': 'Minimal',
        'assistants.settings.reasoning_effort.off': 'Off',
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
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })

  it('wraps all seven reasoning efforts so Extra High and Max remain readable', () => {
    const model = makeModel({
      reasoning: { selectableEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }
    })

    render(
      <ModelSelectorDetailCardContent
        name="Inkling 2 Small"
        modelIdentifier="inkling-2-small"
        providerName="AiHubMix"
        tags={[]}
        model={model}
      />
    )

    const efforts = screen.getByText('Off, Minimal, Low, Medium, High, Extra High, Max', { selector: 'dd' })
    expect(efforts).toHaveClass('whitespace-normal', 'break-words')
    expect(efforts).not.toHaveClass('truncate')
    expect(screen.getByText('AiHubMix', { selector: 'dd' })).toHaveClass('truncate')
    expect(screen.getByText('inkling-2-small')).toHaveAttribute('title', 'inkling-2-small')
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

  it('displays read-only service tier and fast mode capability metadata on the detail card', () => {
    const model = makeModel({
      supportsFastMode: true,
      requestControls: {
        serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] }
      }
    })

    render(
      <ModelSelectorDetailCardContent
        name={model.name}
        modelIdentifier="gpt-4o"
        providerName="OpenAI"
        tags={[]}
        model={model}
      />
    )

    expect(screen.getByText('agent.speed.service_tier.label')).toBeInTheDocument()
    expect(
      screen.getByText(
        'agent.speed.service_tier.standard, agent.speed.service_tier.fast, agent.speed.service_tier.flex'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('agent.speed.label')).toBeInTheDocument()
    expect(screen.getByText('agent.speed.fast')).toBeInTheDocument()
  })

  it('allows all four service tiers to wrap while keeping ordinary detail values single-line', () => {
    const model = makeModel({
      requestControls: {
        serviceTier: { default: 'standard', options: ['standard', 'auto', 'fast', 'flex'] }
      }
    })

    render(
      <ModelSelectorDetailCardContent
        name={model.name}
        modelIdentifier="openai/gpt-oss-120b"
        providerName="Groq"
        tags={[]}
        model={model}
      />
    )

    const tiers = screen.getByText(
      'agent.speed.service_tier.standard, agent.speed.service_tier.auto, agent.speed.service_tier.fast, agent.speed.service_tier.flex',
      { selector: 'dd' }
    )
    // Issue #27717: Single-line truncation hid the last Russian tier names in the detail panel.
    expect(tiers).toHaveClass('whitespace-normal', 'break-words')
    expect(tiers).not.toHaveClass('truncate')
    expect(screen.getByText('Groq', { selector: 'dd' })).toHaveClass('truncate')
    expect(screen.getByText('openai/gpt-oss-120b')).toHaveAttribute('title', 'openai/gpt-oss-120b')
  })
})

describe('detail card placement at the 200% zoom minimum window (#29046)', () => {
  const originalInnerWidth = window.innerWidth
  const originalInnerHeight = window.innerHeight

  function openCard(rect: Partial<DOMRect>, viewport: { width: number; height: number }) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewport.width })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: viewport.height })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect
    })

    render(
      <ModelSelectorHoverCard content={<div>detail</div>}>
        <button type="button">QA Reasoning All Eight</button>
      </ModelSelectorHoverCard>
    )
    act(() => mockHoverCardOpenChange.current?.(true))

    return mockHoverCardContentProps.at(-1)
  }

  beforeEach(() => {
    mockHoverCardContentProps.length = 0
    mockHoverCardOpenChange.current = undefined
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
  })

  // Row inside the 400px selector popup; the trigger rect is what the placement math reads.
  const rowRect = { left: 44, right: 436, top: 120, bottom: 144 }

  it('stacks the card instead of squeezing it into the leftover horizontal sliver', () => {
    // 200% zoom on the 960x600 minimum window leaves a 480x300 CSS viewport, so neither side
    // fits the card and the wrapping values used to collapse into one character per line.
    const props = openCard(rowRect, { width: 480, height: 300 })

    expect(props?.side).toBe('bottom')
  })

  it('stacks above the row when the space below is smaller', () => {
    const props = openCard({ ...rowRect, top: 200, bottom: 224 }, { width: 480, height: 300 })

    expect(props?.side).toBe('top')
  })

  it('keeps the card on the right when the right side fits', () => {
    expect(openCard(rowRect, { width: 1280, height: 800 })?.side).toBe('right')
  })

  it('keeps the card on the left when only the left side fits', () => {
    expect(openCard({ ...rowRect, left: 900, right: 1240 }, { width: 1280, height: 800 })?.side).toBe('left')
  })

  it('keeps a viewport-bounded minimum width so the available-width cap cannot collapse the card', () => {
    const props = openCard(rowRect, { width: 480, height: 300 })

    expect(props?.className).toMatch(/min-w-\[min\(21rem,calc\(100vw-1\.5rem\)\)\]/)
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

  it.each(['zhipu', 'zai'])('renders native built-in search for GLM-5.3 Flash/FlashX on %s', (providerId) => {
    const host = makeNativeProvider(providerId, providerId === 'zai' ? 'zhipu' : undefined)
    for (const [apiModelId, name] of [
      ['glm-5-3-flash', 'GLM-5.3-Flash'],
      ['glm-5-3-flashx', 'GLM-5.3-FlashX'],
      ['glm-5-4', 'GLM-5.4']
    ] as const) {
      const model = makeGlmModel(apiModelId, name)
      const { unmount } = render(
        <ModelSelectorDetailCard item={{ ...makeItem(model), provider: host }} provider={host}>
          <button type="button">{name}</button>
        </ModelSelectorDetailCard>
      )
      // Z.AI's unified Chat Completions schema admits `web_search` alongside
      // function tools for the Flash family and GLM-5.4 — the picker shows native.
      expect(screen.getByText('models.detail.web_search_native')).toBeInTheDocument()
      expect(screen.queryByText('models.detail.web_search_open_settings')).not.toBeInTheDocument()
      unmount()
      cleanup()
    }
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
