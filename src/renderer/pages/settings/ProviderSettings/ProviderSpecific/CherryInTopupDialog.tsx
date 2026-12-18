import { LoaderCircle } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Skeleton
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type {
  CherryInTopupCurrency,
  CherryInTopupMethod,
  CherryInTopupOptions,
  CherryInTopupQuote
} from '@shared/ipc/schemas/cherryin'

const logger = loggerService.withContext('CherryInTopupDialog')

const CHERRYIN_OAUTH_SERVER = 'https://open.cherryin.ai'
const CURRENCIES: CherryInTopupCurrency[] = ['CNY', 'USD']

interface CherryInTopupDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Opens the external CherryIN payment page (single-flight, owned by the parent card). */
  onConfirmTopup: () => void
}

function formatMoney(amount: number, currency: CherryInTopupCurrency): string {
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(amount)
}

function formatCredit(amount: number): string {
  return `$${amount.toFixed(2)}`
}

/**
 * Parses a typed/pasted monetary amount. A single comma is a decimal
 * separator (`67,80` is 67.80, never 6780 — stripping it would silently
 * multiply the requested amount); when both separators are present the
 * last one is decimal and the other is a group separator. Repeated
 * same-kind separators are ambiguous and rejected (`NaN`) so the input
 * can visibly flag them instead of guessing.
 */
function parseLocalizedPayAmount(raw: string): number {
  const cleaned = raw.trim()
  if (!/^[0-9.,]+$/.test(cleaned)) return Number.NaN
  const lastDot = cleaned.lastIndexOf('.')
  const lastComma = cleaned.lastIndexOf(',')
  let normalized: string
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalSeparator = lastDot > lastComma ? '.' : ','
    const groupSeparator = decimalSeparator === '.' ? ',' : '.'
    normalized = cleaned.split(groupSeparator).join('')
    if (normalized.split(decimalSeparator).length > 2) return Number.NaN
    normalized = normalized.replace(decimalSeparator, '.')
  } else if (lastComma >= 0) {
    if (cleaned.split(',').length > 2) return Number.NaN
    normalized = cleaned.replace(',', '.')
  } else if (lastDot >= 0) {
    if (cleaned.split('.').length > 2) return Number.NaN
    normalized = cleaned
  } else {
    normalized = cleaned
  }
  return Number.parseFloat(normalized)
}

export const CherryInTopupDialog: FC<CherryInTopupDialogProps> = ({ open, onOpenChange, onConfirmTopup }) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    {open ? <CherryInTopupDialogContent onConfirmTopup={onConfirmTopup} /> : null}
  </Dialog>
)

