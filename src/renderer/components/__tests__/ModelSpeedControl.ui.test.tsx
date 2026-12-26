import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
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

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryUi>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>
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
  it('preserves a stored Default for a multi-tier model', () => {
    expect(resolveSupportedReasoningEffort(codexModel, 'default')).toBe('default')
  })

  it('preserves Default for a toggle-only reasoning model', () => {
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

  it('keeps Default, Off and High independently selectable without a declared default', async () => {
    const user = userEvent.setup()
    render(
      <ControlledSpeedControl
        model={{ ...codexModel, reasoning: { selectableEfforts: ['none', 'high'] } }}
        initialEffort="default"
      />
    )
    const radio = (tier: string) => screen.getByRole('radio', { name: 'assistants.settings.reasoning_effort.' + tier })
    expect(radio('default')).toBeChecked()
    await user.click(radio('high'))
    expect(radio('high')).toBeChecked()
    await user.click(radio('off'))
    expect(radio('off')).toBeChecked()
    await user.click(radio('default'))
    expect(radio('default')).toBeChecked()
  })

  it('keeps explicit Ultra distinct from the provider default even when they resolve to the same tier', async () => {
    const onChange = vi.fn()
    render(
      <ModelSpeedControlPanel
        model={{ ...codexModel, reasoning: { selectableEfforts: ['low', 'high', 'ultra'], defaultEffort: 'ultra' } }}
        reasoningEffort="default"
        onReasoningEffortChange={onChange}
      />
    )
    expect(screen.getByRole('radio', { name: /reasoning_effort.default/ })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: /reasoning_effort.ultra/ }))
    expect(onChange).toHaveBeenCalledWith('ultra')
  })

  it('omits unavailable grades without overwriting the saved selection', () => {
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
    expect(screen.queryByRole('radio', { name: /reasoning_effort.minimal/ })).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /reasoning_effort.medium/ })).toBeChecked()
    rerender(panel([]))
    expect(screen.getByRole('radio', { name: /reasoning_effort.minimal/ })).toBeChecked()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('preserves runtime values and accepts nonstandard levels alongside Default', async () => {
    const onChange = vi.fn()
    render(
      <ReasoningEffortPanel
        options={[
          { value: 'inherit', tier: 'default', label: 'Default' },
          { value: 'opaque', tier: 'ultra', label: 'Deep' },
          { value: 'persistent', label: 'Persistent' }
        ]}
        currentValue="opaque"
        onChange={onChange}
      />
    )
    expect(screen.getByRole('radio', { name: 'Deep' })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: 'Persistent' }))
    expect(onChange).toHaveBeenLastCalledWith('persistent')
    await userEvent.click(screen.getByRole('radio', { name: 'Default' }))
    expect(onChange).toHaveBeenLastCalledWith('inherit')
  })

  it('keeps Auto selectable for toggle-only models', async () => {
    render(
      <ControlledSpeedControl
        model={{ ...codexModel, reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] } }}
        initialEffort="default"
      />
    )
    await userEvent.click(screen.getByRole('radio', { name: /reasoning_effort.auto/ }))
    expect(screen.getByRole('radio', { name: /reasoning_effort.auto/ })).toBeChecked()
  })

  it('toggles Fast only for a capable provider-model pair', () => {
    const { rerender } = render(<ControlledSpeedControl model={codexModel} initialEffort="max" />)

    const fastButton = screen.getByRole('radio', { name: 'agent.speed.fast' })
    expect(fastButton).not.toBeChecked()
    fireEvent.click(fastButton)
    expect(fastButton).toBeChecked()
    expect(screen.getByRole('radio', { name: /reasoning_effort.max/ })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.standard' }))
    expect(fastButton).not.toBeChecked()

    rerender(<ControlledSpeedControl model={{ ...codexModel, supportsFastMode: false }} initialEffort="max" />)
    expect(screen.queryByRole('radio', { name: 'agent.speed.fast' })).not.toBeInTheDocument()
  })

  it('hides Fast when the caller has nowhere to persist it', () => {
    render(<ModelSpeedControl model={codexModel} reasoningEffort="max" onReasoningEffortChange={vi.fn()} />)

    expect(screen.queryByRole('radio', { name: 'agent.speed.fast' })).not.toBeInTheDocument()
    expect(screen.getByRole('radiogroup')).toBeInTheDocument()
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
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.response_speed' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'agent.speed.service_tier.label' })).not.toBeInTheDocument()

    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.auto' })).toBeChecked()

    await userEvent.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' }))
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' })).toBeChecked()
  })

  it('releases Fast when returning to a saved tier without rewriting that tier', async () => {
    const onFastModeChange = vi.fn()
    const onServiceTierChange = vi.fn()
    render(
      <ModelSpeedControlPanel
        model={{
          ...codexModel,
          requestControls: { serviceTier: { default: 'standard', options: ['standard', 'flex'] } }
        }}
        reasoningEffort="high"
        serviceTier="flex"
        fastMode
        onReasoningEffortChange={vi.fn()}
        onFastModeChange={onFastModeChange}
        onServiceTierChange={onServiceTierChange}
      />
    )
    expect(screen.getByRole('radio', { name: 'agent.speed.fast' })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' }))
    expect(onFastModeChange).toHaveBeenCalledWith(false)
    expect(onServiceTierChange).not.toHaveBeenCalled()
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
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.auto' })).toBeChecked()
    const savedRadio = screen.getByRole('radio', { name: 'agent.speed.service_tier.auto' })
    expect(savedRadio).toBeDisabled()
    expect(savedRadio).toHaveAccessibleDescription('agent.speed.service_tier.unsupported')
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.response_speed' })).toHaveTextContent(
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
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' })).toBeChecked()
    expect(screen.queryByText('agent.speed.service_tier.unsupported')).not.toBeInTheDocument()
  })

  it('keeps Standard as the default for a model that declares no tiers', () => {
    const noControlModel: Model = { ...groqModel, requestControls: undefined }
    expect(resolveSupportedServiceTier(noControlModel, 'flex')).toBe('standard')
  })

  it('keeps Default selected when requests resolve it to the application middle tier', async () => {
    const model: Model = { ...codexModel, reasoning: { selectableEfforts: ['none', 'low', 'medium', 'high'] } }
    expect(resolveSupportedReasoningEffort(model, 'default')).toBe('medium')
    expect(resolveSupportedReasoningEffort(model, 'ultra')).toBe('medium')
    render(<ControlledSpeedControl model={model} initialEffort="high" />)
    await userEvent.click(screen.getByRole('radio', { name: /reasoning_effort.default/ }))
    expect(screen.getByRole('radio', { name: /reasoning_effort.default/ })).toBeChecked()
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
    expect(screen.getByRole('radiogroup', { name: 'assistants.settings.reasoning_effort.label' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'agent.speed.response_speed' })).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.flex' }))
    expect(onServiceTierChange).toHaveBeenCalledWith('flex')

    expect(screen.getAllByRole('radiogroup')).toHaveLength(2)
    expect(screen.queryByRole('radio', { name: 'agent.speed.fast' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' }))
    expect(onServiceTierChange).toHaveBeenLastCalledWith('fast')
    expect(onFastModeChange).not.toHaveBeenCalled()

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

    expect(trigger).not.toHaveTextContent('agent.speed.service_tier.flex')
    expect(screen.getByTestId('model-speed-trigger-fast')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'agent.speed.service_tier.fast' })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: 'agent.speed.service_tier.standard' }))
    expect(onFastModeChange).toHaveBeenLastCalledWith(false)
    expect(onServiceTierChange).toHaveBeenLastCalledWith('standard')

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

  it('renders compact ReasoningEffortControl trigger and selects a native runtime effort from the list', async () => {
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
})
