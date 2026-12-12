import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ButtonHTMLAttributes, type MouseEvent, type ReactNode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { ThinkingOption } from '@renderer/types/reasoning'
import { type Model, MODEL_CAPABILITY, type ServiceTierSelection } from '@shared/data/types/model'

import {
  getModelSpeedSummary,
  ModelSpeedControl,
  ModelSpeedControlPanel,
  ReasoningEffortControl,
  ReasoningEffortPanel,
  resolveSupportedReasoningEffort,
  resolveSupportedServiceTier
} from '../ModelSpeedControl'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => {
    const buttonProps = { ...props }
    delete buttonProps.variant
    delete buttonProps.size
    return <button type="button" {...buttonProps} />
  },
  ControlRow: ({ as = 'label', control, slotClassName, children, ...props }: any) => {
    const Comp = as === 'div' ? 'div' : 'label'
    return (
      <Comp data-slot="control-row" {...props}>
        <span data-slot="control-slot" className={slotClassName}>
          {control}
        </span>
        {children}
      </Comp>
    )
  },
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  RadioGroup: ({
    children,
    value,
    onValueChange,
    ...props
  }: {
    children: ReactNode
    value?: string
    onValueChange: (value: string) => void
    'aria-label'?: string
  }) => (
    <div
      role="radiogroup"
      aria-label={props['aria-label']}
      data-testid="reasoning-menu"
      data-value={value}
      onClick={(event: MouseEvent<HTMLDivElement>) => {
        const item = (event.target as HTMLElement).closest<HTMLElement>('[data-reasoning-value]')
        const nextValue = item?.dataset.reasoningValue
        if (nextValue) onValueChange(nextValue)
      }}>
      {children}
    </div>
  ),
  RadioGroupItem: ({
    value,
    disabled,
    ...props
  }: {
    value: string
    size?: string
    disabled?: boolean
    'aria-label'?: string
  }) => (
    <button
      type="button"
      role="radio"
      aria-label={props['aria-label']}
      aria-disabled={disabled === true || undefined}
      data-reasoning-value={disabled === true ? undefined : value}
    />
  ),
  Slider: ({
    max,
    value,
    className,
    getThumbAriaLabel,
    getThumbAriaValueText,
    onValueChange
  }: {
    max: number
    value: number[]
    className?: string
    getThumbAriaLabel?: (index: number) => string
    getThumbAriaValueText?: (value: number, index: number) => string
    onValueChange: (value: number[]) => void
  }) => (
    <div
      role="slider"
      aria-label={getThumbAriaLabel?.(0)}
      aria-valuetext={getThumbAriaValueText?.(value[0], 0)}
      data-testid="reasoning-slider"
      className={className}
      data-max={max}
      data-value={value[0]}>
      <button type="button" data-testid="select-slider-min" onClick={() => onValueChange([0])}>
        select minimum
      </button>
      <button type="button" data-testid="select-slider-max" onClick={() => onValueChange([max])}>
        select maximum
      </button>
    </div>
  ),
  ScrollArea: ({ children }: { children: ReactNode }) => <div data-slot="scroll-area">{children}</div>,
  Tooltip: ({ children, content }: { children: ReactNode; content?: ReactNode }) => (
    <div>
      {children}
      {content ? <div data-testid="tooltip-content">{content}</div> : null}
    </div>
  )
}))

const codexModel = {
  id: 'openai-codex::gpt-5.6-sol',
  providerId: 'openai-codex',
  apiModelId: 'gpt-5.6-sol',
  supportsFastMode: true,
  name: 'GPT-5.6 Sol',
  capabilities: [MODEL_CAPABILITY.REASONING],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  reasoning: {
    controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'max' }],
    defaultEffort: 'max',
    selectableEfforts: ['max', 'none', 'high', 'medium', 'low', 'xhigh']
  }
} satisfies Model

function ControlledSpeedControl({ model, initialEffort }: { model: Model; initialEffort: ThinkingOption }) {
  const [reasoningEffort, setReasoningEffort] = useState<ThinkingOption>(initialEffort)
  const [fastMode, setFastMode] = useState(false)

  return (
    <ModelSpeedControl
      model={model}
      reasoningEffort={reasoningEffort}
      fastMode={fastMode}
      onReasoningEffortChange={setReasoningEffort}
      onFastModeChange={setFastMode}
    />
  )
}

