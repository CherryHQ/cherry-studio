import { isEqual } from 'es-toolkit/compat'
import type { TFunction } from 'i18next'
import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  InputNumber,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import type { Model } from '@shared/data/types/model'

import ProviderField from '../../primitives/ProviderField'
import { drawerClasses } from '../../primitives/ProviderSettingsPrimitives'
import {
  appendModelPricingTier,
  buildModelImagePricing,
  buildModelPricingFromDraft,
  clearModelPricingDraftError,
  createModelPricingDraft,
  getModelImagePriceDraft,
  getModelPricingCurrencySymbol,
  isModelPricingCurrencySymbol,
  MODEL_PRICING_CURRENCY_SYMBOLS,
  type ModelPricingCurrencySymbol,
  type ModelPricingDraft,
  type ModelPricingDraftError,
  type ModelPricingDraftErrors,
  type ModelPricingDraftField,
  type ModelPricingTierDraft,
  removeModelPricingTier,
  updateModelPricingTier
} from './modelPricing'

interface ModelPricingFieldsProps {
  retrySave: boolean
  pricing: Model['pricing']
  tierIds: (symbol | undefined)[]
  protectedTierIds: ReadonlySet<symbol>
  onCommit: (pricing: NonNullable<Model['pricing']>, ids: (symbol | undefined)[]) => void
}

interface TierPriceFieldProps {
  tierIndex: number
  field: Exclude<ModelPricingDraftField, 'minInputTokens'>
  label: string
  ariaLabel: string
  value: string
  currencySymbol: ModelPricingCurrencySymbol
  error?: string
  onChange: (field: ModelPricingDraftField, value: string) => void
  onCommit: (field: ModelPricingDraftField, value: string) => void
}

function TierPriceField({
  tierIndex,
  field,
  label,
  ariaLabel,
  value,
  currencySymbol,
  error,
  onChange,
  onCommit
}: TierPriceFieldProps) {
  const { t } = useTranslation()
  const errorId = `model-pricing-tier-${tierIndex}-${field}-error`

  return (
    <ProviderField
      title={label}
      titleClassName={drawerClasses.fieldTitle}
      className={drawerClasses.field}
      help={
        error ? (
          <div id={errorId} role="alert" className={drawerClasses.errorText}>
            {error}
          </div>
        ) : null
      }>
      <div className={drawerClasses.responsiveValueRow}>
        {/* A minimum would clamp negative prices to an explicit free rate on blur. */}
        <InputNumber
          aria-label={ariaLabel}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          value={value === '' ? null : Number(value)}
          placeholder={t(
            field === 'inputPrice' || field === 'outputPrice' ? 'common.unknown' : 'models.price.use_input_price'
          )}
          className={drawerClasses.input}
          onValueChange={(next) => onChange(field, next === null ? '' : String(next))}
          onBlur={(next) => onCommit(field, next === null ? '' : String(next))}
        />
        <span className={drawerClasses.valueSuffix}>
          {currencySymbol} / {t('models.price.million_tokens')}
        </span>
      </div>
    </ProviderField>
  )
}

interface ModelPricingTierFieldsProps {
  tier: ModelPricingTierDraft
  tierIndex: number
  currencySymbol: ModelPricingCurrencySymbol
  errors: Partial<Record<ModelPricingDraftField, string>>
  onChange: (tierIndex: number, field: ModelPricingDraftField, value: string) => void
  onCommit: (tierIndex: number, field: ModelPricingDraftField, value: string) => void
  onRemove: (tierIndex: number) => void
}

