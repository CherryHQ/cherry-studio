import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode, Ref } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as I18nLabelModule from '@renderer/i18n/label'
import { MODEL_CAPABILITY, SERVER_TOOL, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import {
  ModelSelectorDetailCard,
  ModelSelectorDetailCardContent,
  ModelSelectorDetailSidePanel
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
  ),
  FloatingSurface: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  ScrollArea: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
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

  it('renders interactive reasoning effort options in panel layout and selects an option on click', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const model = makeModel({
      id: 'openai::o3',
      apiModelId: 'o3',
      name: 'o3',
      reasoning: { selectableEfforts: ['low', 'high'] }
    })

    render(
      <ModelSelectorDetailCardContent
        name={model.name}
        modelIdentifier="o3"
        providerName="OpenAI"
        tags={[]}
        model={model}
        layout="panel"
        reasoningSelection={{
          options: ['default', 'low', 'high'],
          currentValue: 'low',
          isModelSelected: true,
          onSelect
        }}
      />
    )

    const reasoningGroup = screen.getByTestId('model-selector-detail-reasoning')
    expect(within(reasoningGroup).getByRole('radio', { name: 'Low' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Low, High')).not.toBeInTheDocument()

    await user.click(within(reasoningGroup).getByRole('radio', { name: 'High' }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('high')
  })

  it('aligns the detail side panel vertically with the hovered row and clamps at the bottom edge', () => {
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1440 })
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 900 })

    const anchorEl = document.createElement('div')
    anchorEl.getBoundingClientRect = () => ({
      left: 400,
      right: 856,
      top: 100,
      bottom: 580,
      width: 456,
      height: 480,
      x: 400,
      y: 100,
      toJSON: () => {}
    })

    const midRowEl = document.createElement('div')
    midRowEl.getBoundingClientRect = () => ({
      left: 450,
      right: 850,
      top: 220,
      bottom: 256,
      width: 400,
      height: 36,
      x: 450,
      y: 220,
      toJSON: () => {}
    })

    const bottomRowEl = document.createElement('div')
    bottomRowEl.getBoundingClientRect = () => ({
      left: 450,
      right: 850,
      top: 460,
      bottom: 496,
      width: 400,
      height: 36,
      x: 450,
      y: 460,
      toJSON: () => {}
    })

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'model-selector-detail-panel') {
        return {
          left: 864,
          right: 1168,
          top: 220,
          bottom: 420,
          width: 304,
          height: 200,
          x: 864,
          y: 220,
          toJSON: () => {}
        }
      }
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => {} }
    })

    const { rerender } = render(
      <ModelSelectorDetailSidePanel anchorElement={anchorEl} targetElement={midRowEl} open>
        <div>panel content</div>
      </ModelSelectorDetailSidePanel>
    )

    expect(screen.getByTestId('model-selector-detail-panel').style.transform).toBe('translateY(120px)')

    rerender(
      <ModelSelectorDetailSidePanel anchorElement={anchorEl} targetElement={bottomRowEl} open>
        <div>panel content</div>
      </ModelSelectorDetailSidePanel>
    )

    expect(screen.getByTestId('model-selector-detail-panel').style.transform).toBe('translateY(280px)')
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
        layout="panel"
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
        layout="panel"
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

  it('falls back to viewport-clamped inset placement on narrow 1024px windows so dialog details and effort controls remain reachable', () => {
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1024 })
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 768 })

    // A centered 608px dialog leaves 188px per side (< SIDE_PANEL_MIN_WIDTH 240px).
    const anchorEl = document.createElement('div')
    anchorEl.getBoundingClientRect = () => ({
      left: 208,
      right: 816,
      top: 120,
      bottom: 600,
      width: 608,
      height: 480,
      x: 208,
      y: 120,
      toJSON: () => {}
    })

    const model = makeModel({
      id: 'openai::o3',
      apiModelId: 'o3',
      name: 'o3',
      reasoning: { selectableEfforts: ['low', 'high'] }
    })

    render(
      <ModelSelectorDetailSidePanel anchorElement={anchorEl} open>
        <ModelSelectorDetailCardContent
          name={model.name}
          modelIdentifier="o3"
          providerName="OpenAI"
          tags={[]}
          model={model}
          layout="panel"
          reasoningSelection={{
            options: ['default', 'low', 'high'],
            currentValue: 'low',
            isModelSelected: true,
            onSelect: vi.fn()
          }}
        />
      </ModelSelectorDetailSidePanel>
    )

    const panel = screen.getByTestId('model-selector-detail-panel')
    const wrapper = panel.parentElement!
    expect(wrapper).toHaveAttribute('data-placement-mode', 'inset')
    expect(screen.getByTestId('model-selector-detail-reasoning')).toBeInTheDocument()

    const width = Number.parseInt(wrapper.style.width, 10)
    const leftOffset = Number.parseInt(wrapper.style.left, 10)
    const viewportLeft = 208 + leftOffset
    expect(viewportLeft).toBeGreaterThanOrEqual(12)
    expect(viewportLeft + width).toBeLessThanOrEqual(1012)
  })

  it.each([
    { side: 'below', rowTop: 169, maxHeight: 383 },
    { side: 'above', rowTop: 460, maxHeight: 448 }
  ])(
    'places inset details $side the hovered row to keep its favorite star clear at 960×600',
    ({ side, rowTop, maxHeight }) => {
      Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 960 })
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 600 })

      const anchor = new DOMRect(176, 60, 608, 524)
      const row = new DOMRect(224, rowTop, 560, 36)
      const anchorEl = document.createElement('div')
      const rowEl = document.createElement('div')
      anchorEl.getBoundingClientRect = () => anchor
      rowEl.getBoundingClientRect = () => row
      const model = makeModel({ reasoning: { selectableEfforts: ['low', 'high'] } })

      render(
        <ModelSelectorDetailSidePanel anchorElement={anchorEl} targetElement={rowEl} open>
          <ModelSelectorDetailCardContent
            name={model.name}
            modelIdentifier={makeItem(model).modelIdentifier}
            providerName="OpenAI"
            tags={[]}
            model={model}
            layout="panel"
            reasoningSelection={{
              options: ['default', 'low', 'high'],
              currentValue: 'low',
              isModelSelected: true,
              onSelect: vi.fn()
            }}
          />
        </ModelSelectorDetailSidePanel>
      )

      const panel = screen.getByTestId('model-selector-detail-panel')
      expect(panel).toHaveAttribute('data-placement-mode', 'inset')
      // The interactive card must stop at the row edge so it cannot intercept star clicks.
      if (side === 'below') {
        expect(panel.style.top).toBe(`${row.bottom - anchor.top}px`)
      } else {
        expect(panel.style.bottom).toBe(`${anchor.bottom - row.top}px`)
      }
      expect(panel.style.transform).toBe('')
      expect(panel.style.maxHeight).toBe(`${maxHeight}px`)

      const wrapper = panel.parentElement!
      const left = anchor.left + Number.parseFloat(wrapper.style.left)
      expect(left).toBeGreaterThanOrEqual(12)
      expect(left + Number.parseFloat(wrapper.style.width)).toBeLessThanOrEqual(948)
      expect(screen.getByTestId('model-selector-detail-reasoning')).toBeInTheDocument()
    }
  )

  it.each([
    { control: 'previous favorite', rowTop: 360, x: 764, y: 342 },
    { control: 'multi-select', rowTop: 287, x: 710, y: 82 }
  ])('keeps the $control clickable beside inset details at 960×600', ({ rowTop, x, y }) => {
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 960 })
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 600 })
    const anchor = document.createElement('div')
    const body = anchor.appendChild(document.createElement('div'))
    body.dataset.selectorShellBody = 'true'
    const row = body.appendChild(document.createElement('div'))
    anchor.getBoundingClientRect = () => new DOMRect(176, 60, 608, 524)
    body.getBoundingClientRect = () => new DOMRect(176, 100, 608, 484)
    row.getBoundingClientRect = () => new DOMRect(224, rowTop, 560, 36)

    render(
      <ModelSelectorDetailSidePanel anchorElement={anchor} targetElement={row} open>
        <div>Model details</div>
      </ModelSelectorDetailSidePanel>
    )

    const panel = screen.getByTestId('model-selector-detail-panel')
    const wrapper = panel.parentElement!
    const left = 176 + Number.parseFloat(wrapper.style.left)
    const right = left + Number.parseFloat(wrapper.style.width)
    const height = Number.parseFloat(panel.style.maxHeight)
    const top = panel.style.top
      ? 60 + Number.parseFloat(panel.style.top)
      : 584 - Number.parseFloat(panel.style.bottom) - height
    expect(x < left || x >= right || y < top || y >= top + height).toBe(true)
    expect(top).toBeGreaterThanOrEqual(100)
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
