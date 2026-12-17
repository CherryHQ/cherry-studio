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

const { renderGpuTrack } = vi.hoisted(() => ({ renderGpuTrack: vi.fn(() => null) }))

// GPU drawing is verified in Electron; this boundary checks which selection requests its exclusive effect.
vi.mock('../ReasoningSliderVisual', () => ({ ReasoningSliderVisual: renderGpuTrack }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async () => ({
  Slider: (await import('../../../../packages/ui/src/components/primitives/slider')).Slider,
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
    'aria-describedby'?: string
  }) => (
    <button
      type="button"
      role="radio"
      aria-label={props['aria-label']}
      aria-describedby={props['aria-describedby']}
      aria-disabled={disabled === true || undefined}
      data-reasoning-value={disabled === true ? undefined : value}
    />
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

const ultraModel: Model = {
  ...codexModel,
  reasoning: {
    defaultEffort: 'low',
    selectableEfforts: ['low', 'medium', 'high', 'max', 'ultra']
  }
}

function expectUltraEffect(ultraActive: boolean, ultraBurst: number) {
  expect(renderGpuTrack).toHaveBeenLastCalledWith(expect.objectContaining({ ultraActive, ultraBurst }), undefined)
}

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

    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '5')
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'End' })
    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
      'assistants.settings.reasoning_effort.ultra'
    )
  })

  it('requests the exclusive effect only when entering a supported Ultra tier', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ControlledSpeedControl model={ultraModel} initialEffort="max" />)
    expectUltraEffect(false, 0)

    await user.click(screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.ultra' }))
    expectUltraEffect(true, 1)
    await user.click(screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.ultra' }))
    expectUltraEffect(true, 1)

    await user.click(screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.max' }))
    expectUltraEffect(false, 1)
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'End' })
    expectUltraEffect(true, 2)

    // A model without Ultra must not inherit its effect, even if the saved value is unsupported.
    rerender(<ControlledSpeedControl model={codexModel} initialEffort="max" />)
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'End' })
    expectUltraEffect(false, 2)
  })

  it('restores Ultra state without replaying its entry effect on mount or external updates', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const panel = (reasoningEffort: ThinkingOption, resetSignal = 0) => (
      <ModelSpeedControlPanel
        model={ultraModel}
        reasoningEffort={reasoningEffort}
        resetSignal={resetSignal}
        onReasoningEffortChange={onChange}
      />
    )
    const { rerender } = render(panel('ultra'))
    expectUltraEffect(true, 0)
    rerender(panel('max'))
    expectUltraEffect(false, 0)
    await user.click(screen.getByRole('button', { name: 'assistants.settings.reasoning_effort.ultra' }))
    expect(onChange).toHaveBeenLastCalledWith('ultra')
    rerender(panel('ultra'))
    expectUltraEffect(true, 1)
    // A rejected optimistic selection returns to the runtime's value.
    rerender(panel('max'))
    expectUltraEffect(false, 1)
    rerender(panel('ultra', 1))
    expectUltraEffect(true, 0)
  })

  it('uses a declared Ultra default but never guesses Ultra for an unknown default', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <ModelSpeedControlPanel
        model={{ ...ultraModel, reasoning: { ...ultraModel.reasoning!, defaultEffort: 'ultra' } }}
        reasoningEffort="default"
        onReasoningEffortChange={onChange}
      />
    )
    expectUltraEffect(true, 0)
    rerender(
      <ModelSpeedControlPanel
        model={{ ...ultraModel, reasoning: { ...ultraModel.reasoning!, defaultEffort: undefined } }}
        reasoningEffort="default"
        onReasoningEffortChange={onChange}
      />
    )
    expectUltraEffect(false, 0)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('identifies native Ultra by its tier while preserving opaque runtime values', async () => {
    const user = userEvent.setup()
    const options = [
      { value: 'inherit', tier: 'default', label: 'Default' },
      { value: 'runtime-normal', tier: 'medium', label: 'Normal' },
      { value: 'runtime-deep', tier: ' ULTRA ', label: 'Deep' }
    ]
    const onChange = vi.fn()
    const panel = (currentValue: string) => (
      <ReasoningEffortPanel options={options} currentValue={currentValue} onChange={onChange} />
    )
    const { rerender } = render(panel('inherit'))
    expectUltraEffect(false, 0)
    await user.click(screen.getByRole('button', { name: 'Deep' }))
    expect(onChange).toHaveBeenLastCalledWith('runtime-deep')
    rerender(panel('runtime-deep'))
    expectUltraEffect(true, 1)
    await user.click(screen.getByRole('button', { name: 'Deep' }))
    expectUltraEffect(true, 1)
    rerender(panel('runtime-normal'))
    expectUltraEffect(false, 1)
  })

  it("displays a stored Default at the model's declared default without changing its submitted value", () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="default" />)

    expect(screen.getByRole('slider', { name: 'agent.speed.effort' })).toHaveAttribute(
      'aria-valuetext',
      'assistants.settings.reasoning_effort.default'
    )
  })

  it('hides unavailable grades from clicks and keyboard navigation, then restores the saved selection', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const model: Model = { ...codexModel, reasoning: { selectableEfforts: ['minimal', 'low', 'medium', 'high'] } }
    const panel = (unavailableReasoningEfforts: ThinkingOption[]) => (
      <ModelSpeedControlPanel
        model={model}
        reasoningEffort="minimal"
        unavailableReasoningEfforts={unavailableReasoningEfforts}
        onReasoningEffortChange={onChange}
      />
    )
    const { rerender } = render(panel(['minimal']))
    expect(screen.queryByRole('button', { name: /reasoning_effort.minimal/ })).not.toBeInTheDocument()
    const slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    expect(slider).toHaveAttribute('aria-valuetext', 'assistants.settings.reasoning_effort.medium')
    expect(onChange).not.toHaveBeenCalled()
    slider.focus()
    await user.keyboard('{Home}')
    expect(onChange).toHaveBeenLastCalledWith('low')
    await user.keyboard('{End}')
    expect(onChange).toHaveBeenLastCalledWith('high')
    await user.click(screen.getByRole('button', { name: /reasoning_effort.medium/ }))
    expect(onChange).toHaveBeenLastCalledWith('medium')

    onChange.mockClear()
    rerender(panel([]))
    expect(screen.getByRole('button', { name: /reasoning_effort.minimal/ })).toBeInTheDocument()
    expect(slider).toHaveAttribute('aria-valuetext', 'assistants.settings.reasoning_effort.minimal')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps a filtered range with one grade inline and selects its concrete default', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <ModelSpeedControlPanel
        model={{ ...codexModel, reasoning: { selectableEfforts: ['minimal', 'high'], defaultEffort: 'minimal' } }}
        reasoningEffort="default"
        unavailableReasoningEfforts={['minimal']}
        onReasoningEffortChange={onChange}
      />
    )
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'assistants.settings.reasoning_effort.high')
    await user.click(screen.getByRole('button', { name: /reasoning_effort.high/ }))
    expect(onChange).toHaveBeenCalledWith('high')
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

    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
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

  it('restores provider Default by clicking its labelled slider tier', async () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)
    await userEvent.click(
      screen.getByRole('button', {
        name: 'assistants.settings.reasoning_effort.max assistants.settings.reasoning_effort.default'
      })
    )
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '5')
    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
      'assistants.settings.reasoning_effort.default'
    )
    expect(
      screen.queryByRole('button', { name: 'assistants.settings.reasoning_effort.default' })
    ).not.toBeInTheDocument()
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
    expect(slider).toHaveAttribute('aria-valuenow', '3')

    fireEvent.wheel(slider, { deltaY: -15 })
    expect(slider).toHaveAttribute('aria-valuenow', '4')

    fireEvent.wheel(slider, { deltaY: -100 })
    expect(slider).toHaveAttribute('aria-valuenow', '5')

    fireEvent.wheel(slider, { deltaY: -100 })
    expect(slider).toHaveAttribute('aria-valuenow', '5')

    fireEvent.wheel(slider, { deltaY: 100 })
    expect(slider).toHaveAttribute('aria-valuenow', '4')
    expect(outerWheel).toHaveBeenCalledTimes(1)
  })

  it('treats line and page wheel events as one effort step each', () => {
    render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)

    const slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: -1 })
    expect(slider).toHaveAttribute('aria-valuenow', '4')

    fireEvent.wheel(slider, { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: -1 })
    expect(slider).toHaveAttribute('aria-valuenow', '5')
  })

  it('resets an incomplete wheel step when the wheel target ref is rebound', () => {
    const { rerender } = render(<ControlledSpeedControl model={codexModel} initialEffort="high" />)

    let slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaY: -20 })

    rerender(<ControlledSpeedControl model={codexModel} initialEffort="high" />)
    slider = screen.getByRole('slider', { name: 'agent.speed.effort' })
    fireEvent.wheel(slider, { deltaY: -20 })
    expect(slider).toHaveAttribute('aria-valuenow', '3')

    fireEvent.wheel(slider, { deltaY: -20 })
    expect(slider).toHaveAttribute('aria-valuenow', '4')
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
    expect(screen.getByRole('slider')).toBeInTheDocument()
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
    expect(savedRadio).toHaveAccessibleDescription('agent.speed.service_tier.unsupported')
    expect(screen.getByRole('button', { name: 'agent.speed.service_tier.label' })).toHaveTextContent(
      'agent.speed.service_tier.auto → agent.speed.service_tier.standard'
    )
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

  it('selects the application middle tier when no model default is declared', async () => {
    const model: Model = { ...codexModel, reasoning: { selectableEfforts: ['none', 'low', 'medium', 'high'] } }
    expect(resolveSupportedReasoningEffort(model, 'default')).toBe('medium')
    expect(resolveSupportedReasoningEffort(model, 'ultra')).toBe('medium')
    render(<ControlledSpeedControl model={model} initialEffort="high" />)
    await userEvent.click(
      screen.getByRole('button', {
        name: 'assistants.settings.reasoning_effort.medium assistants.settings.reasoning_effort.default'
      })
    )
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '2')
    expect(screen.getByTestId('model-speed-effort-label')).toHaveTextContent(
      'assistants.settings.reasoning_effort.medium'
    )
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
    expect(screen.getByRole('slider', { name: 'agent.speed.effort' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.service_tier.label' })).toBeInTheDocument()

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

  it('renders compact ReasoningEffortControl trigger and selects a native runtime effort from the slider labels', async () => {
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
    await user.click(screen.getByRole('button', { name: 'High' }))
    expect(onChange).toHaveBeenCalledWith('high')
  })
})