function ModelPricingTierFields({
  tier,
  tierIndex,
  currencySymbol,
  errors,
  onChange,
  onCommit,
  onRemove
}: ModelPricingTierFieldsProps) {
  const { t } = useTranslation()
  const displayIndex = tierIndex + 1
  const removeLabel = t('models.price.remove_tier', { index: displayIndex })
  const minInputTokensLabel = t('models.price.min_input_tokens')
  const minInputTokensAriaLabel = t('models.price.field_for_tier', {
    field: minInputTokensLabel,
    index: displayIndex
  })
  const minInputTokensHelpId = `model-pricing-tier-${tierIndex}-min-input-tokens-help`
  const fieldLabel = (label: string) =>
    tierIndex === 0 ? label : t('models.price.field_for_tier', { field: label, index: displayIndex })

  return (
    <div className="space-y-3.5">
      {tierIndex > 0 ? <div className={drawerClasses.divider} /> : null}
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium text-foreground text-sm leading-5">
            {t('models.price.tier', { index: displayIndex })}
          </div>
          {tier.minInputTokens.trim() ? (
            <div className={drawerClasses.helpText}>
              {t('models.price.tier_from', { boundary: tier.minInputTokens })}
            </div>
          ) : null}
        </div>
        {tierIndex > 0 ? (
          <Tooltip content={removeLabel}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground shadow-none hover:bg-accent hover:text-destructive"
              aria-label={removeLabel}
              onClick={() => onRemove(tierIndex)}>
              <Trash2 aria-hidden className="size-3.5" />
            </Button>
          </Tooltip>
        ) : null}
      </div>

      {tierIndex > 0 ? (
        <ProviderField
          title={minInputTokensLabel}
          titleClassName={drawerClasses.fieldTitle}
          className={drawerClasses.field}
          help={
            <div
              id={minInputTokensHelpId}
              role={errors.minInputTokens ? 'alert' : undefined}
              className={errors.minInputTokens ? drawerClasses.errorText : drawerClasses.helpText}>
              {errors.minInputTokens ?? t('models.price.min_input_tokens_help')}
            </div>
          }>
          {/* No `min`: the real floor is the previous tier's boundary, which the field cannot
              know, so `buildModelPricingDraft` stays the only judge of what is valid here. */}
          <InputNumber
            step={1}
            required
            aria-label={minInputTokensAriaLabel}
            aria-invalid={Boolean(errors.minInputTokens)}
            aria-describedby={minInputTokensHelpId}
            value={tier.minInputTokens === '' ? null : Number(tier.minInputTokens)}
            placeholder="0"
            className={drawerClasses.input}
            onValueChange={(value) => onChange(tierIndex, 'minInputTokens', value === null ? '' : String(value))}
            onBlur={(value) => onCommit(tierIndex, 'minInputTokens', value === null ? '' : String(value))}
          />
        </ProviderField>
      ) : null}

      <TierPriceField
        tierIndex={tierIndex}
        field="inputPrice"
        label={t('models.price.input')}
        ariaLabel={fieldLabel(t('models.price.input'))}
        value={tier.inputPrice}
        currencySymbol={currencySymbol}
        error={errors.inputPrice}
        onChange={(field, value) => onChange(tierIndex, field, value)}
        onCommit={(field, value) => onCommit(tierIndex, field, value)}
      />
      <TierPriceField
        tierIndex={tierIndex}
        field="outputPrice"
        label={t('models.price.output')}
        ariaLabel={fieldLabel(t('models.price.output'))}
        value={tier.outputPrice}
        currencySymbol={currencySymbol}
        error={errors.outputPrice}
        onChange={(field, value) => onChange(tierIndex, field, value)}
        onCommit={(field, value) => onCommit(tierIndex, field, value)}
      />
      <TierPriceField
        tierIndex={tierIndex}
        field="cacheReadPrice"
        label={t('models.price.cache_read')}
        ariaLabel={fieldLabel(t('models.price.cache_read'))}
        value={tier.cacheReadPrice}
        currencySymbol={currencySymbol}
        error={errors.cacheReadPrice}
        onChange={(field, value) => onChange(tierIndex, field, value)}
        onCommit={(field, value) => onCommit(tierIndex, field, value)}
      />
      <TierPriceField
        tierIndex={tierIndex}
        field="cacheWritePrice"
        label={t('models.price.cache_write')}
        ariaLabel={fieldLabel(t('models.price.cache_write'))}
        value={tier.cacheWritePrice}
        currencySymbol={currencySymbol}
        error={errors.cacheWritePrice}
        onChange={(field, value) => onChange(tierIndex, field, value)}
        onCommit={(field, value) => onCommit(tierIndex, field, value)}
      />
    </div>
  )
}

function getPricingErrorMessage(error: ModelPricingDraftError | undefined, t: TFunction) {
  switch (error) {
    case 'invalidPrice':
      return t('models.price.validation_price')
    case 'invalidMinInputTokens':
      return t('models.price.validation_min_input_tokens')
    case 'minInputTokensNotIncreasing':
      return t('models.price.validation_min_input_tokens_order')
    default:
      return undefined
  }
}

