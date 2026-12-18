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
  methods: [{ name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 10, unitPrice: 6.78 }],
  amountOptions: [10, 50]
}

const CNY_QUOTE = {
  supported: true,
  unsupportedReason: null,
  paymentMethodType: 'alipay',
  paymentMethodName: 'Alipay',
  payCurrency: 'CNY',
  // Deliberately differs from the typed ¥67.80 pay amount so the assertion
  // proves the dialog renders the server-returned total, not a local recompute.
  totalCharge: 62.34,
  creditAmount: 10,
  conversionRate: 6.78,
  minCredit: 10,
  discount: null
}

function mockTopupRoutes(options: unknown, quote: unknown = CNY_QUOTE) {
  ipcApiRequestMock.mockImplementation((route: string) => {
    if (route === 'cherryin.get_topup_options') return Promise.resolve(options)
    if (route === 'cherryin.get_topup_quote') return Promise.resolve(quote)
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

  it('quotes a custom CNY pay amount and confirms to the payment page exactly once', async () => {
    mockTopupRoutes(CNY_OPTIONS)
    const onConfirmTopup = renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/62\.34/)
    expect(screen.getByTestId('cherryin-topup-credit')).toHaveTextContent(/\$10\.00/)
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_topup_quote', {
      apiHost: 'https://open.cherryin.ai',
      creditAmount: 10,
      paymentMethodType: 'alipay'
    })

    const confirm = screen.getByTestId('cherryin-topup-confirm')
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('blocks amounts below the method minimum before quoting', async () => {
    mockTopupRoutes(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '10')

    expect(await screen.findByRole('alert')).toHaveTextContent(/67\.8|below|低于|最低/)
    expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled()
    expect(ipcApiRequestMock).not.toHaveBeenCalledWith('cherryin.get_topup_quote', expect.anything())
  })

  it('explains unavailable USD payment and offers the CNY fallback', async () => {
    mockTopupRoutes(CNY_OPTIONS)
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
    mockTopupRoutes(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67,80')

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/62\.34/)
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_topup_quote', {
      apiHost: 'https://open.cherryin.ai',
      creditAmount: 10,
      paymentMethodType: 'alipay'
    })
  })

  it('visibly rejects an ambiguous amount instead of guessing', async () => {
    mockTopupRoutes(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67,,80')

    expect(await screen.findByRole('alert')).toHaveTextContent(/valid|有效/)
    expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled()
    expect(ipcApiRequestMock).not.toHaveBeenCalledWith('cherryin.get_topup_quote', expect.anything())
  })

  it('quotes only whole credits that checkout can submit', async () => {
    mockTopupRoutes(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    // ¥71.19 at 6.78/credit is 10.5 credits — unpayable at checkout, which
    // binds an integer amount. The quote must be for 10 whole credits.
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '71.19')

    expect(await screen.findByTestId('cherryin-topup-total')).toBeInTheDocument()
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_topup_quote', {
      apiHost: 'https://open.cherryin.ai',
      creditAmount: 10,
      paymentMethodType: 'alipay'
    })
    expect(ipcApiRequestMock).not.toHaveBeenCalledWith('cherryin.get_topup_quote', {
      apiHost: 'https://open.cherryin.ai',
      creditAmount: 10.5,
      paymentMethodType: 'alipay'
    })
  })

  it('keeps a valid quote when the active currency is reselected', async () => {
    mockTopupRoutes(CNY_OPTIONS)
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')
    expect(await screen.findByTestId('cherryin-topup-total')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'CNY' }))
    expect(screen.getByTestId('cherryin-topup-total')).toBeInTheDocument()
    expect(screen.getByTestId('cherryin-topup-confirm')).not.toBeDisabled()
  })

  it('quotes the Stripe channel with its server total in CNY', async () => {
    mockTopupRoutes(
      {
        methods: [
          { name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 10, unitPrice: 6.78 },
          { name: 'Stripe', type: 'stripe', currency: 'CNY', minCredit: 5, unitPrice: 7 }
        ],
        amountOptions: [10]
      },
      {
        ...CNY_QUOTE,
        paymentMethodType: 'stripe',
        paymentMethodName: 'Stripe',
        payCurrency: 'CNY',
        totalCharge: 66.6,
        conversionRate: 7,
        minCredit: 5
      }
    )
    renderDialog()
    const user = userEvent.setup()

    await user.click(await screen.findByLabelText('Stripe'))
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '70')

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/66\.6/)
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_topup_quote', {
      apiHost: 'https://open.cherryin.ai',
      creditAmount: 10,
      paymentMethodType: 'stripe'
    })
  })

  it('keeps browser checkout reachable when no payment method is recognized', async () => {
    mockTopupRoutes({ methods: [], amountOptions: [] })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('keeps browser checkout reachable when the unit price is not positive', async () => {
    mockTopupRoutes({
      methods: [{ name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 10, unitPrice: 0 }],
      amountOptions: [10]
    })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('explains amounts that do not buy a whole credit', async () => {
    mockTopupRoutes({
      methods: [{ name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 0, unitPrice: 6.78 }],
      amountOptions: [10]
    })
    renderDialog()
    const user = userEvent.setup()

    // ¥3.50 at 6.78/credit derives 0 whole credits; the dialog must explain
    // the effective minimum instead of silently disabling payment.
    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '3.50')

    expect(await screen.findByRole('alert')).toHaveTextContent(/below|6\.78|低于|最低/)
    expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled()
    expect(ipcApiRequestMock).not.toHaveBeenCalledWith('cherryin.get_topup_quote', expect.anything())
  })

  it('keeps confirm disabled when a supported quote carries no total', async () => {
    mockTopupRoutes(CNY_OPTIONS, { ...CNY_QUOTE, totalCharge: null })
    renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')

    await waitFor(() =>
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_topup_quote', {
        apiHost: 'https://open.cherryin.ai',
        creditAmount: 10,
        paymentMethodType: 'alipay'
      })
    )
    await waitFor(() => expect(screen.getByTestId('cherryin-topup-confirm')).toBeDisabled())
    expect(screen.queryByTestId('cherryin-topup-total')).not.toBeInTheDocument()
  })

  it('keeps browser checkout reachable when unit prices are unavailable', async () => {
    mockTopupRoutes({
      methods: [{ name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 10, unitPrice: null }],
      amountOptions: [10]
    })
    const onConfirmTopup = renderDialog()

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
  })

  it('keeps browser checkout reachable when the quote reports the method unavailable', async () => {
    mockTopupRoutes(CNY_OPTIONS, {
      supported: false,
      unsupportedReason: 'payment_method_unavailable',
      paymentMethodType: null,
      paymentMethodName: null,
      payCurrency: null,
      totalCharge: null,
      creditAmount: 10,
      conversionRate: null,
      minCredit: null,
      discount: null
    })
    const onConfirmTopup = renderDialog()
    const user = userEvent.setup()

    const amountInput = await screen.findByTestId('cherryin-topup-amount-input')
    await user.type(amountInput, '67.8')

    const fallback = await screen.findByTestId('cherryin-topup-fallback')
    fireEvent.click(fallback)
    expect(onConfirmTopup).toHaveBeenCalledTimes(1)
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
