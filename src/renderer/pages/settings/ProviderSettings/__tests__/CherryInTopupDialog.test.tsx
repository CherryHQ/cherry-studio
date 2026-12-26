import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CherryInTopupDialog } from '../ProviderSpecific/CherryInTopupDialog'

const ipcApiRequestMock = vi.fn()

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: any[]) => ipcApiRequestMock(...args)
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <div className={className} data-testid="skeleton" />
  }
})

const CNY_OPTIONS = {
  methods: [{ name: 'Online payment', type: 'epay', currency: 'CNY', minCredit: 1, unitPrice: 6.78 }],
  amountOptions: [10, 50]
}

function mockTopupOptions(options: unknown) {
  ipcApiRequestMock.mockImplementation((route: string) => {
    if (route === 'cherryin.get_topup_options') return Promise.resolve(options)
    return Promise.resolve(undefined)
  })
}

function renderDialog(onConfirmTopup = vi.fn()) {
  render(<CherryInTopupDialog open={true} onOpenChange={vi.fn()} onConfirmTopup={onConfirmTopup} />)
  return onConfirmTopup
}

describe('CherryInTopupDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('estimates a custom CNY pay amount and confirms to the payment page exactly once', async () => {
    mockTopupOptions(CNY_OPTIONS)
    const onConfirmTopup = renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')

    // 67.80 CNY at the published 6.78/credit is exactly 10 whole credits.
    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/67\.80/)
    expect(screen.getByTestId('cherryin-topup-credit')).toHaveTextContent(/\$10\.00/)
    // The estimate is computed in-app from public prices; no dashboard
    // quote endpoint is ever called.
    expect(ipcApiRequestMock).not.toHaveBeenCalledWith('cherryin.get_topup_quote', expect.anything())

    const confirm = screen.getByTestId('cherryin-topup-confirm')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('explains unavailable USD payment and offers the CNY fallback', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    // The dialog auto-selects CNY; explicitly choosing USD surfaces the limitation.
    await user.click(await screen.findByRole('button', { name: 'USD' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    expect(await screen.findByTestId('cherryin-topup-fallback')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /instead|改用/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'CNY' })).toHaveAttribute('aria-pressed', 'true'))
  })

  it('parses a decimal-comma pay amount instead of multiplying it by 100', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67,80')

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/67\.80/)
    expect(screen.getByTestId('cherryin-topup-credit')).toHaveTextContent(/\$10\.00/)
  })

  it('visibly rejects an ambiguous amount instead of guessing', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67,,80')

    expect(await screen.findByRole('alert')).toHaveTextContent(/valid|有效/)
    expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled()
  })

  it('estimates only whole credits that checkout can submit', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    // ¥71.19 at 6.78/credit is 10.5 credits — unpayable at checkout, which
    // binds an integer amount. The estimate covers 10 whole credits
    // (¥67.80), never more credit than the entered amount pays for.
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '71.19')

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/67\.80/)
    expect(screen.getByTestId('cherryin-topup-credit')).toHaveTextContent(/\$10\.00/)
  })

  it('keeps a valid estimate when the active currency is reselected', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')
    expect(await screen.findByTestId('cherryin-topup-total')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'CNY' }))
    expect(screen.getByTestId('cherryin-topup-total')).toBeInTheDocument()
    expect(screen.getByTestId('cherryin-topup-confirm')).not.toBeDisabled()
  })

  it('estimates the Stripe channel in CNY at its published unit price', async () => {
    mockTopupOptions({
      methods: [
        { name: 'Online payment', type: 'epay', currency: 'CNY', minCredit: 1, unitPrice: 6.78 },
        { name: 'Stripe', type: 'stripe', currency: 'CNY', minCredit: 1, unitPrice: 7 }
      ],
      amountOptions: [10]
    })
    renderDialog()
    const user = userEvent.setup()

    await user.click(await screen.findByLabelText('Stripe'))
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '70')

    // 70 CNY at the Stripe unit price of 7/credit is 10 credits.
    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/70\.00/)
    expect(screen.getByTestId('cherryin-topup-credit')).toHaveTextContent(/\$10\.00/)
  })

  it('keeps browser checkout reachable when no payment method is recognized', async () => {
    mockTopupOptions({ methods: [], amountOptions: [] })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('keeps browser checkout reachable when the unit price is not positive', async () => {
    mockTopupOptions({
      methods: [{ name: 'Online payment', type: 'epay', currency: 'CNY', minCredit: 1, unitPrice: 0 }],
      amountOptions: [10]
    })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('keeps browser checkout reachable when unit prices are unavailable', async () => {
    mockTopupOptions({
      methods: [{ name: 'Online payment', type: 'epay', currency: 'CNY', minCredit: 1, unitPrice: null }],
      amountOptions: [10]
    })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('explains amounts that do not buy a whole credit', async () => {
    mockTopupOptions(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    // ¥3.50 at 6.78/credit derives 0 whole credits; the dialog must explain
    // the effective minimum instead of silently disabling payment.
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '3.50')

    expect(await screen.findByRole('alert')).toHaveTextContent(/below|6\.78|低于|最低/)
    expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled()
    expect(screen.queryByTestId('cherryin-topup-total')).not.toBeInTheDocument()
  })

  it('keeps a usable path to the payment page when options cannot be loaded', async () => {
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_topup_options') return Promise.reject(new Error('offline'))
      return Promise.resolve(undefined)
    })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })
})
