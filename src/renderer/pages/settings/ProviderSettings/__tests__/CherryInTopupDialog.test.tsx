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
  totalCharge: 67.8,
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

    expect(await screen.findByTestId('cherryin-topup-total')).toHaveTextContent(/67\.8/)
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

  it('explains unavailable CNY payment and offers the USD fallback', async () => {
    mockTopupRoutes({
      methods: [{ name: 'Stripe', type: 'stripe', currency: 'USD', minCredit: 5, unitPrice: 7 }],
      amountOptions: [10]
    })
    renderDialog()
    const user = userEvent.setup()

    // The dialog auto-selects USD; explicitly choosing CNY surfaces the limitation.
    await user.click(await screen.findByRole('button', { name: 'CNY' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    expect(await screen.findByTestId('cherryin-topup-fallback')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /instead|改用/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'USD' })).toHaveAttribute('aria-pressed', 'true'))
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
