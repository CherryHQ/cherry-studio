import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { CURRENCY, ENDPOINT_TYPE, MODALITY, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import { isAudioModel, isVideoModel, isVisionModel } from '@shared/utils/model'
import { computeLanguageCost, createAiUsagePricingSnapshot } from '@shared/utils/usagePricing'

import EditModelDrawer from '../EditModelDrawer'
import { buildModelImagePricing, buildModelPricingFromDraft, createModelPricingDraft } from '../modelPricing'

const useProviderMock = vi.fn()
const updateModelMock = vi.fn()

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipcRequest }, useIpcOn: vi.fn() }))

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number>) => {
        if (key === 'models.price.field_for_tier') {
          return `${options?.field}, tier ${options?.index}`
        }
        if (key === 'models.price.remove_tier') {
          return `Remove pricing tier ${options?.index}`
        }
        if (key === 'models.price.tier') {
          return `Tier ${options?.index}`
        }
        if (key === 'models.price.tier_from') {
          return `From ${options?.boundary} input tokens (inclusive)`
        }
        if (key === 'library.config.basic.custom_params_name_required_row') {
          return `Row ${options?.row}: Parameter name is required`
        }
        if (key === 'library.config.basic.custom_params_name_required_summary') {
          return `Enter a parameter name for row ${options?.rows}`
        }
        if (key === 'library.config.basic.custom_params_json_invalid_summary') {
          return `Fix invalid JSON in row ${options?.rows}`
        }
        return key
      }
    })
  }
})

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()
  const React = await import('react')
  const SelectContext = React.createContext<{ value?: string; onValueChange?: (value: string) => void }>({})

  return {
    ...actual,
    Button: ({ children, onClick, type = 'button', ...props }: any) => (
      <button type={type} onClick={onClick} {...props}>
        {children}
      </button>
    ),
    Switch: ({ checked, onCheckedChange, ...props }: any) => (
      <button type="button" role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)} {...props}>
        {String(checked)}
      </button>
    ),
    Tooltip: ({ children, content }: any) => <span aria-label={content}>{children}</span>,
    WarnTooltip: () => <span>warn</span>,
    // Radix's select cannot be opened in jsdom, so the option list is flattened
    // into buttons to make the currency switch clickable.
    Select: ({ children, value, onValueChange }: any) => (
      <SelectContext value={{ value, onValueChange }}>{children}</SelectContext>
    ),
    SelectTrigger: ({ children, ...props }: any) => <div {...props}>{children}</div>,
    SelectValue: () => React.use(SelectContext).value,
    SelectContent: ({ children }: any) => <div>{children}</div>,
    SelectItem: ({ children, value }: any) => {
      const { onValueChange } = React.use(SelectContext)
      return (
        <button type="button" aria-label={`currency-${value}`} onClick={() => onValueChange?.(value)}>
          {children}
        </button>
      )
    }
  }
})

vi.mock('@renderer/services/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelMutations: () => ({
    updateModel: (...args: any[]) => updateModelMock(...args)
  })
}))

vi.mock('@renderer/components/tags/Model', () => ({
  VisionTag: () => <span>vision</span>,
  WebSearchTag: () => <span>web_search</span>,
  ReasoningTag: () => <span>reasoning</span>,
  ToolsCallingTag: () => <span>function_calling</span>,
  RerankerTag: () => <span>rerank</span>,
  EmbeddingTag: () => <span>embedding</span>
}))

vi.mock('@renderer/components/icons/CopyIcon', () => ({
  default: () => <span>copy-icon</span>
}))

vi.mock('../../../primitives/ProviderSettingsDrawer', () => ({
  default: ({ open, title, children }: any) =>
    open ? (
      <div data-testid="provider-settings-drawer">
        <div>{title}</div>
        {children}
      </div>
    ) : null
}))

interface PricingModelOptions {
  cacheReadPrice?: number
  cacheWritePrice?: number | null
  includeHiddenRates?: boolean
  inputTokenTiers?: NonNullable<NonNullable<Model['pricing']>['inputTokenTiers']>
}

