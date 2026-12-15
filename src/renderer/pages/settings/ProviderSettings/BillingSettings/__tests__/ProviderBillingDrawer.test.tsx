import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelSchema } from '@shared/data/types/model'
import { ProviderSchema } from '@shared/data/types/provider'

import ProviderBillingDrawer from '../ProviderBillingDrawer'

vi.unmock('@cherrystudio/ui')

const provider = ProviderSchema.parse({
  id: 'group',
  name: 'Group',
  endpointConfigs: {},
  apiKeys: [],
  authType: 'api-key',
  reportsActualCost: false,
  isEnabled: true,
  settings: {
    timeout: 45,
    billing: {
      defaultMultiplier: 2,
      scheduleEnabled: true,
      timeZone: 'UTC',
      periods: [{ id: 'night', name: 'Night', start: '22:00', end: '06:00', mode: 'multiplier', multiplier: 0.5 }]
    }
  }
})
const model = ModelSchema.parse({
  id: 'group::model',
  providerId: 'group',
  name: 'Model',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  pricing: { input: { perMillionTokens: 2, currency: 'USD' }, output: { perMillionTokens: 6, currency: 'USD' } }
})
const allDayProvider = ProviderSchema.parse({ ...provider, settings: {} })
const recraft = ModelSchema.parse({
  ...model,
  id: 'group::recraft/recraft-v2',
  name: 'Recraft V2',
  pricing: {
    input: { currency: 'USD', perMillionTokens: null },
    output: { currency: 'USD', perMillionTokens: null },
    perImage: { price: 0.022, unit: 'image' }
  }
})
const patch = vi.fn().mockResolvedValue(provider)

