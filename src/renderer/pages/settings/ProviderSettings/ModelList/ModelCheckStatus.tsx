import { CheckCircle2, CircleAlert, CircleX, Info, Loader2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { useModels } from '@renderer/hooks/useModel'
import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { isModelCompletelyFailed } from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import { cherryInAvailabilityService } from '@renderer/services/cherryInAvailabilityService'
import { healthCheckErrorToDisplayString } from '@renderer/services/modelHealthCheck'
import {
  classifyCherryInUnavailable,
  findCompatibleCherryInAlternatives,
  getCherryInStructuredStatus,
  getCherryInTerminalError,
  isCherryInModelTarget,
  type CherryInUnavailableReason
} from '@renderer/utils/cherryInModelAvailability'
import type { Model } from '@shared/data/types/model'
import type { ApiKeyEntry, Provider } from '@shared/data/types/provider'

import ApiKeyCheckResults from './ApiKeyCheckResults'

const CHERRYIN_REASON_I18N_KEYS: Record<CherryInUnavailableReason, string> = {
  retired: 'settings.models.check.unavailable.retired',
  free_tier_changed: 'settings.models.check.unavailable.free_tier_changed',
  temporary: 'settings.models.check.unavailable.temporary',
  unknown: 'settings.models.check.unavailable.unknown'
}

interface ModelCheckStatusProps {
  result: ModelWithStatus
  apiKeyEntries: readonly ApiKeyEntry[]
  savingKeyId: string | null
  onToggleKey: (keyId: string, enabled: boolean) => Promise<void>
  provider?: Provider
  failedModelIds?: ReadonlySet<string>
  onViewAlternatives?: (model: Model) => void
  onOpenProviderDetails?: () => void
}

function CherryInUnavailableBlock({
  result,
  provider,
  failedModelIds,
  onViewAlternatives,
  onOpenProviderDetails
}: {
  result: ModelWithStatus
  provider?: Provider
  failedModelIds?: ReadonlySet<string>
  onViewAlternatives?: (model: Model) => void
  onOpenProviderDetails?: () => void
}) {
  const { t, i18n } = useTranslation()
  const { models: providerModels } = useModels({ providerId: result.model.providerId }, { fetchEnabled: true })
  // The parent derives exclusions from the visible (possibly searched) sections,
  // while alternatives rank the full provider catalog: union both so failed
  // models outside the current search can never occupy recommendation slots.
  const effectiveFailedIds = useMemo(() => {
    const ids = new Set(failedModelIds ?? [])
    for (const candidate of providerModels) {
      if (candidate.id === result.model.id) continue
      if (cherryInAvailabilityService.readValid(candidate, provider)?.kind === 'failed') ids.add(candidate.id)
    }
    return ids
  }, [failedModelIds, provider, providerModels, result.model.id])
  const explanation = useMemo(() => {
    const firstFailed =
      result.kind === 'failed'
        ? (result.keyResults.find((key) => key.kind === 'failed')?.error ?? result.error)
        : undefined
    const terminal = getCherryInTerminalError(firstFailed) ?? firstFailed
    const { status, providerErrorCategory } = getCherryInStructuredStatus(terminal ?? firstFailed)
    const rawText =
      healthCheckErrorToDisplayString(
        (terminal as Parameters<typeof healthCheckErrorToDisplayString>[0]) ?? firstFailed
      ) ?? ''
    const reason = classifyCherryInUnavailable({
      errorText: rawText,
      status,
      providerErrorCategory,
      isDeprecated: result.model.isDeprecated,
      hasReplaceWith: Boolean(result.model.replaceWith)
    })
    const alternatives = findCompatibleCherryInAlternatives({
      unavailable: result.model,
      candidates: providerModels,
      failedModelIds: effectiveFailedIds
    })
    return { rawText, reason, alternatives }
  }, [effectiveFailedIds, providerModels, result])
  const lastCheckedLabel = useMemo(() => {
    if (!result.checkedAt) return null
    try {
      const time = new Intl.DateTimeFormat(i18n?.language, { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(result.checkedAt)
      )
      return t('settings.models.check.unavailable.last_checked', { time })
    } catch {
      return null
    }
  }, [i18n?.language, result.checkedAt, t])

  return (
    <div className="mb-3 rounded-lg border border-border-subtle bg-muted/30 p-3">
      <div className="font-medium text-xs">{t('settings.models.check.unavailable.title')}</div>
      <p className="mt-1 text-muted-foreground text-xs">{t(CHERRYIN_REASON_I18N_KEYS[explanation.reason])}</p>
      {lastCheckedLabel ? <p className="mt-1 text-muted-foreground text-xs">{lastCheckedLabel}</p> : null}
      <p className="mt-1 text-muted-foreground text-xs">{t('settings.models.check.unavailable.free_disclaimer')}</p>
      {explanation.alternatives.length > 0 ? (
        <div className="mt-2">
          <div className="mb-1 font-medium text-xs">{t('settings.models.check.unavailable.view_alternatives')}</div>
          <div className="flex flex-wrap gap-1.5">
            {explanation.alternatives.map((alternative) => (
              <Button
                key={alternative.id}
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => onViewAlternatives?.(alternative)}>
                {alternative.name}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="mt-2 flex gap-1.5">
        {onOpenProviderDetails && provider?.websites?.models ? (
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onOpenProviderDetails}>
            {t('settings.models.check.unavailable.details')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function getSkipText(result: Extract<ModelWithStatus, { kind: 'skipped' }>, t: ReturnType<typeof useTranslation>['t']) {
  if (result.skipReason.kind === 'unsupported_probe') return t('settings.models.check.skip_reason_unsupported_probe')
  const output =
    result.skipReason.output === 'image'
      ? t('settings.models.check.generation_output_image')
      : result.skipReason.output === 'video'
        ? t('settings.models.check.generation_output_video')
        : t('settings.models.check.generation_output_audio')
  return t('settings.models.check.skip_reason_generation_cost', {
    output
  })
}

export default function ModelCheckStatus({
  result,
  apiKeyEntries,
  savingKeyId,
  onToggleKey,
  provider,
  failedModelIds,
  onViewAlternatives,
  onOpenProviderDetails
}: ModelCheckStatusProps) {
  const { t } = useTranslation()
  const failedCount = result.keyResults.filter((key) => key.status === HealthStatus.FAILED).length
  const passedCount = result.keyResults.filter((key) => key.status === HealthStatus.SUCCESS).length
  const partial = failedCount > 0 && passedCount > 0
  // Skipped rows never show unavailable guidance on probe evidence (no probe
  // ran). Partial successes stay selectable; only completely failed rows do.
  // A single-key failure while other keys are enabled is key-specific
  // evidence, not model-wide: ordinary requests fall back across enabled
  // keys. Deprecation is metadata, independent of probes and credential
  // coverage: a deprecated row shows the retired explanation even after a
  // single-key pass or a skipped probe (no timestamp then — nothing ran).
  const isCherryInFailed =
    isCherryInModelTarget(result.model, provider) &&
    result.kind !== 'checking' &&
    (result.model.isDeprecated === true ||
      (result.kind !== 'skipped' &&
        result.allEnabledCredentialsChecked !== false &&
        result.kind === 'failed' &&
        isModelCompletelyFailed(result)))

  if (result.kind === 'checking') {
    return (
      <span
        className="inline-flex h-7 items-center gap-1 px-2 text-muted-foreground text-xs"
        aria-label={`${result.model.name}: ${t('settings.models.check.status_checking')}`}>
        <Loader2 className="size-4 text-muted-foreground motion-safe:animate-spin" />
        <span>{t('settings.models.check.status_checking')}</span>
      </span>
    )
  }

  const label =
    result.kind === 'skipped'
      ? t('settings.models.check.status_skipped')
      : result.kind === 'ok'
        ? t('settings.models.check.passed')
        : partial
          ? t('settings.models.check.keys_failed_count', { failed: failedCount, total: result.keyResults.length })
          : t('settings.models.check.failed')
  const Icon = result.kind === 'skipped' ? Info : result.kind === 'ok' ? CheckCircle2 : partial ? CircleAlert : CircleX
  const color =
    result.kind === 'ok'
      ? 'text-success'
      : result.kind === 'skipped'
        ? 'text-muted-foreground'
        : partial
          ? 'text-warning'
          : 'text-error'

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={`h-7 gap-1 px-2 text-xs ${color}`}
          aria-label={`${result.model.name}: ${label}`}>
          <Icon className="size-3.5" />
          <span className="max-w-28 truncate">{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-96 w-96 overflow-y-auto p-3">
        <div className="mb-2 font-medium text-sm">{result.model.name}</div>
        {isCherryInFailed ? (
          <CherryInUnavailableBlock
            result={result}
            provider={provider}
            failedModelIds={failedModelIds}
            onViewAlternatives={onViewAlternatives}
            onOpenProviderDetails={onOpenProviderDetails}
          />
        ) : null}
        {result.kind === 'skipped' ? (
          <p className="whitespace-pre-wrap text-muted-foreground text-xs">{getSkipText(result, t)}</p>
        ) : (
          <>
            {result.kind === 'failed' && result.keyResults.length === 0 && result.error ? (
              <p className="mb-2 whitespace-pre-wrap break-words text-error text-xs">
                {healthCheckErrorToDisplayString(result.error)}
              </p>
            ) : null}
            <ApiKeyCheckResults
              keyResults={result.keyResults}
              apiKeyEntries={apiKeyEntries}
              savingKeyId={savingKeyId}
              onToggleKey={onToggleKey}
            />
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