function makePricingModel({
  cacheReadPrice,
  cacheWritePrice = 3.75,
  includeHiddenRates = false,
  inputTokenTiers
}: PricingModelOptions = {}): Model {
  return {
    id: 'openai::claude-4-sonnet',
    providerId: 'openai',
    name: 'claude-4-sonnet',
    group: 'Anthropic',
    capabilities: [],
    supportsStreaming: true,
    pricing: {
      input: { perMillionTokens: 3, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      ...(cacheReadPrice !== undefined
        ? { cacheRead: { perMillionTokens: cacheReadPrice, currency: CURRENCY.USD } }
        : {}),
      ...(cacheWritePrice !== null
        ? { cacheWrite: { perMillionTokens: cacheWritePrice, currency: CURRENCY.USD } }
        : {}),
      ...(inputTokenTiers ? { inputTokenTiers } : {}),
      ...(includeHiddenRates
        ? {
            perImage: { price: 0.04, unit: 'image' as const },
            perMinute: { price: 0.2 }
          }
        : {})
    }
  } as unknown as Model
}

function makeTieredPricingModel(): Model {
  return makePricingModel({
    cacheReadPrice: 0.3,
    includeHiddenRates: true,
    inputTokenTiers: [
      {
        minInputTokens: 100_000,
        input: { perMillionTokens: 2.5, currency: CURRENCY.USD },
        output: { perMillionTokens: 12, currency: CURRENCY.USD },
        cacheRead: { perMillionTokens: 0.2, currency: CURRENCY.USD },
        cacheWrite: { perMillionTokens: 0, currency: CURRENCY.USD }
      }
    ]
  })
}

const basePricing = {
  input: { perMillionTokens: 2, currency: CURRENCY.USD },
  output: { perMillionTokens: 5, currency: CURRENCY.USD }
}
const unknownTierPricing = {
  ...basePricing,
  inputTokenTiers: [
    {
      minInputTokens: 1000,
      input: { perMillionTokens: null, currency: CURRENCY.USD },
      output: { perMillionTokens: null, currency: CURRENCY.USD }
    }
  ]
}

const modelWithFullPricing = makePricingModel({ cacheReadPrice: 0.3 })

describe('EditModelDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcRequest.mockResolvedValue(undefined)
    useProviderMock.mockReturnValue({ provider: { id: 'openai', name: 'OpenAI' } })
  })

  it('writes custom parameters only to the model being edited', async () => {
    const user = userEvent.setup()
    const initial: Model = {
      ...modelWithFullPricing,
      customParameters: [{ name: 'temperature', type: 'number', value: 0.5 }]
    }
    const { rerender } = render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={initial} />)
    const input = screen.getByRole('spinbutton', { name: 'library.config.basic.custom_params_value: temperature' })
    await user.clear(input)
    await user.type(input, '-')
    await user.tab()
    expect(input).toHaveValue('0.5')
    await user.click(screen.getByRole('button', { name: 'common.delete' }))
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'claude-4-sonnet', { customParameters: [] })
    )

    const next: Model = {
      ...initial,
      id: 'openai::model-b',
      customParameters: [{ name: 'seed', type: 'number', value: 42 }]
    }
    rerender(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={next} />)
    expect(screen.getByRole('spinbutton', { name: 'library.config.basic.custom_params_value: seed' })).toHaveValue('42')
  })

  it('blocks saving empty or whitespace-only parameter names and trims once fixed', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'library.config.basic.custom_params_add' }))
    const nameInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const valueInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_value' })
    await user.type(valueInput, '0.7')

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    const errorId = nameInput.getAttribute('aria-describedby')
    expect(errorId).toBeTruthy()
    expect(document.getElementById(errorId!)).toHaveTextContent('Row 1: Parameter name is required')
    expect(screen.getAllByRole('alert').some((el) => el.textContent === 'Enter a parameter name for row 1')).toBe(true)
    expect(valueInput).toHaveValue('0.7')

    await user.type(nameInput, '   ')
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')

    await user.clear(nameInput)
    await user.type(nameInput, ' temperature ')
    expect(nameInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenCalledWith('openai', 'claude-4-sonnet', {
        customParameters: [{ name: 'temperature', type: 'string', value: '0.7' }]
      })
    )
  })

  it('blocks saving whitespace-only name on a json row without losing the draft', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'library.config.basic.custom_params_add' }))
    const nameInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const rowCard = nameInput.closest<HTMLElement>('div.rounded-xs')!
    await user.type(nameInput, '   ')
    await user.click(within(rowCard).getByRole('button', { name: 'currency-json' }))
    const textarea = within(rowCard).getByRole('textbox', { name: 'library.config.basic.custom_params_value' })
    fireEvent.change(textarea, { target: { value: '{"a":1}' } })

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(textarea).toHaveValue('{"a":1}')
    expect(screen.getByText('Row 1: Parameter name is required')).toBeInTheDocument()
    expect(screen.getByText('Enter a parameter name for row 1')).toBeInTheDocument()
  })

  it('blocks saving when a later row is missing a name and reindexes errors after deletion', async () => {
    const user = userEvent.setup()
    const initial: Model = {
      ...modelWithFullPricing,
      customParameters: [{ name: 'temperature', type: 'string', value: '0.7' }]
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={initial} />)

    await user.click(screen.getByRole('button', { name: 'library.config.basic.custom_params_add' }))
    const nameInputs = screen.getAllByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const row2Value = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_value' })
    await user.type(row2Value, '42')

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(nameInputs[0]).toHaveAttribute('aria-invalid', 'false')
    expect(nameInputs[1]).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Row 2: Parameter name is required')).toBeInTheDocument()
    expect(screen.getByText('Enter a parameter name for row 2')).toBeInTheDocument()
    expect(row2Value).toHaveValue('42')

    const deleteButtons = screen.getAllByRole('button', { name: 'common.delete' })
    await user.click(deleteButtons[0])
    expect(screen.getByText('Row 1: Parameter name is required')).toBeInTheDocument()
    expect(screen.getByText('Enter a parameter name for row 1')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'library.config.basic.custom_params_value' })).toHaveValue('42')
  })

  it('does not overwrite existing custom parameters when their name is cleared or whitespace-only', async () => {
    const user = userEvent.setup()
    const initial: Model = {
      ...modelWithFullPricing,
      customParameters: [{ name: 'temperature', type: 'number', value: 0.7 }]
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={initial} />)

    const nameInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const valueInput = screen.getByRole('spinbutton', { name: 'library.config.basic.custom_params_value: temperature' })
    await user.clear(nameInput)
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Row 1: Parameter name is required')).toBeInTheDocument()
    expect(valueInput).toHaveValue('0.7')

    await user.type(nameInput, '   ')
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(valueInput).toHaveValue('0.7')
  })

  it('blocks invalid json on save and permits valid json, undefined sentinel, and empty string', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'library.config.basic.custom_params_add' }))
    const nameInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const rowCard = nameInput.closest<HTMLElement>('div.rounded-xs')!
    await user.type(nameInput, 'extra_body')
    await user.click(within(rowCard).getByRole('button', { name: 'currency-json' }))

    const textarea = within(rowCard).getByRole('textbox', {
      name: 'library.config.basic.custom_params_value: extra_body'
    })
    fireEvent.change(textarea, { target: { value: '{invalid' } })
    expect(textarea).toHaveAttribute('aria-invalid', 'true')
    const jsonErrorId = textarea.getAttribute('aria-describedby')
    expect(jsonErrorId).toBeTruthy()
    expect(document.getElementById(jsonErrorId!)).toHaveTextContent('library.config.basic.json_invalid')

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(screen.getByText('Fix invalid JSON in row 1')).toBeInTheDocument()

    fireEvent.change(textarea, { target: { value: '{"a":1}' } })
    expect(textarea).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'claude-4-sonnet', {
        customParameters: [{ name: 'extra_body', type: 'json', value: '{"a":1}' }]
      })
    )

    fireEvent.change(textarea, { target: { value: 'undefined' } })
    expect(textarea).toHaveAttribute('aria-invalid', 'false')
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'claude-4-sonnet', {
        customParameters: [{ name: 'extra_body', type: 'json', value: 'undefined' }]
      })
    )

    fireEvent.change(textarea, { target: { value: '' } })
    expect(textarea).toHaveAttribute('aria-invalid', 'false')
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'claude-4-sonnet', {
        customParameters: [{ name: 'extra_body', type: 'json', value: '' }]
      })
    )
  })

  it('saves string, number, boolean, and json custom parameters and updates existing values', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />
    )

    const addButton = screen.getByRole('button', { name: 'library.config.basic.custom_params_add' })
    await user.click(addButton)
    await user.click(addButton)
    await user.click(addButton)
    await user.click(addButton)

    const nameInputs = screen.getAllByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    const rowCards = nameInputs.map((input) => input.closest<HTMLElement>('div.rounded-xs')!)

    await user.type(nameInputs[0], 'temperature')
    await user.type(
      within(rowCards[0]).getByRole('textbox', { name: 'library.config.basic.custom_params_value: temperature' }),
      '0.7'
    )

    await user.type(nameInputs[1], 'max_tokens')
    await user.click(within(rowCards[1]).getByRole('button', { name: 'currency-number' }))
    const numberInput = within(rowCards[1]).getByRole('spinbutton', {
      name: 'library.config.basic.custom_params_value: max_tokens'
    })
    await user.clear(numberInput)
    await user.type(numberInput, '2048')

    await user.type(nameInputs[2], 'enable_thinking')
    await user.click(within(rowCards[2]).getByRole('button', { name: 'currency-boolean' }))
    await user.click(within(rowCards[2]).getByRole('button', { name: 'currency-true' }))

    await user.type(nameInputs[3], 'extra_body')
    await user.click(within(rowCards[3]).getByRole('button', { name: 'currency-json' }))
    fireEvent.change(
      within(rowCards[3]).getByRole('textbox', { name: 'library.config.basic.custom_params_value: extra_body' }),
      { target: { value: '{"a":1}' } }
    )

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'claude-4-sonnet', {
        customParameters: [
          { name: 'temperature', type: 'string', value: '0.7' },
          { name: 'max_tokens', type: 'number', value: 2048 },
          { name: 'enable_thinking', type: 'boolean', value: true },
          { name: 'extra_body', type: 'json', value: '{"a":1}' }
        ]
      })
    )

    const existing: Model = {
      ...modelWithFullPricing,
      id: 'openai::model-edit',
      customParameters: [{ name: 'temperature', type: 'number', value: 0.7 }]
    }
    rerender(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={existing} />)
    const existingInput = screen.getByRole('spinbutton', {
      name: 'library.config.basic.custom_params_value: temperature'
    })
    await user.clear(existingInput)
    await user.type(existingInput, '0.8')
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() =>
      expect(updateModelMock).toHaveBeenLastCalledWith('openai', 'model-edit', {
        customParameters: [{ name: 'temperature', type: 'number', value: 0.8 }]
      })
    )
  })

  it('preserves draft rows and reports toast error when saving custom parameters fails', async () => {
    const user = userEvent.setup()
    updateModelMock.mockRejectedValueOnce(new Error('save failed'))
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'library.config.basic.custom_params_add' }))
    const nameInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_name' })
    await user.type(nameInput, 'temperature')
    const valueInput = screen.getByRole('textbox', { name: 'library.config.basic.custom_params_value: temperature' })
    await user.type(valueInput, '0.7')

    await user.click(screen.getByRole('button', { name: 'common.save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('common.error'))
    expect(nameInput).toHaveValue('temperature')
    expect(valueInput).toHaveValue('0.7')
    expect(screen.getByRole('button', { name: 'common.save' })).toBeInTheDocument()
  })

  it('saves a default reasoning tier through the existing autosave path', async () => {
    const user = userEvent.setup()
    const model: Model = {
      ...modelWithFullPricing,
      reasoning: { selectableEfforts: ['none', 'auto', 'low', 'medium', 'high'], defaultEffort: 'medium' }
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'currency-high' }))
    await waitFor(() =>
      expect(updateModelMock.mock.lastCall?.[2]).toMatchObject({ reasoning: { defaultEffort: 'high' } })
    )
    expect(screen.queryByRole('button', { name: 'currency-none' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'currency-auto' })).not.toBeInTheDocument()
  })

  it.each([undefined, { selectableEfforts: [] }, { selectableEfforts: ['none', 'auto'] }])(
    'hides reasoning when no real tier is exposed (%j)',
    (reasoning) => {
      render(
        <EditModelDrawer
          providerId="openai"
          open
          onClose={vi.fn()}
          model={{ ...modelWithFullPricing, reasoning: reasoning as Model['reasoning'] }}
        />
      )
      expect(screen.queryByLabelText('settings.models.edit.default_reasoning_effort')).not.toBeInTheDocument()
    }
  )

  it('retries the same token price after a rejected save', async () => {
    const user = userEvent.setup()
    updateModelMock.mockRejectedValueOnce(new Error('save failed'))
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)
    const input = screen.getByLabelText('models.price.input')
    await user.clear(input)
    await user.type(input, '2')
    await user.tab()
    await user.click(input)
    await user.tab()
    expect(updateModelMock.mock.calls.map(([, , patch]) => patch.pricing.input.perMillionTokens)).toEqual([2, 2])
  })

  it('keeps an unset token rate unknown on underflow and saves an explicit zero', async () => {
    const user = userEvent.setup()
    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={{ ...modelWithFullPricing, pricing: undefined }}
      />
    )
    const input = screen.getByLabelText('models.price.input')
    const output = screen.getByLabelText('models.price.output')

    await user.click(input)
    await user.tab()
    expect(updateModelMock).not.toHaveBeenCalled()

    await user.type(input, '-1e-324')
    await user.tab()
    expect(updateModelMock).not.toHaveBeenCalled()
    expect(input).toHaveValue('')

    await user.type(input, '2')
    await user.tab()
    expect(updateModelMock.mock.lastCall?.[2].pricing).toMatchObject({
      input: { perMillionTokens: 2 },
      output: { perMillionTokens: null }
    })
    await user.type(output, '0')
    await user.tab()
    expect(updateModelMock.mock.lastCall?.[2].pricing.output.perMillionTokens).toBe(0)
    await user.clear(output)
    await user.tab()
    expect(updateModelMock.mock.lastCall?.[2].pricing.output.perMillionTokens).toBeNull()
  })

  it('saves an image rate without inventing token prices and retains it when editing tokens', async () => {
    const user = userEvent.setup()
    const model = { ...modelWithFullPricing, pricing: undefined }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    await user.click(screen.getByRole('button', { name: 'currency-image' }))
    await user.type(screen.getByLabelText('models.price.per_image'), '0.04')
    await user.tab()

    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual({
        input: { perMillionTokens: null, currency: CURRENCY.USD },
        output: { perMillionTokens: null, currency: CURRENCY.USD },
        perImage: { price: 0.04, unit: 'image' }
      })
    })

    await user.click(screen.getByRole('button', { name: 'currency-token' }))
    await user.clear(screen.getByLabelText('models.price.input'))
    await user.type(screen.getByLabelText('models.price.input'), '2')
    await user.tab()
    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.[2].pricing).toMatchObject({
        input: { perMillionTokens: 2, currency: CURRENCY.USD },
        perImage: { price: 0.04, unit: 'image' }
      })
    })
  })

  it('shows effective inherited Vision and saves its removal on the first click', async () => {
    const user = userEvent.setup()
    const model = {
      ...makePricingModel(),
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE]
    } as Model
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    const vision = screen.getByRole('button', { name: 'models.type.vision' })
    expect(vision).toHaveAttribute('aria-pressed', 'true')

    await user.click(vision)

    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.[2].inputModalities).toEqual([MODALITY.TEXT])
    })
    expect(vision).toHaveAttribute('aria-pressed', 'false')
  })

  describe.each([
    ['vision', MODALITY.IMAGE, MODEL_CAPABILITY.IMAGE_RECOGNITION, isVisionModel],
    ['audio', MODALITY.AUDIO, MODEL_CAPABILITY.AUDIO_RECOGNITION, isAudioModel],
    ['video', MODALITY.VIDEO, MODEL_CAPABILITY.VIDEO_RECOGNITION, isVideoModel]
  ] as const)('%s effective recognition', (label, modality, capability, isEnabled) => {
    it.each([{ inputs: [] }, { inputs: [MODALITY.TEXT] }])(
      'keeps an explicit $inputs list consistent with runtime across edits',
      async ({ inputs }) => {
        const user = userEvent.setup()
        updateModelMock.mockResolvedValue(undefined)
        const model = {
          ...makePricingModel(),
          capabilities: [capability],
          inputModalities: inputs
        } as Model
        render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
        const control = screen.getByRole('button', { name: `models.type.${label}` })
        expect(isEnabled(model)).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', String(isEnabled(model)))

        await user.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const unrelatedPatch = updateModelMock.mock.lastCall?.[2]
        expect(unrelatedPatch).not.toHaveProperty('inputModalities')
        expect(unrelatedPatch.capabilities).toContain(capability)
        expect(isEnabled({ ...model, ...unrelatedPatch })).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', 'true')

        updateModelMock.mockClear()
        await user.click(control)
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const offPatch = updateModelMock.mock.lastCall?.[2]
        expect(offPatch.inputModalities).toEqual(inputs)
        expect(offPatch.capabilities).not.toContain(capability)
        expect(isEnabled({ ...model, ...offPatch })).toBe(false)
        expect(control).toHaveAttribute('aria-pressed', 'false')

        updateModelMock.mockClear()
        await user.click(control)
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const onPatch = updateModelMock.mock.lastCall?.[2]
        expect(onPatch.inputModalities).toContain(modality)
        expect(isEnabled({ ...model, ...onPatch })).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', 'true')
      }
    )
  })

  describe.each([
    ['vision', MODALITY.IMAGE, MODEL_CAPABILITY.IMAGE_RECOGNITION, isVisionModel],
    ['audio', MODALITY.AUDIO, MODEL_CAPABILITY.AUDIO_RECOGNITION, isAudioModel],
    ['video', MODALITY.VIDEO, MODEL_CAPABILITY.VIDEO_RECOGNITION, isVideoModel]
  ] as const)('%s inherited preset recognition', (label, modality, capability, isEnabled) => {
    it.each([
      { providerId: 'custom-openai', presetProviderId: 'openai' },
      { providerId: 'custom-new-api', presetProviderId: 'new-api' }
    ])(
      'keeps inherited support consistent for $presetProviderId across edits',
      async ({ providerId, presetProviderId }) => {
        const inputs = [MODALITY.TEXT, modality]
        useProviderMock.mockReturnValue({ provider: { id: providerId, presetProviderId, name: presetProviderId } })
        const user = userEvent.setup()
        updateModelMock.mockResolvedValue(undefined)
        const model = {
          ...makePricingModel(),
          id: `${providerId}::claude-4-sonnet`,
          providerId,
          capabilities: [capability],
          inputModalities: inputs
        } as Model
        render(<EditModelDrawer providerId={providerId} open onClose={vi.fn()} model={model} />)
        const control = screen.getByRole('button', { name: `models.type.${label}` })
        expect(isEnabled(model)).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', String(isEnabled(model)))

        await user.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const unrelatedPatch = updateModelMock.mock.lastCall?.[2]
        expect(unrelatedPatch).not.toHaveProperty('inputModalities')
        expect(unrelatedPatch.capabilities).toContain(capability)
        expect(isEnabled({ ...model, ...unrelatedPatch })).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', 'true')

        updateModelMock.mockClear()
        await user.click(control)
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const offPatch = updateModelMock.mock.lastCall?.[2]
        expect(offPatch.inputModalities).toEqual([MODALITY.TEXT])
        expect(offPatch.capabilities).not.toContain(capability)
        expect(isEnabled({ ...model, ...offPatch })).toBe(false)
        expect(control).toHaveAttribute('aria-pressed', 'false')

        updateModelMock.mockClear()
        await user.click(control)
        await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
        const onPatch = updateModelMock.mock.lastCall?.[2]
        expect(onPatch.inputModalities).toContain(modality)
        expect(isEnabled({ ...model, ...onPatch })).toBe(true)
        expect(control).toHaveAttribute('aria-pressed', 'true')
      }
    )
  })

  it('persists Vision off after enabling and saving it in the same drawer', async () => {
    const user = userEvent.setup()
    updateModelMock.mockResolvedValue(undefined)
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makePricingModel()} />)
    const vision = screen.getByRole('button', { name: 'models.type.vision' })
    await user.click(vision)
    await waitFor(() => expect(updateModelMock.mock.lastCall?.[2].inputModalities).toContain(MODALITY.IMAGE))
    await user.click(vision)
    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.[2].inputModalities).toBeDefined()
      expect(updateModelMock.mock.lastCall?.[2].inputModalities).not.toContain(MODALITY.IMAGE)
    })
  })

  it('preserves inherited Vision when only the chat protocol changes', async () => {
    const user = userEvent.setup()
    updateModelMock.mockResolvedValue(undefined)
    useProviderMock.mockReturnValue({
      provider: {
        id: 'custom-provider',
        name: 'Custom',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_RESPONSES]: {} }
      }
    })
    const model = {
      ...makePricingModel(),
      providerId: 'custom-provider',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE],

      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    } as Model
    render(<EditModelDrawer providerId="custom-provider" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'currency-openai-responses' }))
    await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
    expect(updateModelMock.mock.lastCall?.[2]).not.toHaveProperty('inputModalities')
    expect(updateModelMock.mock.lastCall?.[2].capabilities).toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
  })

  it('preserves inherited Vision when only Reasoning is changed', async () => {
    const user = userEvent.setup()
    const model = {
      ...makePricingModel(),
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      inputModalities: [MODALITY.TEXT, MODALITY.IMAGE]
    } as Model
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    expect(screen.getByRole('button', { name: 'models.type.vision' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
    await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
    const patch = updateModelMock.mock.lastCall?.[2]
    expect(patch.capabilities).toEqual(
      expect.arrayContaining([MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING])
    )
    expect(patch).not.toHaveProperty('inputModalities')
  })

  it('keeps a migrated saved Vision choice selected and effective during unrelated edits', async () => {
    const user = userEvent.setup()
    const model = {
      ...makePricingModel(),
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      inputModalities: undefined
    } as Model
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    expect(screen.getByRole('button', { name: 'models.type.vision' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'models.type.reasoning' }))
    await waitFor(() => expect(updateModelMock).toHaveBeenCalled())
    const patch = updateModelMock.mock.lastCall?.[2]
    expect(patch.capabilities).toEqual(
      expect.arrayContaining([MODEL_CAPABILITY.IMAGE_RECOGNITION, MODEL_CAPABILITY.REASONING])
    )
    expect(patch).not.toHaveProperty('inputModalities')
    await user.click(screen.getByRole('button', { name: 'models.type.vision' }))
    await waitFor(() => expect(updateModelMock.mock.lastCall?.[2].inputModalities).toBeDefined())
    expect(updateModelMock.mock.lastCall?.[2].inputModalities).not.toContain(MODALITY.IMAGE)
    expect(updateModelMock.mock.lastCall?.[2].capabilities).not.toContain(MODEL_CAPABILITY.IMAGE_RECOGNITION)
  })

  it.each([
    { scenario: 'new', initial: undefined, value: '0.08', expected: 0.08 },
    { scenario: 'updated', initial: 0.02, value: '0.08', expected: 0.08 },
    { scenario: 'free', initial: 0.02, value: '0', expected: 0 },
    { scenario: 'cleared', initial: 0.02, value: '', expected: undefined }
  ])('retains the $scenario image rate across More settings remounts', async ({ initial, value, expected }) => {
    const user = userEvent.setup()
    const model = makePricingModel()
    if (initial !== undefined) model.pricing!.perImage = { price: initial, unit: 'image' }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    await user.click(screen.getByRole('button', { name: 'currency-image' }))
    const imagePrice = screen.getByLabelText('models.price.per_image')
    await user.clear(imagePrice)
    if (value) await user.type(imagePrice, value)
    await user.tab()
    await waitFor(() => expect(updateModelMock.mock.lastCall?.[2].pricing.perImage?.price).toBe(expected))

    await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    expect(screen.queryByLabelText('models.price.per_image')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'settings.moresetting.label' }))
    await user.click(screen.getByRole('button', { name: 'currency-token' }))
    await user.clear(screen.getByLabelText('models.price.input'))
    await user.type(screen.getByLabelText('models.price.input'), '4')
    await user.tab()

    await waitFor(() => {
      const saved = updateModelMock.mock.lastCall?.[2].pricing
      expect(saved?.input.perMillionTokens).toBe(4)
      expect(saved?.perImage).toEqual(expected === undefined ? undefined : { price: expected, unit: 'image' })
    })
  })

  it('resets the retained price when selecting a different model', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makePricingModel()} />
    )
    await user.click(screen.getByRole('button', { name: 'currency-image' }))
    await user.type(screen.getByLabelText('models.price.per_image'), '0.08')
    await user.tab()
    const nextModel = { ...makePricingModel(), id: 'openai::second-model' as Model['id'] }
    rerender(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={nextModel} />)
    expect(screen.getByLabelText('models.price.input')).toHaveValue('3')
    await user.clear(screen.getByLabelText('models.price.input'))
    await user.type(screen.getByLabelText('models.price.input'), '4')
    await user.tab()
    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.slice(0, 2)).toEqual(['openai', 'second-model'])
      expect(updateModelMock.mock.lastCall?.[2].pricing).not.toHaveProperty('perImage')
    })
  })

  it('preserves token drafts and stored rates while saving and reopening an image price', async () => {
    const user = userEvent.setup()
    const model = makeTieredPricingModel()
    const { unmount } = render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    expect(screen.getByLabelText('models.price.per_image')).toHaveValue('0.04')
    await user.click(screen.getByRole('button', { name: 'currency-token' }))
    await user.clear(screen.getByLabelText(/models\.price\.min_input_tokens/))
    await user.type(screen.getByLabelText(/models\.price\.min_input_tokens/), '0')
    await user.click(screen.getByRole('button', { name: 'currency-image' }))
    await user.clear(screen.getByLabelText('models.price.per_image'))
    await user.type(screen.getByLabelText('models.price.per_image'), '0.08')
    await user.tab()
    await waitFor(() => {
      expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual({
        ...model.pricing,
        perImage: { price: 0.08, unit: 'image' }
      })
    })
    const savedPricing = updateModelMock.mock.lastCall?.[2].pricing
    await user.click(screen.getByRole('button', { name: 'currency-token' }))
    expect(screen.getByLabelText(/models\.price\.min_input_tokens/)).toHaveValue('0')
    unmount()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={{ ...model, pricing: savedPricing }} />)
    expect(screen.getByLabelText('models.price.per_image')).toHaveValue('0.08')
  })

  it('rejects negative image prices and distinguishes free images from an unset rate', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    const field = screen.getByLabelText('models.price.per_image')
    await user.clear(field)
    await user.type(field, '-1')
    await user.tab()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_price')
    expect(updateModelMock).not.toHaveBeenCalled()
    await user.clear(field)
    await user.type(field, '0')
    await user.tab()
    await waitFor(() =>
      expect(updateModelMock.mock.lastCall?.[2].pricing.perImage).toEqual({ price: 0, unit: 'image' })
    )
    await user.clear(field)
    await user.tab()
    await waitFor(() => expect(updateModelMock.mock.lastCall?.[2].pricing).not.toHaveProperty('perImage'))
    expect(field).toHaveValue('')
  })

  it('keeps pixel prices when changing currency until an image rate is explicitly entered', async () => {
    const user = userEvent.setup()
    const model = makeTieredPricingModel()
    model.pricing!.perImage = { price: 0.000001, unit: 'pixel' }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'currency-image' }))
    const field = screen.getByLabelText('models.price.per_image')
    expect(field).toHaveValue('')
    await user.click(field)
    await user.tab()
    expect(updateModelMock).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'currency-¥' }))
    await waitFor(() =>
      expect(updateModelMock.mock.lastCall?.[2].pricing).toMatchObject({
        perImage: { price: 0.000001, unit: 'pixel' },
        input: { perMillionTokens: 3, currency: CURRENCY.CNY },
        inputTokenTiers: [{ minInputTokens: 100_000, output: { perMillionTokens: 12, currency: CURRENCY.CNY } }]
      })
    )
    await user.type(field, '0.05')
    await user.tab()
    await waitFor(() =>
      expect(updateModelMock.mock.lastCall?.[2].pricing.perImage).toEqual({ price: 0.05, unit: 'image' })
    )
  })

  it.each(['NaN', 'Infinity', '-0.01'])('rejects invalid image rate %s without changing stored prices', (value) => {
    const pricing = makeTieredPricingModel().pricing
    expect(buildModelImagePricing(pricing, '$', value)).toEqual({ error: 'invalidPrice' })
    expect(pricing?.perImage).toEqual({ price: 0.04, unit: 'image' })
  })

  it('autosaves the settled positive minimum instead of an invalid zero', async () => {
    const user = userEvent.setup()
    const model = {
      ...makePricingModel(),
      contextWindow: 128_000,
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    const contextWindow = screen.getByLabelText('settings.models.add.context_window.label')
    expect(contextWindow).toHaveValue('128000')

    await user.clear(contextWindow)
    await user.type(contextWindow, '0')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2]).toEqual(expect.objectContaining({ contextWindow: 1 }))
    expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('maxInputTokens')
    expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('maxOutputTokens')
  })

  it('maps a cleared token limit to null without changing the other numeric limits', async () => {
    const user = userEvent.setup()
    const model = {
      ...makePricingModel(),
      contextWindow: 128_000,
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    const maxOutputTokens = screen.getByLabelText('settings.models.add.max_output_tokens.label')
    await user.clear(maxOutputTokens)
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        maxOutputTokens: null
      })
    )
    expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('contextWindow')
    expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('maxInputTokens')
  })

  it('keeps every pricing tier untouched when an unrelated field is edited', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)

    const modelName = screen.getByLabelText('settings.models.add.model_name.label')
    await user.clear(modelName)
    await user.type(modelName, 'Claude 4 Sonnet Renamed')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2]).toEqual(expect.objectContaining({ name: 'Claude 4 Sonnet Renamed' }))
    expect(updateModelMock.mock.calls[0][2]).not.toHaveProperty('pricing')
  })

  it('keeps a queued pricing save when a later unrelated field is edited', async () => {
    const user = userEvent.setup()
    let resolveFirstSave!: () => void
    updateModelMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstSave = resolve
          })
      )
      .mockResolvedValue(undefined)
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const modelName = screen.getByLabelText('settings.models.add.model_name.label')
    await user.clear(modelName)
    await user.type(modelName, 'Claude 4 Sonnet Renamed')
    await user.tab()
    await user.click(screen.getByLabelText('currency-¥'))
    await user.click(screen.getByRole('switch', { name: 'settings.models.add.supported_text_delta.label' }))

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    resolveFirstSave()

    await waitFor(() => expect(updateModelMock).toHaveBeenCalledTimes(2))
    expect(updateModelMock.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        supportsStreaming: false,
        pricing: expect.objectContaining({
          input: { perMillionTokens: 3, currency: CURRENCY.CNY },
          inputTokenTiers: expect.arrayContaining([
            expect.objectContaining({ input: { perMillionTokens: 2.5, currency: CURRENCY.CNY } })
          ])
        })
      })
    )
  })

  it('rejects non-numeric characters and a second decimal point in price inputs', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const cacheReadPrice = screen.getByLabelText('models.price.cache_read')
    await user.clear(cacheReadPrice)
    await user.type(cacheReadPrice, '1a.2.5')

    expect(cacheReadPrice).toHaveValue('1.25')
  })

  it('keeps a tier boundary an integer', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const minInputTokens = screen.getByLabelText(/models\.price\.min_input_tokens/)
    await user.clear(minInputTokens)
    await user.type(minInputTokens, '12a.8')
    expect(minInputTokens).toHaveValue('12.8')

    await user.tab()

    expect(minInputTokens).toHaveValue('12')
  })

  // The drawer passes the committed value straight through, because its own state
  // has not re-rendered yet — so what reaches the patch is the settled number, not
  // the text that was typed.
  it('saves the settled context window rather than what was typed', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)

    const field = screen.getByLabelText('settings.models.add.context_window.label')
    await user.clear(field)
    await user.type(field, '3.9')
    await user.tab()

    expect(field).toHaveValue('3')
    await waitFor(() => {
      expect(updateModelMock.mock.calls[0][2]).toEqual(expect.objectContaining({ contextWindow: 3 }))
    })
  })

  it('reports a zero tier boundary instead of raising it to the nearest legal value', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const minInputTokens = screen.getByLabelText(/models\.price\.min_input_tokens/)
    await user.clear(minInputTokens)
    await user.type(minInputTokens, '0')
    await user.tab()

    expect(minInputTokens).toHaveValue('0')
    expect(minInputTokens).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens')
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('stops token price stepping at zero without reporting an invalid rate on blur', async () => {
    const user = userEvent.setup()
    const model = {
      ...modelWithFullPricing,
      pricing: {
        input: { perMillionTokens: 0, currency: CURRENCY.USD },
        output: { perMillionTokens: 2, currency: CURRENCY.USD }
      }
    }
    render(<EditModelDrawer providerId="openai" model={model} open onClose={vi.fn()} />)
    const input = screen.getByRole('spinbutton', { name: 'models.price.input' })

    await user.click(input)
    await user.keyboard('{ArrowUp}')
    expect(input).toHaveValue('1')
    await user.keyboard('{ArrowDown}{ArrowDown}')
    await user.tab()

    expect(input).toHaveValue('0')
    expect(input).toHaveAttribute('aria-valuemin', '0')
    expect(input).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the saved token rate when an arrow is pressed on an incomplete draft', async () => {
    const user = userEvent.setup()
    const model = {
      ...modelWithFullPricing,
      pricing: {
        input: { perMillionTokens: 2.75, currency: CURRENCY.USD },
        output: { perMillionTokens: 2, currency: CURRENCY.USD }
      }
    }
    render(<EditModelDrawer providerId="openai" model={model} open onClose={vi.fn()} />)
    const input = screen.getByRole('spinbutton', { name: 'models.price.input' })

    await user.click(input)
    await user.clear(input)
    await user.type(input, '1e-')
    await user.keyboard('{ArrowDown}')
    await user.tab()

    expect(input).toHaveValue('2.75')
    expect(input).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('rejects a negative unknown input price but saves explicit zero and clearing', async () => {
    const user = userEvent.setup()
    const model = {
      ...modelWithFullPricing,
      pricing: {
        input: { perMillionTokens: null, currency: CURRENCY.USD },
        output: { perMillionTokens: 2, currency: CURRENCY.USD }
      }
    }
    const props = { providerId: 'openai', model, onClose: vi.fn() }
    const { rerender } = render(<EditModelDrawer {...props} open />)
    const input = screen.getByLabelText('models.price.input')
    expect(input).toHaveValue('')
    expect(input).toHaveAttribute('placeholder', 'common.unknown')

    await user.type(input, '-0.1')
    await user.tab()

    expect.soft(input).toHaveValue('-0.1')
    expect.soft(updateModelMock).not.toHaveBeenCalled()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_price')
    expect(input).toHaveAccessibleDescription('models.price.validation_price')

    rerender(<EditModelDrawer {...props} open={false} />)
    rerender(<EditModelDrawer {...props} open />)
    const reopened = screen.getByLabelText('models.price.input')
    expect(reopened).toHaveValue('')
    expect(reopened).toHaveAttribute('placeholder', 'common.unknown')
    expect(screen.getByLabelText('models.price.output')).toHaveValue('2')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await user.type(reopened, '0')
    await user.tab()
    expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual({
      input: { perMillionTokens: 0, currency: CURRENCY.USD },
      output: model.pricing.output
    })

    await user.clear(reopened)
    await user.tab()
    expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual(model.pricing)
  })

  it.each(['input', 'output', 'cache_read', 'cache_write'])('rejects a negative saved tier %s price', async (field) => {
    const user = userEvent.setup()
    const model = makePricingModel({
      inputTokenTiers: [
        {
          minInputTokens: 100_000,
          input: { perMillionTokens: 2.5, currency: CURRENCY.USD },
          output: { perMillionTokens: 12, currency: CURRENCY.USD }
        }
      ]
    })
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    const price = screen.getByLabelText(`models.price.${field}, tier 2`)
    await user.clear(price)
    await user.type(price, '-0.1')
    if (field === 'output') {
      await user.keyboard('{Enter}')
    } else {
      await user.tab()
    }

    expect(price).toHaveAttribute('aria-invalid', 'true')
    expect(price).toHaveAccessibleDescription('models.price.validation_price')
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('preserves explicit zero cache rates and unedited pricing fields when a price is saved', async () => {
    const user = userEvent.setup()
    const model = makeTieredPricingModel()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const cacheReadPrice = screen.getByLabelText('models.price.cache_read')
    await user.clear(cacheReadPrice)
    await user.type(cacheReadPrice, '0')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 3, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.USD },
      inputTokenTiers: model.pricing?.inputTokenTiers,
      perImage: { price: 0.04, unit: 'image' },
      perMinute: { price: 0.2 }
    })
  })

  it('keeps blank cache prices absent when another price is saved', async () => {
    const user = userEvent.setup()
    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={makePricingModel({ cacheWritePrice: null, includeHiddenRates: true })}
      />
    )
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    const inputPrice = screen.getByLabelText('models.price.input')
    await user.clear(inputPrice)
    await user.type(inputPrice, '4')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 4, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      perImage: { price: 0.04, unit: 'image' },
      perMinute: { price: 0.2 }
    })
  })

  it('keeps the unknown output rate when explicitly setting a zero input rate', async () => {
    const user = userEvent.setup()
    const model = {
      ...modelWithFullPricing,
      pricing: {
        input: { perMillionTokens: null, currency: CURRENCY.USD },
        output: { perMillionTokens: null, currency: CURRENCY.USD }
      }
    }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    expect(screen.getByLabelText('models.price.input')).toHaveValue('')
    expect(screen.getByLabelText('models.price.output')).toHaveValue('')
    await user.type(screen.getByLabelText('models.price.input'), '0')
    await user.tab()

    expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual({
      input: { perMillionTokens: 0, currency: CURRENCY.USD },
      output: { perMillionTokens: null, currency: CURRENCY.USD }
    })
  })

  it('moves every pricing tier to the newly selected currency', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)

    await user.click(screen.getByLabelText('currency-¥'))

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 3, currency: CURRENCY.CNY },
      output: { perMillionTokens: 15, currency: CURRENCY.CNY },
      cacheRead: { perMillionTokens: 0.3, currency: CURRENCY.CNY },
      cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.CNY },
      inputTokenTiers: [
        {
          minInputTokens: 100_000,
          input: { perMillionTokens: 2.5, currency: CURRENCY.CNY },
          output: { perMillionTokens: 12, currency: CURRENCY.CNY },
          cacheRead: { perMillionTokens: 0.2, currency: CURRENCY.CNY },
          cacheWrite: { perMillionTokens: 0, currency: CURRENCY.CNY }
        }
      ],
      perImage: { price: 0.04, unit: 'image' },
      perMinute: { price: 0.2 }
    })
  })

  it('waits for a valid inclusive boundary before saving a new tier', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    expect(updateModelMock).not.toHaveBeenCalled()

    await user.type(screen.getByLabelText('models.price.min_input_tokens, tier 2'), '100000')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 3, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0.3, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.USD },
      inputTokenTiers: [
        {
          minInputTokens: 100_000,
          input: { perMillionTokens: 3, currency: CURRENCY.USD },
          output: { perMillionTokens: 15, currency: CURRENCY.USD },
          cacheRead: { perMillionTokens: 0.3, currency: CURRENCY.USD },
          cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.USD }
        }
      ]
    })
  })

  it('keeps the saved currency until an invalid new tier is corrected and the currency is selected again', async () => {
    const user = userEvent.setup()
    const model = { ...modelWithFullPricing, pricing: undefined }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    const price = screen.getByLabelText('models.price.input, tier 2')
    await user.type(price, '-0.25')
    await user.tab()

    expect.soft(updateModelMock).not.toHaveBeenCalled()
    expect(price).toHaveAttribute('aria-invalid', 'true')
    expect(price).toHaveAccessibleDescription('models.price.validation_price')

    await user.click(screen.getByLabelText('currency-¥'))
    const currency = screen.getByLabelText('models.price.currency')
    expect(updateModelMock).not.toHaveBeenCalled()
    expect.soft(currency).toHaveTextContent('$')
    expect.soft(screen.queryAllByText('$ / models.price.million_tokens')).toHaveLength(8)
    expect.soft(currency).toHaveAttribute('aria-invalid', 'true')
    expect(currency).toHaveAccessibleDescription('models.price.currency_save_blocked')
    // Destructive action text falls below 4.5:1 on the dark pricing surface.
    const warning = screen.getByText('models.price.currency_save_blocked')
    expect(warning).toHaveRole('alert')
    expect(warning).toHaveClass('text-error')
    expect(warning).not.toHaveClass('text-destructive')
    expect(price).toHaveAccessibleDescription('models.price.validation_price')

    await user.clear(price)
    await user.type(price, '1.5')
    await user.type(screen.getByLabelText('models.price.min_input_tokens, tier 2'), '100000')
    await user.tab()

    expect(updateModelMock.mock.lastCall?.[2].pricing.inputTokenTiers).toMatchObject([
      { minInputTokens: 100_000, input: { perMillionTokens: 1.5, currency: CURRENCY.USD } }
    ])
    expect(currency).toHaveAttribute('aria-invalid', 'false')
    expect(currency).not.toHaveAccessibleDescription()
    await user.click(screen.getByLabelText('currency-¥'))
    expect(updateModelMock.mock.lastCall?.[2].pricing.inputTokenTiers[0].input.currency).toBe(CURRENCY.CNY)
    expect(currency).toHaveTextContent('¥')
    expect(screen.getAllByText('¥ / models.price.million_tokens')).toHaveLength(8)
  })

  it('keeps a negative price error on its own tier when an earlier tier is removed', async () => {
    const user = userEvent.setup()
    render(
      <EditModelDrawer
        providerId="openai"
        open
        onClose={vi.fn()}
        model={{ ...makePricingModel(), pricing: basePricing }}
      />
    )
    const add = screen.getByRole('button', { name: 'models.price.add_tier' })
    await user.click(add)
    await user.click(add)
    await user.click(add)
    const input = (index: number) => screen.getByLabelText(`models.price.input, tier ${index}`)
    await user.clear(input(3))
    await user.type(input(3), '-0.25')
    await user.tab()

    expect(input(2)).toHaveAttribute('aria-invalid', 'false')
    expect(input(3)).toHaveAttribute('aria-invalid', 'true')
    expect(input(3)).toHaveAccessibleDescription('models.price.validation_price')
    expect(input(4)).toHaveAttribute('aria-invalid', 'false')

    await user.click(screen.getByRole('button', { name: 'Remove pricing tier 2' }))
    expect(screen.getByLabelText('models.price.input')).toHaveAttribute('aria-invalid', 'false')
    expect(input(2)).toHaveValue('-0.25')
    expect(input(2)).toHaveAttribute('aria-invalid', 'true')
    expect(input(2)).toHaveAccessibleDescription('models.price.validation_price')
    expect(input(3)).toHaveAttribute('aria-invalid', 'false')
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('keeps a saved unknown-rate tier when its threshold is cleared, blocks currency commits, reloads it, and preserves unestimable usage pricing', async () => {
    const user = userEvent.setup()
    const model = { ...makePricingModel(), pricing: basePricing }
    const view = render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    await user.clear(screen.getByLabelText('models.price.input, tier 2'))
    await user.clear(screen.getByLabelText('models.price.output, tier 2'))
    const threshold = screen.getByLabelText('models.price.min_input_tokens, tier 2')
    await user.type(threshold, '1000')
    await user.tab()

    const savedPricing = updateModelMock.mock.lastCall?.[2].pricing
    expect.soft(updateModelMock).toHaveBeenCalledTimes(1)
    expect(savedPricing).toEqual(unknownTierPricing)

    await user.clear(threshold)
    await user.tab()
    expect(threshold).toHaveValue('')
    expect.soft(updateModelMock).toHaveBeenCalledTimes(1)
    expect(threshold).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens')

    await user.click(screen.getByLabelText('currency-¥'))
    expect(threshold).toHaveAccessibleDescription('models.price.validation_min_input_tokens')
    expect(screen.getByLabelText('models.price.currency')).toHaveAccessibleDescription(
      'models.price.currency_save_blocked'
    )
    expect(updateModelMock).toHaveBeenCalledTimes(1)

    view.unmount()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={{ ...model, pricing: savedPricing }} />)
    const reloadedThreshold = screen.getByLabelText('models.price.min_input_tokens, tier 2')
    expect(reloadedThreshold).toHaveValue('1000')
    expect(screen.getByLabelText('models.price.input, tier 2')).toHaveValue('')
    expect(screen.getByLabelText('models.price.output, tier 2')).toHaveValue('')

    const snapshot = createAiUsagePricingSnapshot(savedPricing)!
    expect(snapshot.inputTokenTiers).toStrictEqual([{ minInputTokens: 1000 }])
    expect(computeLanguageCost({ inputTokens: 500, outputTokens: 200 }, snapshot)?.cost).toBe(0.002)
    expect(computeLanguageCost({ inputTokens: 1000, outputTokens: 200 }, snapshot)).toBeUndefined()

    await user.clear(reloadedThreshold)
    await user.tab()
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens')
    expect(updateModelMock).toHaveBeenCalledTimes(1)
    await user.click(screen.getByLabelText('currency-¥'))
    await user.type(reloadedThreshold, '2000')
    await user.tab()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(updateModelMock).toHaveBeenCalledTimes(2)
    expect(updateModelMock.mock.lastCall?.[2].pricing.input.currency).toBe(CURRENCY.USD)
    await user.click(screen.getByLabelText('currency-¥'))
    expect(updateModelMock.mock.lastCall?.[2].pricing.inputTokenTiers).toEqual([
      {
        minInputTokens: 2000,
        input: { perMillionTokens: null, currency: CURRENCY.CNY },
        output: { perMillionTokens: null, currency: CURRENCY.CNY }
      }
    ])

    await user.click(screen.getByRole('button', { name: 'Remove pricing tier 2' }))
    expect(updateModelMock).toHaveBeenCalledTimes(4)
    expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual({
      input: { perMillionTokens: 2, currency: CURRENCY.CNY },
      output: { perMillionTokens: 5, currency: CURRENCY.CNY }
    })
  })

  it('promotes a surviving duplicate tier after deleting the original so clearing it cannot delete saved pricing', async () => {
    const user = userEvent.setup()
    const model = { ...makePricingModel(), pricing: unknownTierPricing }
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)

    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    await user.type(screen.getByLabelText('models.price.min_input_tokens, tier 3'), '1000')
    await user.tab()
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens_order')
    expect(updateModelMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Remove pricing tier 2' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(updateModelMock).not.toHaveBeenCalled()

    const threshold = screen.getByLabelText('models.price.min_input_tokens, tier 2')
    await user.clear(threshold)
    await user.tab()
    expect(threshold).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens')
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('ignores an uncommitted trailing blank tier without writing and still allows deleting a saved tier before it', async () => {
    const user = userEvent.setup()
    const model = { ...makePricingModel(), pricing: basePricing }
    const view = render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={model} />)
    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    await user.click(screen.getByLabelText('models.price.min_input_tokens, tier 2'))
    await user.tab()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(updateModelMock).not.toHaveBeenCalled()

    view.unmount()
    render(
      <EditModelDrawer providerId="openai" open onClose={vi.fn()} model={{ ...model, pricing: unknownTierPricing }} />
    )
    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    const threshold = screen.getByLabelText('models.price.min_input_tokens, tier 2')
    await user.clear(threshold)
    await user.tab()
    expect(threshold).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens')
    expect(screen.getByLabelText('models.price.min_input_tokens, tier 3')).toHaveAttribute('aria-invalid', 'false')
    expect(updateModelMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Remove pricing tier 2' }))
    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.lastCall?.[2].pricing).toEqual(basePricing)
  })

  it('rejects non-integer thresholds in buildModelPricingFromDraft', () => {
    const draft = createModelPricingDraft(unknownTierPricing)
    draft.tiers[1].minInputTokens = '12.5'
    const result = buildModelPricingFromDraft(unknownTierPricing, draft, '$')

    expect(result.pricing).toBeUndefined()
    expect(result.errors[1].minInputTokens).toBe('invalidMinInputTokens')
  })

  it('saves valid base pricing while a new trailing tier is incomplete', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={modelWithFullPricing} />)

    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    const inputPrice = screen.getByLabelText('models.price.input')
    await user.clear(inputPrice)
    await user.type(inputPrice, '4')
    await user.tab()

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 4, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0.3, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.USD }
    })
  })

  it('does not save an additional tier with a duplicate boundary', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    await user.click(screen.getByRole('button', { name: 'models.price.add_tier' }))
    await user.type(screen.getByLabelText('models.price.min_input_tokens, tier 3'), '100000')
    await user.tab()

    expect(screen.getByRole('alert')).toHaveTextContent('models.price.validation_min_input_tokens_order')
    expect(updateModelMock).not.toHaveBeenCalled()
  })

  it('saves a valid tier removal while preserving unedited pricing fields', async () => {
    const user = userEvent.setup()
    render(<EditModelDrawer providerId="openai" open onClose={vi.fn()} model={makeTieredPricingModel()} />)
    await user.click(screen.getByRole('button', { name: 'currency-token' }))

    await user.click(screen.getByRole('button', { name: 'Remove pricing tier 2' }))

    expect(updateModelMock).toHaveBeenCalledTimes(1)
    expect(updateModelMock.mock.calls[0][2].pricing).toEqual({
      input: { perMillionTokens: 3, currency: CURRENCY.USD },
      output: { perMillionTokens: 15, currency: CURRENCY.USD },
      cacheRead: { perMillionTokens: 0.3, currency: CURRENCY.USD },
      cacheWrite: { perMillionTokens: 3.75, currency: CURRENCY.USD },
      perImage: { price: 0.04, unit: 'image' },
      perMinute: { price: 0.2 }
    })
  })
})