function ControlledServiceTier({ model, initialTier }: { model: Model; initialTier: ServiceTierSelection }) {
  const [serviceTier, setServiceTier] = useState<ServiceTierSelection>(initialTier)
  return (
    <ModelSpeedControl
      model={model}
      reasoningEffort="default"
      serviceTier={serviceTier}
      fastMode={false}
      onReasoningEffortChange={vi.fn()}
      onServiceTierChange={setServiceTier}
      onFastModeChange={vi.fn()}
    />
  )
}

describe('ModelSpeedControl UI', () => {
  it('preserves a stored Default for a multi-tier slider model', () => {
    expect(resolveSupportedReasoningEffort(codexModel, 'default')).toBe('default')
  })

  it('preserves Default for a menu-only reasoning model', () => {
    expect(
      resolveSupportedReasoningEffort(
        {
          ...codexModel,
          reasoning: {
            controls: [{ kind: 'toggle' }],
            selectableEfforts: ['none', 'auto']
          }
        },
        'default'
      )
    ).toBe('default')
  })

  it('offers an explicit Off shortcut when the model can disable thinking', () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)

    const offButton = screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.off' })
    expect(offButton).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(offButton)

    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent('assistants.settings.reasoning_effort.off')
  })

  it('offers Ultra as the highest reasoning level for GPT-6 Astra', async () => {
    render(
      <ControlledSpeedControl
        model={{
          ...codexModel,
          id: 'openai-codex::gpt-6-astra',
          apiModelId: 'gpt-6-astra',
          name: 'GPT-6 Astra',
          reasoning: {
            controls: [
              {
                default: 'low',
                kind: 'effort',
                values: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
              }
            ],
            defaultEffort: 'low',
            selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
          }
        }}
        initialEffort="max"
      />
    )

    expect(screen.getByTestId('reasoning-slider')).toHaveAttribute('data-max', '5')
    await userEvent.click(screen.getByTestId('select-slider-max'))
    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
      'assistants.settings.reasoning_effort.ultra'
    )
  })

  it("displays a stored Default at the model's declared default without changing its submitted value", () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="default" />)

    expect(screen.getByRole('slider', { name: 'agent.speed.effort' })).toHaveAttribute(
      'aria-valuetext',
      'assistants.settings.reasoning_effort.default'
    )
  })

  it('uses a regular option menu for a toggle-only model', async () => {
    render(
      <ControlledSpeedControl
        model={{
          ...codexModel,
          id: 'longcat::longcat-2-0',
          providerId: 'longcat',
          apiModelId: 'LongCat-2.0',
          supportsFastMode: false,
          reasoning: {
            controls: [{ kind: 'toggle' }],
            selectableEfforts: ['none', 'auto']
          }
        }}
        initialEffort="default"
      />
    )

    expect(screen.queryByTestId('reasoning-slider')).not.toBeInTheDocument()
    expect(screen.getByTestId('reasoning-menu')).toHaveAttribute('data-value', 'default')
    expect(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.default' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.off' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.auto' }))

    expect(screen.getByTestId('reasoning-menu')).toHaveAttribute('data-value', 'auto')
    expect(screen.queryByRole('button', { name: 'common.reset' })).not.toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
        'assistants.settings.reasoning_effort.auto'
      )
    )
  })

  it('restores provider Default after selecting an explicit slider tier', async () => {
    const user = userEvent.setup()
    render(<ControlledSpeedControl model={codexModel} initialEffort="default" />)

    expect(screen.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent(
      'assistants.settings.reasoning_effort.default'
    )
    await user.click(screen.getByTestId('select-slider-max'))

    expect(screen.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent(
      'assistants.settings.reasoning_effort.max'
    )
    expect(screen.getByTestId('reasoning-slider')).toHaveAttribute('data-value', '5')

    await user.click(screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.default' }))

    expect(screen.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent(
      'assistants.settings.reasoning_effort.default'
    )
    expect(screen.getByTestId('reasoning-slider')).toHaveAttribute('data-value', '5')
    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
      'assistants.settings.reasoning_effort.default'
    )
  })

  it('changes one effort level per wheel step without scrolling the page', () => {
    const outerWheel = vi.fn()
    render(
      <div onWheel={outerWheel}>
        <ControlledSpeedControl model={codexModel} initialEffort="high" />
      </div>
    )

    const slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    const firstWheel = createEvent.wheel(slider, { deltaY: -15, cancelable: true })
    fireEvent(slider, firstWheel)
    expect(firstWheel.defaultPrevented).toBe(true)
    fireEvent.wheel(slider, { deltaY: -15 })
    expect(slider).toHaveAttribute('data-value', '3')

    fireEvent.wheel(slider, { deltaY: -15 })
    expect(slider).toHaveAttribute('data-value', '4')

    fireEvent.wheel(slider, { deltaY: -100 })
    expect(slider).toHaveAttribute('data-value', '5')

    fireEvent.wheel(slider, { deltaY: -100 })
    expect(slider).toHaveAttribute('data-value', '5')

    fireEvent.wheel(slider, { deltaY: 100 })
    expect(slider).toHaveAttribute('data-value', '4')
    expect(outerWheel).toHaveBeenCalledTimes(1)
  })

  it('treats line and page wheel events as one effort step each', () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)

    const slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: -1 })
    expect(slider).toHaveAttribute('data-value', '4')

    fireEvent.wheel(slider, { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: -1 })
    expect(slider).toHaveAttribute('data-value', '5')
  })

  it('resets an incomplete wheel step when the wheel target ref is rebound', () => {
    const { rerender } = render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)

    let slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaY: -20 })

    rerender(<ControlledSpeedControl model={codexModel} initialEffort="high" />)
    slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaY: -20 })
    expect(slider).toHaveAttribute('data-value', '3')

    fireEvent.wheel(slider, { deltaY: -20 })
    expect(slider).toHaveAttribute('data-value', '4')
  })

  it('toggles Fast only for a capable provider-model pair', () => {
    const { rerender } = render(<ControlledSpeedControl model={codexModel} initialEffort="max" />)

    const fastButton = screen.getByRole('button', { name: 'agent.speed.fast' })
    expect(fastButton).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(fastButton)
    expect(fastButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent('agent.speed.fast')

    rerender(<ControlledSpeedControl model={{ ...codexModel, supportsFastMode: false }} initialEffort="max" />)
    expect(screen.queryByRole('button', { name: 'agent.speed.fast' })).not.toBeInTheDocument()
  })

  it('hides Fast when the caller has nowhere to persist it', () => {
    render(<ModelSpeedControl model={codexModel} reasoningEffort="max" onReasoningEffortChange={vi.fn()} />)

    expect(screen.queryByRole('button', { name: 'agent.speed.fast' })).not.toBeInTheDocument()
    expect(screen.getByTestId('reasoning-slider')).toBeInTheDocument()
  })
})