function translateErrors(errors: ModelPricingDraftErrors, t: TFunction) {
  return errors.map(
    (tierErrors) =>
      Object.fromEntries(
        Object.entries(tierErrors).map(([field, error]) => [field, getPricingErrorMessage(error, t)])
      ) as Partial<Record<ModelPricingDraftField, string>>
  )
}

export function ModelPricingFields({
  pricing,
  retrySave,
  tierIds,
  protectedTierIds,
  onCommit
}: ModelPricingFieldsProps) {
  const { t } = useTranslation()
  const [unit, setUnit] = useState<'token' | 'image'>(() =>
    getModelImagePriceDraft(pricing) === '' ? 'token' : 'image'
  )
  const [imagePrice, setImagePrice] = useState(() => getModelImagePriceDraft(pricing))
  const [imageError, setImageError] = useState<ModelPricingDraftError>()
  const currencySymbol = getModelPricingCurrencySymbol(pricing)
  const [blockedCurrency, setBlockedCurrency] = useState<ModelPricingCurrencySymbol | null>(null)
  const [draft, setDraft] = useState<ModelPricingDraft>(() => ({
    tiers: createModelPricingDraft(pricing).tiers.map((tier, index) => ({ ...tier, draftId: tierIds[index] }))
  }))
  const [errors, setErrors] = useState<ModelPricingDraftErrors>(() => draft.tiers.map(() => ({})))

  const commitImagePrice = (nextPrice?: string, nextCurrencySymbol = currencySymbol) => {
    const result = buildModelImagePricing(pricing, nextCurrencySymbol, nextPrice)
    if (nextPrice !== undefined) setImageError(result.error)
    if (result.pricing) onCommit(result.pricing, tierIds)
  }

  const commitDraft = useCallback(
    (nextDraft: ModelPricingDraft, nextCurrencySymbol: ModelPricingCurrencySymbol = currencySymbol) => {
      // A timed-out tier can still be saved by the main process. Only discard definite failures.
      const tiers = nextDraft.tiers.map((tier) =>
        tier.draftId && (protectedTierIds.has(tier.draftId) || (!retrySave && tierIds.includes(tier.draftId)))
          ? { ...tier, draftId: undefined }
          : tier
      )
      const result = buildModelPricingFromDraft(pricing, { tiers }, nextCurrencySymbol)
      setErrors(result.errors)
      if (!result.pricing) {
        return false
      }

      setBlockedCurrency(null)
      const normalizedDraft = createModelPricingDraft(result.pricing)
      const submitted = nextDraft.tiers.slice(0, normalizedDraft.tiers.length)
      if (
        retrySave ||
        nextCurrencySymbol !== currencySymbol ||
        !isEqual(normalizedDraft, createModelPricingDraft(pricing))
      ) {
        onCommit(
          result.pricing,
          submitted.map((tier) => tier.draftId)
        )
      } else if (submitted.some((tier, index) => tier.draftId !== tierIds[index])) {
        // Replacing a tier with an identical row needs no write. Keep the original row's save status.
        setDraft({
          tiers: [
            ...submitted.map((tier, index) => ({ ...tier, draftId: tierIds[index] })),
            ...nextDraft.tiers.slice(submitted.length)
          ]
        })
      }
      return true
    },
    [currencySymbol, onCommit, pricing, retrySave, protectedTierIds, tierIds]
  )

  const handleTierChange = useCallback((tierIndex: number, field: ModelPricingDraftField, value: string) => {
    setDraft((current) => updateModelPricingTier(current, tierIndex, field, value))
    setErrors((current) => clearModelPricingDraftError(current, tierIndex, field))
  }, [])

  const handleTierCommit = useCallback(
    (tierIndex: number, field: ModelPricingDraftField, value: string) => {
      // Commit the next draft rather than the rendered one: `setDraft` above has
      // not taken effect yet in this tick.
      const nextDraft = updateModelPricingTier(draft, tierIndex, field, value)
      setDraft(nextDraft)
      setErrors((current) => clearModelPricingDraftError(current, tierIndex, field))
      commitDraft(nextDraft)
    },
    [commitDraft, draft]
  )

  const handleAddTier = useCallback(() => {
    setDraft((current) => appendModelPricingTier(current))
    setErrors((current) => [...current, {}])
  }, [])

  const handleRemoveTier = useCallback(
    (tierIndex: number) => {
      const nextDraft = removeModelPricingTier(draft, tierIndex)
      setDraft(() => nextDraft)
      setErrors((current) => current.filter((_, index) => index !== tierIndex))
      commitDraft(nextDraft)
    },
    [commitDraft, draft]
  )

  const translatedErrors = translateErrors(errors, t)

  return (
    <>
      <ProviderField
        title={t('models.price.currency')}
        titleClassName={drawerClasses.fieldTitle}
        help={
          blockedCurrency && (
            <div id="model-pricing-currency-error" role="alert" className={drawerClasses.errorText}>
              {t('models.price.currency_save_blocked', { currency: blockedCurrency })}
            </div>
          )
        }>
        <div className={drawerClasses.inlineRow}>
          <Select
            value={currencySymbol}
            onValueChange={(nextValue) => {
              if (!isModelPricingCurrencySymbol(nextValue)) {
                return
              }

              if (unit === 'image') {
                commitImagePrice(undefined, nextValue)
                setBlockedCurrency(null)
              } else if (!commitDraft(draft, nextValue)) {
                setBlockedCurrency(nextValue !== currencySymbol ? nextValue : null)
              }
            }}>
            <SelectTrigger
              aria-label={t('models.price.currency')}
              aria-invalid={Boolean(blockedCurrency)}
              aria-describedby={blockedCurrency ? 'model-pricing-currency-error' : undefined}
              className={drawerClasses.selectTrigger}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={drawerClasses.selectContent}>
              {MODEL_PRICING_CURRENCY_SYMBOLS.map((symbol) => (
                <SelectItem key={symbol} value={symbol}>
                  {symbol}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </ProviderField>

      <ProviderField
        title={t('models.price.unit')}
        titleClassName={drawerClasses.fieldTitle}
        help={<div className={drawerClasses.helpText}>{t('models.price.unit_help')}</div>}>
        <Select
          value={unit}
          onValueChange={(value) => {
            if (value === 'token' || value === 'image') {
              setUnit(value)
              setBlockedCurrency(null)
            }
          }}>
          <SelectTrigger aria-label={t('models.price.unit')} className={drawerClasses.selectTrigger}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent className={drawerClasses.selectContent}>
            <SelectItem value="token">{t('models.price.million_tokens')}</SelectItem>
            <SelectItem value="image">{t('models.price.image')}</SelectItem>
          </SelectContent>
        </Select>
      </ProviderField>

      {unit === 'image' ? (
        <ProviderField
          title={t('models.price.per_image')}
          titleClassName={drawerClasses.fieldTitle}
          help={
            <div
              id="model-image-price-help"
              role={imageError ? 'alert' : undefined}
              className={imageError ? drawerClasses.errorText : drawerClasses.helpText}>
              {getPricingErrorMessage(imageError, t) ?? t('models.price.image_help')}
            </div>
          }>
          <div className={drawerClasses.responsiveValueRow}>
            <InputNumber
              aria-label={t('models.price.per_image')}
              aria-invalid={Boolean(imageError)}
              aria-describedby="model-image-price-help"
              value={imagePrice === '' ? null : Number(imagePrice)}
              className={drawerClasses.input}
              onValueChange={(value) => {
                setImagePrice(value === null ? '' : String(value))
                setImageError(undefined)
              }}
              onBlur={(value) => {
                const nextPrice = value === null ? '' : String(value)
                setImagePrice(nextPrice)
                if (nextPrice !== getModelImagePriceDraft(pricing)) commitImagePrice(nextPrice)
              }}
            />
            <span className={drawerClasses.valueSuffix}>
              {currencySymbol} / {t('models.price.image')}
            </span>
          </div>
        </ProviderField>
      ) : (
        <>
          <div className={drawerClasses.helpText}>{t('models.price.cache_fallback_help')}</div>

          <div className="space-y-3.5">
            {draft.tiers.map((tier, tierIndex) => (
              <ModelPricingTierFields
                key={tierIndex}
                tier={tier}
                tierIndex={tierIndex}
                currencySymbol={currencySymbol}
                errors={translatedErrors[tierIndex] ?? {}}
                onChange={handleTierChange}
                onCommit={handleTierCommit}
                onRemove={handleRemoveTier}
              />
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            className="h-auto w-full gap-1.5 rounded-md border-border-subtle border-dashed py-2 text-muted-foreground text-xs shadow-none hover:border-border-strong hover:bg-accent/40 hover:text-foreground"
            onClick={handleAddTier}>
            <Plus aria-hidden className="size-3.5" />
            {t('models.price.add_tier')}
          </Button>
        </>
      )}
    </>
  )
}
