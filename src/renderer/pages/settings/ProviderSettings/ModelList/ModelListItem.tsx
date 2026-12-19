import { Bolt, Minus } from 'lucide-react'
import React, { memo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import ModelListRow from '@renderer/components/ModelListRow'
import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { isModelCompletelyFailed } from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import { toast } from '@renderer/services/toast'
import { isCherryInModelTarget } from '@renderer/utils/cherryInModelAvailability'
import type { Model } from '@shared/data/types/model'
import type { ApiKeyEntry, Provider } from '@shared/data/types/provider'

import { FreeTrialModelTag } from '../components/FreeTrialModelTag'
import ModelTagsWithLabel from '../components/ModelTagsWithLabel'
import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import { getCherryInFallbackStatus } from '../utils/cherryInAvailabilitySync'
import { getModelOperationErrorMessage } from './errorMessage'
import ModelCheckStatus from './ModelCheckStatus'

interface ModelListItemProps {
  ref?: React.RefObject<HTMLDivElement>
  model: Model
  provider?: Provider
  disabled?: boolean
  isDefaultModel?: boolean
  modelStatus?: ModelWithStatus
  failedModelIds?: ReadonlySet<string>
  apiKeyEntries?: readonly ApiKeyEntry[]
  savingKeyId?: string | null
  onToggleApiKey?: (keyId: string, enabled: boolean) => Promise<void>
  onEdit: (model: Model) => void
  onDelete: (model: Model) => Promise<void>
  onViewAlternatives?: (model: Model) => void
  onOpenProviderDetails?: (provider: Provider) => void
}

const ModelListItem: React.FC<ModelListItemProps> = ({
  ref,
  model,
  provider,
  disabled,
  isDefaultModel,
  modelStatus,
  failedModelIds,
  apiKeyEntries = [],
  savingKeyId = null,
  onToggleApiKey,
  onEdit,
  onDelete,
  onViewAlternatives,
  onOpenProviderDetails
}) => {
  const { t } = useTranslation()
  const deleteTooltip = isDefaultModel
    ? t('settings.models.manage.default_model_cannot_remove')
    : t('settings.models.manage.remove_model')

  const handleEdit = useCallback(() => {
    onEdit(model)
  }, [model, onEdit])

  const handleDelete = useCallback(() => {
    void onDelete(model).catch((error) => {
      toast.error(
        getModelOperationErrorMessage(error, {
          fallback: t('settings.models.manage.operation_failed'),
          modelInUseByKnowledgeBase: t('settings.models.manage.model_in_use_by_knowledge_base'),
          modelInUseAsDefault: t('settings.models.manage.sync_apply_default_in_use')
        })
      )
    })
  }, [model, onDelete, t])

  const isCherryInTarget = isCherryInModelTarget(model, provider)
  // Metadata-backed explanation before any probe: a deprecated row without a
  // check result still mounts the popover (no timestamp) with reason + alternatives.
  // Otherwise the persistent summary backs the row when the volatile result is
  // gone (e.g. after a provider switch), so guidance never disappears while the
  // selector still disables the model.
  const fallbackStatus = isCherryInTarget ? getCherryInFallbackStatus(model, provider) : undefined
  // A single-key failure while other keys are enabled is key-specific, not
  // model-wide: it must not shadow a persistent complete failure that still
  // disables the row in the selector. Prefer the persistent summary then.
  const volatileIsIncompleteFailure =
    modelStatus?.kind === 'failed' && modelStatus.allEnabledCredentialsChecked === false
  // A skipped row ran no probe, so it carries no evidence that could
  // supersede a prior complete failure: the persistent summary still backs
  // the row (and the selector) instead of the skipped state hiding it. A
  // metadata-deprecated skipped row keeps its skipped status — ModelCheckStatus
  // renders the retired explanation from metadata alongside the skip reason.
  const volatileIsSkippedWithoutMetadata = modelStatus?.kind === 'skipped' && model.isDeprecated !== true
  const effectiveModelStatus: ModelWithStatus | undefined =
    ((volatileIsIncompleteFailure || volatileIsSkippedWithoutMetadata) && fallbackStatus
      ? fallbackStatus
      : modelStatus) ??
    (isCherryInTarget && model.isDeprecated === true
      ? {
          kind: 'failed',
          model,
          status: HealthStatus.FAILED,
          keyResults: [],
          checking: false
        }
      : undefined) ??
    fallbackStatus

  const isCherryInFailedStatus =
    effectiveModelStatus != null &&
    effectiveModelStatus.kind !== 'skipped' &&
    effectiveModelStatus.kind !== 'checking' &&
    effectiveModelStatus.kind === 'failed' &&
    effectiveModelStatus.allEnabledCredentialsChecked !== false &&
    isModelCompletelyFailed(effectiveModelStatus)
  // Skipped rows preserve their skipped state (no probe ran) and never earn
  // the badge from probe evidence. Deprecated CherryIN rows are unavailable
  // by metadata even before a probe; failed rows only when every credential
  // failed. While a recheck is in flight the prior completed failure still
  // backs the badge until a completed probe supersedes it.
  const isCherryInUnavailable =
    isCherryInTarget &&
    (model.isDeprecated === true ||
      isCherryInFailedStatus ||
      (effectiveModelStatus?.kind === 'checking' && fallbackStatus != null))

  return (
    <ModelListRow ref={ref} model={model}>
      <div className={modelListClasses.rowActionsCluster}>
        <div className={modelListClasses.rowCapabilityStrip}>
          <div className={modelListClasses.rowCapabilityTagCluster}>
            <ModelTagsWithLabel model={model} provider={provider} size={12} style={{ flexWrap: 'nowrap' }} />
          </div>
          <FreeTrialModelTag modelId={model.id} providerId={model.providerId} />
          {isCherryInUnavailable ? (
            <span className="inline-flex h-5 items-center rounded-full border border-error/30 bg-error/10 px-2 font-medium text-error text-[11px]">
              {t('settings.models.check.unavailable.badge')}
            </span>
          ) : null}
        </div>
        <div className={modelListClasses.rowInlineActions}>
          {effectiveModelStatus && onToggleApiKey ? (
            <ModelCheckStatus
              result={effectiveModelStatus}
              apiKeyEntries={apiKeyEntries}
              savingKeyId={savingKeyId}
              onToggleKey={onToggleApiKey}
              provider={provider}
              failedModelIds={failedModelIds}
              onViewAlternatives={onViewAlternatives}
              onOpenProviderDetails={provider ? () => onOpenProviderDetails?.(provider) : undefined}
            />
          ) : null}
          <Tooltip content={t('common.settings')} placement="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={modelListClasses.rowActionButton}
              aria-label={t('common.settings')}
              disabled={disabled}
              onClick={handleEdit}>
              <Bolt className="size-4" />
            </Button>
          </Tooltip>
          <Tooltip content={deleteTooltip} placement="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={`${modelListClasses.rowActionButton} ${modelListClasses.rowDangerActionButton}`}
              aria-label={t('settings.models.manage.remove_model')}
              disabled={disabled || isDefaultModel}
              onClick={handleDelete}>
              <Minus className="size-4" />
            </Button>
          </Tooltip>
        </div>
      </div>
    </ModelListRow>
  )
}

export default memo(ModelListItem)