describe('provider billing draft', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en-US')
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.setPointerCapture = () => {}
    Element.prototype.releasePointerCapture = () => {}
    Element.prototype.scrollIntoView = () => {}
  })
  beforeEach(() => {
    patch.mockClear()
    MockUseDataApiUtils.mockQueryData('/models', [model])
    MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/providers/:providerId', patch)
  })
  afterEach(cleanup)

  it('loads defaults after models arrive and previews weekdays, weekends and custom prices', async () => {
    const official = ProviderSchema.parse({
      ...provider,
      id: 'deepseek',
      presetProviderId: 'deepseek',
      settings: {},
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.deepseek.com' } }
    })
    const flash = {
      ...model,
      id: 'deepseek::deepseek-flash' as const,
      providerId: 'deepseek',
      apiModelId: 'deepseek-flash',
      pricing: {
        input: { currency: 'USD' as const, perMillionTokens: 0.3 },
        output: { currency: 'USD' as const, perMillionTokens: 1.2 }
      }
    }
    const user = userEvent.setup()
    MockUseDataApiUtils.mockQueryData('/models', [])
    const view = render(<ProviderBillingDrawer provider={official} onClose={() => {}} />)
    MockUseDataApiUtils.mockQueryData('/models', [flash])
    view.rerender(<ProviderBillingDrawer provider={official} onClose={() => {}} />)
    expect(screen.getByText(/DeepSeek defaults/)).toBeVisible()
    const date = screen.getByLabelText('Preview date')
    // A date change must affect the real price preview, not only the explanatory label.
    fireEvent.change(date, { target: { value: '2026-11-16' } })
    const preview = screen.getByRole('region', { name: 'Unit price preview' })
    expect(within(preview).getByRole('row', { name: '09:00–12:00 0.3 1.2 0.3 0.3' })).toBeVisible()
    fireEvent.change(date, { target: { value: '2026-10-01' } })
    expect(within(preview).getByRole('row', { name: '09:00–12:00 0.3 1.2 0.3 0.3' })).toBeVisible()
    fireEvent.change(date, { target: { value: '2026-11-14' } })
    expect(within(preview).getByRole('row', { name: '00:00–24:00 0.15 0.6 0.15 0.15' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        params: { providerId: 'deepseek' },
        body: { providerSettings: { billing: null } }
      })
    )
    MockUseDataApiUtils.mockQueryData('/models', [{ ...flash, hasCustomPricing: true }])
    view.rerender(<ProviderBillingDrawer provider={official} onClose={() => {}} />)
    expect(within(preview).getByRole('row', { name: '00:00–24:00 0.3 1.2 0.3 0.3' })).toBeVisible()
  })

  it('shows Unable to estimate for a saved unknown-rate additional input-token tier in the unit price preview', () => {
    const unknown = { perMillionTokens: null, currency: 'USD' as const }
    const pricing = {
      input: { perMillionTokens: 2, currency: 'USD' as const },
      output: { perMillionTokens: 5, currency: 'USD' as const },
      inputTokenTiers: [{ minInputTokens: 1000, input: unknown, output: unknown }]
    }
    MockUseDataApiUtils.mockQueryData('/models', [{ ...model, pricing }])
    render(<ProviderBillingDrawer provider={{ ...provider, settings: {} }} onClose={() => {}} />)

    const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
    expect(preview.getByRole('row', { name: /From 0 input tokens \(inclusive\) 2 5 2 2$/ })).toBeVisible()
    expect(
      preview.getByRole('row', {
        name: /From 1000 input tokens \(inclusive\) Unable to estimate Unable to estimate Unable to estimate Unable to estimate$/
      })
    ).toBeVisible()
  })

  it('shows CherryIN weekday rates without quoting an ambiguous cache-write rate', () => {
    const official = ProviderSchema.parse({
      ...provider,
      id: 'cherryin',
      presetProviderId: 'cherryin',
      settings: {},
      defaultChatEndpoint: 'openai-chat-completions',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://open.cherryin.net' } }
    })
    MockUseDataApiUtils.mockQueryData('/models', [
      {
        ...model,
        id: 'cherryin::agent/deepseek-v4-flash',
        providerId: 'cherryin',
        apiModelId: 'agent/deepseek-v4-flash',
        pricing: undefined
      }
    ])
    const view = render(<ProviderBillingDrawer provider={official} onClose={() => {}} />)

    const date = screen.getByLabelText('Preview date')
    const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
    fireEvent.change(date, { target: { value: '2026-11-16' } })
    expect(preview.getByRole('row', { name: '09:00–12:00 0.3 1.2 0.006 Unable to estimate' })).toBeVisible()
    fireEvent.change(date, { target: { value: '2026-11-14' } })
    expect(preview.getByRole('row', { name: '00:00–24:00 0.15 0.6 0.003 Unable to estimate' })).toBeVisible()
    view.unmount()
    const withSavedMultiplier = ProviderSchema.parse({
      ...official,
      settings: { billing: { defaultMultiplier: 2, scheduleEnabled: false, timeZone: '+08:00', periods: [] } }
    })
    render(<ProviderBillingDrawer provider={withSavedMultiplier} onClose={() => {}} />)
    expect(
      within(screen.getByRole('region', { name: 'Unit price preview' })).getByRole('row', {
        name: '00:00–24:00 0.6 2.4 0.012 Unable to estimate'
      })
    ).toBeVisible()
  })

  it('previews Recraft V2 per image without changing its catalog pricing', async () => {
    const user = userEvent.setup()
    const original = ModelSchema.parse(recraft).pricing
    MockUseDataApiUtils.mockQueryData('/models', [recraft, model])
    render(<ProviderBillingDrawer provider={allDayProvider} onClose={() => {}} />)
    const preview = () => within(screen.getByRole('region', { name: 'Unit price preview' }))
    expect(preview().getByText('USD / Image')).toBeVisible()
    expect(preview().getByRole('columnheader', { name: 'Image price' })).toBeVisible()
    expect(preview().getByRole('row', { name: '00:00–24:00 0.022', current: 'time' })).toBeVisible()
    expect(preview().queryByText('USD / M Tokens')).not.toBeInTheDocument()
    expect(preview().queryAllByText('Unable to estimate')).toHaveLength(0)

    const selector = preview().getByRole('combobox', { name: 'Model' })
    await user.click(selector)
    await user.click(screen.getByRole('option', { name: 'Model' }))
    expect(preview().getByText('USD / M Tokens')).toBeVisible()
    expect(preview().getByRole('row', { name: '00:00–24:00 2 6 2 2' })).toBeVisible()
    expect(preview().queryByText('USD / Image')).not.toBeInTheDocument()
    await user.click(selector)
    await user.click(screen.getByRole('option', { name: 'Recraft V2' }))
    expect(preview().getByRole('row', { name: '00:00–24:00 0.022' })).toBeVisible()

    const multiplier = screen.getByRole('spinbutton', { name: 'Default multiplier' })
    await user.clear(multiplier)
    await user.type(multiplier, '2')
    expect(preview().getByRole('row', { name: '00:00–24:00 0.044' })).toBeVisible()
    await user.clear(multiplier)
    await user.type(multiplier, '0')
    expect(preview().getByRole('row', { name: '00:00–24:00 0' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(recraft.pricing).toEqual(original)
    expect(patch).not.toHaveBeenCalled()
  })

  it('applies daytime and overnight multipliers in the image model currency', () => {
    const unknown = { currency: 'CNY' as const, perMillionTokens: null }
    MockUseDataApiUtils.mockQueryData('/models', [
      { ...recraft, pricing: { ...recraft.pricing!, input: unknown, output: unknown } }
    ])
    render(<ProviderBillingDrawer provider={provider} onClose={() => {}} />)
    const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
    expect(preview.getByText('CNY / Image')).toBeVisible()
    expect(preview.getByRole('row', { name: '06:00–22:00 0.044' })).toBeVisible()
    expect(preview.getByRole('row', { name: '22:00–06:00 0.011' })).toBeVisible()
  })

  it('shows tier-only token rates alongside a single image price per period', () => {
    const pricing = {
      ...recraft.pricing!,
      inputTokenTiers: [{ minInputTokens: 1000, ...model.pricing! }]
    }
    MockUseDataApiUtils.mockQueryData('/models', [{ ...model, pricing }])
    render(<ProviderBillingDrawer provider={provider} onClose={() => {}} />)
    const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
    expect(preview.getByText('USD / M Tokens')).toBeVisible()
    expect(preview.getByRole('row', { name: '06:00–22:00 From 1000 input tokens (inclusive) 4 12 4 4' })).toBeVisible()
    expect(preview.getByText('USD / Image')).toBeVisible()
    const [tokens, images] = preview.getAllByRole('table')
    expect(within(tokens).getByRole('columnheader', { name: 'Input Price' })).toBeVisible()
    expect(within(images).getAllByRole('row')).toHaveLength(3)
    expect(within(images).getByRole('row', { name: '06:00–22:00 0.044' })).toBeVisible()
    expect(within(images).getByRole('row', { name: '22:00–06:00 0.011' })).toBeVisible()
  })

  it('keeps explicit zero token and image rates visible together', () => {
    const pricing = {
      ...recraft.pricing!,
      input: { currency: 'USD' as const, perMillionTokens: 0 },
      perImage: { price: 0, unit: 'image' as const }
    }
    MockUseDataApiUtils.mockQueryData('/models', [{ ...model, pricing }])
    render(<ProviderBillingDrawer provider={allDayProvider} onClose={() => {}} />)
    const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
    expect(preview.getByRole('row', { name: '00:00–24:00 0 Unable to estimate 0 0' })).toBeVisible()
    expect(preview.getByRole('row', { name: '00:00–24:00 0' })).toBeVisible()
  })

  it.each([undefined, { price: 0.001, unit: 'pixel' as const }])(
    'does not quote a per-image price for %j even at zero multiplier',
    async (perImage) => {
      const user = userEvent.setup()
      MockUseDataApiUtils.mockQueryData('/models', [{ ...model, pricing: { ...recraft.pricing!, perImage } }])
      render(<ProviderBillingDrawer provider={allDayProvider} onClose={() => {}} />)
      const multiplier = screen.getByRole('spinbutton', { name: 'Default multiplier' })
      await user.clear(multiplier)
      await user.type(multiplier, '0')
      const preview = within(screen.getByRole('region', { name: 'Unit price preview' }))
      expect(preview.queryByText('USD / Image')).not.toBeInTheDocument()
      expect(preview.getAllByText('Unable to estimate')).toHaveLength(4)
      expect(preview.queryByRole('cell', { name: '0' })).not.toBeInTheDocument()
    }
  )

  it('keeps edits private until Save and discards Cancel', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const view = render(<ProviderBillingDrawer provider={provider} onClose={onClose} />)
    const multiplier = screen.getByRole('spinbutton', { name: 'Default multiplier' })
    await user.clear(multiplier)
    await user.type(multiplier, '3')
    expect(patch).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(patch).not.toHaveBeenCalled()
    view.unmount()
    render(<ProviderBillingDrawer provider={provider} onClose={onClose} />)
    expect(screen.getByRole('spinbutton', { name: 'Default multiplier' })).toHaveValue(2)
    await user.click(screen.getByRole('combobox', { name: 'UTC offset' }))
    await user.click(screen.getByRole('option', { name: 'UTC+05:45' }))
    await user.click(screen.getByRole('switch', { name: 'Time-based pricing' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        params: { providerId: 'group' },
        body: {
          providerSettings: {
            billing: {
              ...provider.settings.billing,
              timeZone: '+05:45',
              scheduleEnabled: false,
              periods: [{ ...provider.settings.billing!.periods[0], name: '22:00–06:00' }]
            }
          }
        }
      })
    )
  })

  it('removes a saved calendar instead of letting merge patch retain it', async () => {
    const user = userEvent.setup()
    render(
      <ProviderBillingDrawer
        provider={{
          ...provider,
          settings: {
            ...provider.settings,
            billing: {
              ...provider.settings.billing!,
              calendar: 'cn-weekdays',
              source: 'deepseek'
            }
          }
        }}
        onClose={() => {}}
      />
    )
    await user.click(screen.getByRole('switch', { name: 'Apply periods Monday–Friday' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { providerSettings: { billing: expect.objectContaining({ calendar: null, source: null }) } }
        })
      )
    )
  })

  it('selects whole hours, blocks equal times and overlap, and previews unit prices only', async () => {
    const user = userEvent.setup()
    render(<ProviderBillingDrawer provider={provider} onClose={() => {}} />)
    const end = screen.getByRole('button', { name: 'End time' })
    await user.click(end)
    const hours = screen.getByRole('listbox', { name: 'Hour' })
    expect(
      within(hours)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(Array.from({ length: 25 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`))
    await user.click(within(hours).getByRole('option', { name: '22:00' }))
    expect(screen.getByText('Start and end must differ.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(within(hours).getByRole('option', { name: '06:00' }))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    const preview = screen.getByRole('region', { name: 'Unit price preview' })
    const night = within(preview).getByRole('row', { name: '22:00–06:00 1 3 1 1' })
    expect(night).toBeVisible()
    expect(within(preview).getByRole('row', { name: '06:00–22:00 4 12 4 4' })).toBeVisible()
    expect(within(preview).getByText('USD / M Tokens')).toBeVisible()
    expect(within(preview).queryByRole('spinbutton')).not.toBeInTheDocument()
    await user.click(end)
    await user.click(within(screen.getByRole('listbox', { name: 'Hour' })).getByRole('option', { name: '24:00' }))
    expect(end).toHaveTextContent('24:00')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    const start = screen.getByRole('button', { name: 'Start time' })
    await user.click(start)
    expect(
      within(screen.getByRole('listbox', { name: 'Hour' })).queryByRole('option', { name: '24:00' })
    ).not.toBeInTheDocument()
    await user.keyboard('{End}')
    expect(start).toHaveTextContent('23:00')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await user.click(screen.getByRole('button', { name: 'Add period' }))
    expect(screen.getAllByText('Periods must not overlap.')[0]).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(patch).not.toHaveBeenCalled()
  })

  it('resets only billing when saved', async () => {
    const user = userEvent.setup()
    render(<ProviderBillingDrawer provider={provider} onClose={() => {}} />)
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(patch).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        params: { providerId: 'group' },
        body: { providerSettings: { billing: null } }
      })
    )
  })
})