const CherryInTopupDialogContent: FC<{ onConfirmTopup: () => void }> = ({ onConfirmTopup }) => {
  const { t } = useTranslation()
  const [options, setOptions] = useState<CherryInTopupOptions | null>(null)
  const [optionsError, setOptionsError] = useState(false)
  const [currency, setCurrency] = useState<CherryInTopupCurrency>('CNY')
  const [methodType, setMethodType] = useState<string | null>(null)
  const [payInput, setPayInput] = useState('')
  const [quote, setQuote] = useState<CherryInTopupQuote | null>(null)
  const [quoteLoading, setQuoteLoading] = useState(false)
  const [quoteError, setQuoteError] = useState(false)
  const quoteRequestRef = useRef(0)
  const confirmingRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const loaded = await ipcApi.request('cherryin.get_topup_options', { apiHost: CHERRYIN_OAUTH_SERVER })
        if (cancelled) return
        setOptions(loaded)
        const preferred = loaded.methods.find((method) => method.currency === 'CNY') ?? loaded.methods[0] ?? null
        if (preferred) {
          setCurrency(preferred.currency)
          setMethodType(preferred.type)
        }
      } catch (error) {
        logger.warn('Failed to load CherryIN top-up options:', error as Error)
        if (!cancelled) setOptionsError(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const methodsForCurrency = (options?.methods ?? []).filter((method) => method.currency === currency)
  const fallbackCurrency = CURRENCIES.find(
    (candidate) => candidate !== currency && (options?.methods ?? []).some((method) => method.currency === candidate)
  )
  const currencyUnavailable = options !== null && methodsForCurrency.length === 0 && fallbackCurrency !== undefined
  const selectedMethod: CherryInTopupMethod | null =
    methodsForCurrency.find((method) => method.type === methodType) ?? methodsForCurrency[0] ?? null

  const payAmount = parseLocalizedPayAmount(payInput)
  const invalidPayAmount = payInput.trim() !== '' && !Number.isFinite(payAmount)
  const hasPayAmount = Number.isFinite(payAmount) && payAmount > 0
  const unitPrice = selectedMethod?.unitPrice ?? null
  // The pay amount is the primary input; credit is derived from the server-published
  // unit price, while the exact total charge always comes from the server quote.
  // Checkout submits an integer credit amount, so only whole credits can be
  // quoted: floor the derived credit (never quote more credit than the
  // entered amount pays for) and let the server total for that integer
  // credit be reviewed before confirming.
  const derivedCredit =
    hasPayAmount && unitPrice !== null && unitPrice > 0 ? Math.floor(payAmount / unitPrice + 1e-9) : null
  // Checkout submits a positive integer amount, so the effective minimum is
  // at least 1 credit even when the server publishes no minimum; otherwise a
  // sub-credit payment would derive 0 credits with no explanation.
  const effectiveMinCredit = selectedMethod !== null ? Math.max(selectedMethod.minCredit, 1) : null
  const belowMinimum =
    derivedCredit !== null && effectiveMinCredit !== null && derivedCredit < effectiveMinCredit - 1e-9
  const minPayAmount =
    effectiveMinCredit !== null && unitPrice !== null && unitPrice > 0 ? effectiveMinCredit * unitPrice : null

  useEffect(() => {
    quoteRequestRef.current += 1
    if (!selectedMethod || derivedCredit === null || derivedCredit <= 0 || belowMinimum) {
      setQuote(null)
      setQuoteLoading(false)
      setQuoteError(false)
      return
    }
    const requestId = quoteRequestRef.current
    setQuoteLoading(true)
    setQuoteError(false)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await ipcApi.request('cherryin.get_topup_quote', {
            apiHost: CHERRYIN_OAUTH_SERVER,
            creditAmount: derivedCredit,
            paymentMethodType: selectedMethod.type
          })
          if (quoteRequestRef.current !== requestId) return
          setQuote(result)
        } catch (error) {
          logger.warn('Failed to get CherryIN top-up quote:', error as Error)
          if (quoteRequestRef.current === requestId) {
            setQuote(null)
            setQuoteError(true)
          }
        } finally {
          if (quoteRequestRef.current === requestId) setQuoteLoading(false)
        }
      })()
    }, 350)
    return () => window.clearTimeout(timer)
  }, [derivedCredit, selectedMethod, belowMinimum])

  const handleConfirm = () => {
    if (confirmingRef.current) return
    confirmingRef.current = true
    onConfirmTopup()
  }

  const selectCurrency = (next: CherryInTopupCurrency) => {
    // Reselecting the active currency changes no effective request
    // parameter; keep the valid quote instead of clearing it.
    if (next === currency) return
    setCurrency(next)
    const first = (options?.methods ?? []).find((method) => method.currency === next)
    setMethodType(first?.type ?? null)
    setQuote(null)
  }

  const quoteUnavailable =
    quote?.supported === false && quote.unsupportedReason !== null && quote.unsupportedReason !== 'amount_below_minimum'
  // Preflight is best-effort: whenever it cannot produce a quote (no
  // recognized methods, missing unit prices, unavailable method), the
  // browser top-up page must remain reachable instead of a dead end.
  const preflightUnavailable =
    options !== null &&
    (options.methods.length === 0 || selectedMethod === null || unitPrice === null || !(unitPrice > 0))
  const showFallbackContinue =
    optionsError || currencyUnavailable || quoteError || quoteUnavailable || preflightUnavailable
  // Confirming requires the server total to actually be present: a supported
  // quote without a total/currency must never enable a blind Go Pay.
  const canConfirm =
    quote?.supported === true &&
    quote.totalCharge !== null &&
    quote.payCurrency !== null &&
    !quoteLoading &&
    !confirmingRef.current

  return (
    <DialogContent closeLabel={t('common.close')} className="max-h-[85dvh] overflow-y-auto overscroll-contain">
      <DialogHeader>
        <DialogTitle>{t('settings.provider.oauth.topupTitle')}</DialogTitle>
        <DialogDescription>{t('settings.provider.oauth.topupDescription')}</DialogDescription>
      </DialogHeader>

      {options === null && !optionsError ? (
        <div className="space-y-2 py-2" aria-label={t('settings.provider.oauth.topupLoadingOptions')}>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-2/3" />
        </div>
      ) : optionsError ? (
        <p role="alert" className="text-sm text-error">
          {t('settings.provider.oauth.topupOptionsError')}
        </p>
      ) : (
        <div className="space-y-5 py-2">
          <div className="space-y-2">
            <Label>{t('settings.provider.oauth.topupCurrency')}</Label>
            <div className="flex gap-2" role="group" aria-label={t('settings.provider.oauth.topupCurrency')}>
              {CURRENCIES.map((candidate) => (
                <Button
                  key={candidate}
                  type="button"
                  size="sm"
                  variant={candidate === currency ? 'default' : 'outline'}
                  aria-pressed={candidate === currency}
                  onClick={() => selectCurrency(candidate)}>
                  {candidate}
                </Button>
              ))}
            </div>
          </div>

          {currencyUnavailable && fallbackCurrency ? (
            <div className="space-y-3">
              <p role="alert" className="text-sm text-muted-foreground">
                {t('settings.provider.oauth.topupCurrencyUnavailable', { currency })}
              </p>
              <Button type="button" size="sm" variant="outline" onClick={() => selectCurrency(fallbackCurrency)}>
                {t('settings.provider.oauth.topupUseFallback', { currency: fallbackCurrency })}
              </Button>
            </div>
          ) : (
            <>
              {methodsForCurrency.length > 1 ? (
                <div className="space-y-2">
                  <Label>{t('settings.provider.oauth.topupPaymentMethod')}</Label>
                  <RadioGroup
                    value={selectedMethod?.type ?? ''}
                    onValueChange={(value) => setMethodType(value)}
                    className="flex flex-wrap gap-x-4 gap-y-2">
                    {methodsForCurrency.map((method) => (
                      <div key={method.type} className="flex items-center gap-2">
                        <RadioGroupItem value={method.type} id={`cherryin-topup-method-${method.type}`} />
                        <Label htmlFor={`cherryin-topup-method-${method.type}`}>{method.name}</Label>
                      </div>
                    ))}
                  </RadioGroup>
                </div>
              ) : null}

              {options && selectedMethod && unitPrice !== null && unitPrice > 0 && options.amountOptions.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {options.amountOptions.map((credit) => (
                    <Button
                      key={credit}
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setPayInput((credit * unitPrice).toFixed(2))}>
                      {formatMoney(credit * unitPrice, currency)}
                    </Button>
                  ))}
                </div>
              ) : null}

              <div className="space-y-2">
                <Label htmlFor="cherryin-topup-amount">{t('settings.provider.oauth.topupPayAmount')}</Label>
                <Input
                  id="cherryin-topup-amount"
                  data-testid="cherryin-topup-amount-input"
                  inputMode="decimal"
                  autoComplete="off"
                  value={payInput}
                  placeholder={minPayAmount !== null ? formatMoney(minPayAmount, currency) : undefined}
                  aria-invalid={invalidPayAmount || belowMinimum || undefined}
                  aria-describedby={
                    invalidPayAmount
                      ? 'cherryin-topup-amount-invalid'
                      : belowMinimum
                        ? 'cherryin-topup-amount-error'
                        : undefined
                  }
                  onChange={(event) => setPayInput(event.target.value.replace(/[^0-9.,]/g, ''))}
                />
                {invalidPayAmount ? (
                  <p id="cherryin-topup-amount-invalid" role="alert" className="text-sm text-error">
                    {t('settings.provider.oauth.topupInvalidAmount')}
                  </p>
                ) : null}
                {belowMinimum && selectedMethod ? (
                  <p id="cherryin-topup-amount-error" role="alert" className="text-sm text-error">
                    {t('settings.provider.oauth.topupBelowMinimum')}
                    {minPayAmount !== null
                      ? ` ${t('settings.provider.oauth.topupMinAmount', {
                          amount: formatMoney(minPayAmount, currency)
                        })}`
                      : ''}
                  </p>
                ) : null}
              </div>

              {quoteLoading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                  {t('settings.provider.oauth.topupQuoting')}
                </div>
              ) : quoteError ? (
                <p role="alert" className="text-sm text-error">
                  {t('settings.provider.oauth.topupQuoteError')}
                </p>
              ) : quote?.supported && quote.totalCharge !== null && quote.payCurrency ? (
                <dl className="space-y-2 rounded-lg border border-border-subtle px-3 py-2.5 text-sm">
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">{t('settings.provider.oauth.topupTotalCharge')}</dt>
                    <dd className="font-medium text-foreground tabular-nums" data-testid="cherryin-topup-total">
                      {formatMoney(quote.totalCharge, quote.payCurrency)}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">{t('settings.provider.oauth.topupCreditYouReceive')}</dt>
                    <dd className="font-medium text-foreground tabular-nums" data-testid="cherryin-topup-credit">
                      {formatCredit(quote.creditAmount)} {t('settings.provider.oauth.cherryIn.credit_unit')}
                    </dd>
                  </div>
                  {quote.paymentMethodName ? (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-muted-foreground">{t('settings.provider.oauth.topupPaymentMethod')}</dt>
                      <dd className="text-foreground">{quote.paymentMethodName}</dd>
                    </div>
                  ) : null}
                  {quote.conversionRate !== null ? (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-muted-foreground">{t('settings.provider.oauth.topupConversionBasis')}</dt>
                      <dd className="text-foreground tabular-nums">
                        {t('settings.provider.oauth.topupPerCredit', {
                          rate: formatMoney(quote.conversionRate, quote.payCurrency),
                          credit: formatCredit(1)
                        })}
                      </dd>
                    </div>
                  ) : null}
                  {quote.discount !== null && quote.discount < 1 ? (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-muted-foreground">{t('settings.provider.oauth.topupDiscount')}</dt>
                      <dd className="text-foreground tabular-nums">×{quote.discount}</dd>
                    </div>
                  ) : null}
                  <p className="pt-1 text-xs text-muted-foreground">{t('settings.provider.oauth.topupQuoteNote')}</p>
                </dl>
              ) : quote?.supported === false && quote.unsupportedReason === 'amount_below_minimum' ? (
                <p role="alert" className="text-sm text-error">
                  {t('settings.provider.oauth.topupBelowMinimum')}
                </p>
              ) : quoteUnavailable ? (
                <p role="alert" className="text-sm text-error">
                  {t('settings.provider.oauth.topupQuoteError')}
                </p>
              ) : null}
            </>
          )}
        </div>
      )}

      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline">{t('common.cancel')}</Button>
        </DialogClose>
        {showFallbackContinue ? (
          <Button type="button" variant="ghost" data-testid="cherryin-topup-fallback" onClick={handleConfirm}>
            {t('settings.provider.oauth.topupContinue')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="default"
          disabled={!canConfirm}
          data-testid="cherryin-topup-confirm"
          onClick={handleConfirm}>
          {t('settings.provider.oauth.topupGoPay')}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