describe('ModelSpeedControl summary verbosity', () => {
  const summaryModel = {
    ...codexModel,
    reasoning: { ...codexModel.reasoning, summaryOptions: ['auto', 'concise', 'detailed'] }
  } satisfies Model

  it('reports the picked verbosity and marks it selected', async () => {
    const onReasoningSummaryChange = vi.fn()
    render(
      <ModelSpeedControl
        model={summaryModel}
        reasoningEffort="default"
        reasoningSummary="concise"
        fastMode={false}
        onReasoningEffortChange={vi.fn()}
        onReasoningSummaryChange={onReasoningSummaryChange}
        onFastModeChange={vi.fn()}
      />
    )

    expect(screen.getByRole('button', { name: 'agent.speed.summary.concise' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'agent.speed.summary.detailed' }))
    expect(onReasoningSummaryChange).toHaveBeenCalledWith('detailed')
  })

  // Endpoints without a summary knob (every third-party Responses host) must show nothing.
})

describe('ModelSpeedControl service tiers', () => {
  const groqModel: Model = {
    ...codexModel,
    id: 'groq::openai/gpt-oss-120b',
    providerId: 'groq',
    apiModelId: 'openai/gpt-oss-120b',
    capabilities: [],
    reasoning: undefined,
    supportsFastMode: undefined,
    requestControls: {
      serviceTier: { default: 'standard', options: ['standard', 'auto', 'fast', 'flex'] }
    }
  }

  it('renders the four Groq tiers as an accessible vertical radio group and persists a selection', async () => {
    render(<ControlledServiceTier model={groqModel} initialTier="auto" />)

    const group = screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })
    expect(group).toHaveAttribute('data-value', 'auto')

    await userEvent.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' }))
    expect(group).toHaveAttribute('data-value', 'fast')
  })

  it('keeps an unsupported saved tier as a disabled selection with the effective tier explained', () => {
    const openRouterModel: Model = {
      ...groqModel,
      providerId: 'openrouter',
      requestControls: { serviceTier: { default: 'standard' as const, options: ['standard', 'fast', 'flex'] } }
    }
    expect(resolveSupportedServiceTier(openRouterModel, 'auto')).toBe('standard')

    render(<ControlledServiceTier model={openRouterModel} initialTier="auto" />)

    // The saved choice stays selected (and unwritten) even though it cannot be used here.
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })).toHaveAttribute(
      'data-value',
      'auto'
    )
    const savedRadio = screen.getByRole('radio', { name: 'agent.speed.service_tier.auto' })
    expect(savedRadio).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('agent.speed.service_tier.unsupported')).toBeInTheDocument()
    // The three declared tiers plus the disabled saved tier render; nothing else.
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(4)
  })

  it('shows both the saved and effective tier in the trigger while they differ', () => {
    const openRouterModel: Model = {
      ...groqModel,
      providerId: 'openrouter',
      requestControls: { serviceTier: { default: 'standard' as const, options: ['standard', 'fast', 'flex'] } }
    }
    render(<ControlledServiceTier model={openRouterModel} initialTier="auto" />)

    expect(screen.getByRole('button', { name: 'agent.speed.title' })).toHaveTextContent(
      'agent.speed.service_tier.auto → agent.speed.service_tier.standard'
    )
  })

  it('persists a supported pick over an unsupported saved tier', async () => {
    const openRouterModel: Model = {
      ...groqModel,
      providerId: 'openrouter',
      requestControls: { serviceTier: { default: 'standard' as const, options: ['standard', 'fast', 'flex'] } }
    }
    render(<ControlledServiceTier model={openRouterModel} initialTier="auto" />)

    await userEvent.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' }))
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })).toHaveAttribute(
      'data-value',
      'fast'
    )
    expect(screen.queryByText('agent.speed.service_tier.unsupported')).not.toBeInTheDocument()
  })

  it('keeps Standard as the default for a model that declares no tiers', () => {
    const noControlModel: Model = { ...groqModel, requestControls: undefined }
    expect(resolveSupportedServiceTier(noControlModel, 'flex')).toBe('standard')
  })

  it('reveals provider terms only behind the Details toggle, never as primary labels', async () => {
    const wiredModel: Model = {
      ...groqModel,
      requestControls: {
        serviceTier: {
          default: 'standard',
          options: ['standard', 'fast'],
          values: { standard: 'default', fast: 'priority' }
        }
      }
    }
    render(<ControlledServiceTier model={wiredModel} initialTier="standard" />)

    expect(screen.queryByText('agent.speed.service_tier.provider_value')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'agent.speed.service_tier.details' }))
    expect(screen.getAllByText('agent.speed.service_tier.provider_value')).toHaveLength(2)
    // Primary labels stay the shared tier names.
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' })).toBeInTheDocument()
  })

  it('omits the Details toggle when the endpoint carries no provider terms', () => {
    render(<ControlledServiceTier model={groqModel} initialTier="standard" />)
    expect(screen.queryByRole('button', { name: 'agent.speed.service_tier.details' })).not.toBeInTheDocument()
  })

  it('renders compact ModelSpeedControlPanel as a single-row segmented radiogroup without slider or faster/smarter labels', async () => {
    const user = userEvent.setup()
    const onEffortChange = vi.fn()

    render(
      <ModelSpeedControlPanel
        model={codexModel}
        reasoningEffort="high"
        compact
        onReasoningEffortChange={onEffortChange}
      />
    )

    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    expect(screen.queryByText('agent.speed.faster')).not.toBeInTheDocument()
    expect(screen.queryByText('agent.speed.smarter')).not.toBeInTheDocument()

    const radiogroup = screen.getByRole('radiogroup', { name: 'agent.speed.effort' })
    expect(radiogroup).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.default' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.off' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.high' })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    await user.click(screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.max' }))
    expect(onEffortChange).toHaveBeenCalledWith('max')
  })

  it('renders compact ReasoningEffortPanel as a single-row segmented radiogroup', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    render(
      <ReasoningEffortPanel
        options={[
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' }
        ]}
        currentValue="medium"
        compact
        onChange={onChange}
      />
    )

    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    expect(screen.queryByText('agent.speed.faster')).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Medium' })).toHaveAttribute('aria-checked', 'true')

    await user.click(screen.getByRole('radio', { name: 'High' }))
    expect(onChange).toHaveBeenCalledWith('high')
  })

  it('slides a persistent CSS grid pill indicator horizontally when compact reasoning effort changes', () => {
    const onEffortChange = vi.fn()
    const { rerender } = render(
      <ModelSpeedControlPanel
        model={codexModel}
        reasoningEffort="default"
        compact
        onReasoningEffortChange={onEffortChange}
      />
    )

    const radiogroup = screen.getByRole('radiogroup', { name: 'agent.speed.effort' })
    const indicator = radiogroup.querySelector<HTMLElement>('[data-testid="compact-reasoning-effort-indicator"]')
    expect(indicator).not.toBeNull()
    expect(indicator).toHaveClass('transition-transform')
    expect(indicator!.style.transform).toBe('translateX(0%)')
    expect(indicator!.style.width).toMatch(/%$/)

    rerender(
      <ModelSpeedControlPanel
        model={codexModel}
        reasoningEffort="high"
        compact
        onReasoningEffortChange={onEffortChange}
      />
    )

    expect(radiogroup.querySelector('[data-testid="compact-reasoning-effort-indicator"]')).toBe(indicator)
    expect(indicator).toHaveClass('transition-transform')
    expect(indicator!.style.transform).toMatch(/^translateX\([1-9]\d*%/)

    rerender(
      <ModelSpeedControlPanel
        model={codexModel}
        reasoningEffort="high"
        compact
        onReasoningEffortChange={onEffortChange}
      />
    )

    expect(indicator).toHaveClass('transition-transform')
    expect(indicator).not.toHaveClass('transition-none')

    // Switching to a model with a different effort option set remounts the indicator cleanly at the new percentage width.
    const smallerModel: Model = {
      ...codexModel,
      id: 'openai::smaller-reasoning',
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }
    rerender(
      <ModelSpeedControlPanel
        model={smallerModel}
        reasoningEffort="high"
        compact
        onReasoningEffortChange={onEffortChange}
      />
    )
    const nextIndicator = radiogroup.querySelector<HTMLElement>('[data-testid="compact-reasoning-effort-indicator"]')
    expect(nextIndicator).not.toBeNull()
    expect(nextIndicator).not.toBe(indicator)
  })

  it('renders compact service tier as a single-row segmented slider with tooltip descriptions and updates on click', async () => {
    const user = userEvent.setup()
    const onServiceTierChange = vi.fn()
    const tierModel: Model = {
      ...codexModel,
      requestControls: {
        serviceTier: {
          default: 'standard',
          options: ['standard', 'fast', 'flex'],
          values: { flex: 'flex' }
        }
      }
    }

    const { rerender } = render(
      <ModelSpeedControlPanel
        model={tierModel}
        reasoningEffort="default"
        serviceTier="standard"
        compact
        onReasoningEffortChange={vi.fn()}
        onServiceTierChange={onServiceTierChange}
      />
    )

    const tierGroup = screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })
    const indicator = tierGroup.querySelector<HTMLElement>('[data-testid="compact-service-tier-indicator"]')
    expect(indicator).not.toBeNull()
    expect(indicator!.style.transform).toBe('translateX(0%)')
    expect(screen.getByText('agent.speed.service_tier.flex.description')).toBeInTheDocument()
    expect(screen.getByText('agent.speed.service_tier.provider_value')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' }))
    expect(onServiceTierChange).toHaveBeenCalledExactlyOnceWith('flex')

    rerender(
      <ModelSpeedControlPanel
        model={tierModel}
        reasoningEffort="default"
        serviceTier="flex"
        compact
        onReasoningEffortChange={vi.fn()}
        onServiceTierChange={onServiceTierChange}
      />
    )

    expect(tierGroup.querySelector('[data-testid="compact-service-tier-indicator"]')).toBe(indicator)
    expect(indicator!.style.transform).toMatch(/^translateX\([1-9]\d*%/)

    // A stored tier unsupported by the model renders disabled with an explanation tooltip.
    rerender(
      <ModelSpeedControlPanel
        model={tierModel}
        reasoningEffort="default"
        serviceTier="auto"
        compact
        onReasoningEffortChange={vi.fn()}
        onServiceTierChange={onServiceTierChange}
      />
    )
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.auto' })).toBeDisabled()
    expect(screen.getAllByText('agent.speed.service_tier.unsupported').length).toBeGreaterThanOrEqual(1)
  })

  it('summarizes non-default service tier in compactLabel and exposes fastActive separately from label text', () => {
    const t = (key: string) => key
    const tierModel: Model = {
      ...codexModel,
      supportsFastMode: true,
      requestControls: { serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] } }
    }

    expect(
      getModelSpeedSummary(
        {
          model: tierModel,
          reasoningEffort: 'high',
          serviceTier: 'standard',
          fastMode: true,
          onServiceTierChange: vi.fn(),
          onFastModeChange: vi.fn()
        },
        t as never
      )
    ).toMatchObject({
      fastActive: true,
      compactLabel: 'assistants.settings.reasoning_effort.high',
      label: 'assistants.settings.reasoning_effort.high · agent.speed.fast'
    })

    expect(
      getModelSpeedSummary(
        {
          model: tierModel,
          reasoningEffort: 'high',
          serviceTier: 'flex',
          fastMode: false,
          onServiceTierChange: vi.fn(),
          onFastModeChange: vi.fn()
        },
        t as never
      )
    ).toMatchObject({
      fastActive: false,
      compactLabel: 'assistants.settings.reasoning_effort.high · agent.speed.service_tier.flex',
      label: 'assistants.settings.reasoning_effort.high · agent.speed.service_tier.flex'
    })

    const tierOnlyModel: Model = {
      ...tierModel,
      capabilities: [],
      reasoning: undefined,
      supportsFastMode: false
    }
    expect(
      getModelSpeedSummary(
        {
          model: tierOnlyModel,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          onServiceTierChange: vi.fn()
        },
        t as never
      ).compactLabel
    ).toBe('agent.speed.service_tier.standard')
    expect(
      getModelSpeedSummary(
        {
          model: tierOnlyModel,
          reasoningEffort: 'default',
          serviceTier: 'flex',
          onServiceTierChange: vi.fn()
        },
        t as never
      ).compactLabel
    ).toBe('agent.speed.service_tier.flex')
  })

  it('renders compact ModelSpeedControl trigger and opens unified effort/serviceTier/fast popover', async () => {
    const user = userEvent.setup()
    const onEffortChange = vi.fn()
    const onServiceTierChange = vi.fn()
    const onFastModeChange = vi.fn()
    const fullModel: Model = {
      ...codexModel,
      supportsFastMode: true,
      requestControls: {
        serviceTier: {
          default: 'standard',
          options: ['standard', 'fast', 'flex']
        }
      }
    }

    const { rerender } = render(
      <ModelSpeedControl
        model={fullModel}
        reasoningEffort="high"
        serviceTier="standard"
        fastMode={false}
        compact
        onReasoningEffortChange={onEffortChange}
        onServiceTierChange={onServiceTierChange}
        onFastModeChange={onFastModeChange}
      />
    )

    const trigger = screen.getByTestId('model-speed-trigger')
    expect(trigger).toHaveTextContent('assistants.settings.reasoning_effort.high')
    expect(screen.queryByTestId('model-speed-trigger-fast')).not.toBeInTheDocument()

    await user.click(trigger)
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.effort' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })).toBeInTheDocument()
    expect(screen.getAllByText('agent.speed.service_tier.standard.description').length).toBeGreaterThanOrEqual(1)

    await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' }))
    expect(onServiceTierChange).toHaveBeenCalledWith('flex')

    await user.click(screen.getByRole('button', { name: 'agent.speed.fast' }))
    expect(onFastModeChange).toHaveBeenCalledWith(true)

    rerender(
      <ModelSpeedControl
        model={fullModel}
        reasoningEffort="high"
        serviceTier="flex"
        fastMode
        compact
        onReasoningEffortChange={onEffortChange}
        onServiceTierChange={onServiceTierChange}
        onFastModeChange={onFastModeChange}
      />
    )

    expect(trigger).toHaveTextContent('assistants.settings.reasoning_effort.high · agent.speed.service_tier.flex')
    expect(screen.getByTestId('model-speed-trigger-fast')).toBeInTheDocument()

    // Fast-only model displays speed/fast label cleanly
    const fastOnlyModel: Model = {
      ...codexModel,
      capabilities: [],
      reasoning: undefined,
      supportsFastMode: true,
      requestControls: undefined
    }
    rerender(
      <ModelSpeedControl
        model={fastOnlyModel}
        reasoningEffort="default"
        fastMode={false}
        compact
        onReasoningEffortChange={onEffortChange}
        onFastModeChange={onFastModeChange}
      />
    )
    expect(screen.getByTestId('model-speed-trigger')).toHaveTextContent('agent.speed.label')

    rerender(
      <ModelSpeedControl
        model={fastOnlyModel}
        reasoningEffort="default"
        fastMode
        compact
        onReasoningEffortChange={onEffortChange}
        onFastModeChange={onFastModeChange}
      />
    )
    expect(screen.getByTestId('model-speed-trigger')).toHaveTextContent('agent.speed.fast')
    expect(screen.getByTestId('model-speed-trigger-fast')).toBeInTheDocument()
  })

  it('renders compact ReasoningEffortControl trigger and opens compact segmented popover', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    render(
      <ReasoningEffortControl
        options={[
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' }
        ]}
        currentValue="low"
        compact
        onChange={onChange}
      />
    )

    const trigger = screen.getByTestId('reasoning-effort-trigger')
    expect(trigger).toHaveTextContent('Low')
    await user.click(trigger)
    await user.click(screen.getByRole('radio', { name: 'High' }))
    expect(onChange).toHaveBeenCalledWith('high')
  })

  it('supports roving tabIndex, arrow/Home/End keyboard selection, and inset focus-visible styles on compact segmented radios', async () => {
    const user = userEvent.setup()
    const onEffortChange = vi.fn()
    const onServiceTierChange = vi.fn()
    const fullModel: Model = {
      ...codexModel,
      capabilities: ['reasoning'],
      reasoning: { selectableEfforts: ['low', 'high'] },
      requestControls: {
        serviceTier: { default: 'standard', options: ['standard', 'fast', 'flex'] }
      }
    }

    render(
      <ModelSpeedControl
        model={fullModel}
        reasoningEffort="low"
        serviceTier="standard"
        compact
        onReasoningEffortChange={onEffortChange}
        onServiceTierChange={onServiceTierChange}
      />
    )

    await user.click(screen.getByTestId('model-speed-trigger'))

    const lowRadio = screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.low' })
    const highRadio = screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.high' })
    const defaultRadio = screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.default' })

    expect(lowRadio).toHaveAttribute('tabIndex', '0')
    expect(defaultRadio).toHaveAttribute('tabIndex', '-1')
    expect(highRadio).toHaveAttribute('tabIndex', '-1')
    expect(lowRadio.className).toContain('focus-visible:ring-inset')

    lowRadio.focus()
    await user.keyboard('{ArrowRight}')
    expect(highRadio).toHaveFocus()
    expect(onEffortChange).toHaveBeenCalledWith('high')

    await user.keyboard('{Home}')
    expect(defaultRadio).toHaveFocus()
    expect(onEffortChange).toHaveBeenCalledWith('default')

    const standardTier = screen.getByRole('radio', { name: 'agent.speed.service_tier.standard' })
    const flexTier = screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' })
    expect(standardTier).toHaveAttribute('tabIndex', '0')
    expect(flexTier).toHaveAttribute('tabIndex', '-1')

    standardTier.focus()
    await user.keyboard('{End}')
    expect(flexTier).toHaveFocus()
    expect(onServiceTierChange).toHaveBeenCalledWith('flex')
  })
})
