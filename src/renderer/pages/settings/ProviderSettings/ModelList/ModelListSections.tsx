import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@cherrystudio/ui'
import LoadingIcon from '@renderer/components/icons/LoadingIcon'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { useModels } from '@renderer/hooks/useModel'
import { cherryInAvailabilityService } from '@renderer/services/cherryInAvailabilityService'
import { isCherryInModelTarget } from '@renderer/utils/cherryInModelAvailability'
import { cn } from '@renderer/utils/style'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import type { ModelWithStatus } from '../types/healthCheck'
import { isModelCompletelyFailed } from '../utils/healthCheck'
import { useModelHealthStatus } from './modelHealthStatusCache'
import ModelListGroup from './ModelListGroup'
import { useModelListHealthRun } from './modelListHealthContext'
import ModelListItem from './ModelListItem'
import type { ModelListGroupSection } from './useProviderModelList'

const MODEL_LIST_GROUP_ROW_ESTIMATE = 38
const MODEL_LIST_MODEL_ROW_ESTIMATE = 44
// A stable row keeps group spacing from moving between measured rows when a group collapses.
const MODEL_LIST_GROUP_SEPARATOR_HEIGHT = 10

type HealthAwareModelListItemProps = Omit<React.ComponentProps<typeof ModelListItem>, 'modelStatus'> & {
  failedModelIds?: ReadonlySet<string>
}

const HealthAwareModelListItem: React.FC<HealthAwareModelListItemProps> = ({ failedModelIds, ...props }) => {
  const { apiKeyEntries, savingKeyId, toggleApiKey } = useModelListHealthRun()
  const modelStatus = useModelHealthStatus(props.model.id)
  return (
    <ModelListItem
      {...props}
      modelStatus={modelStatus}
      failedModelIds={failedModelIds}
      apiKeyEntries={apiKeyEntries}
      savingKeyId={savingKeyId}
      onToggleApiKey={toggleApiKey}
    />
  )
}

interface ModelListSectionsProps {
  scrollElement?: HTMLDivElement | null
  provider?: Provider
  isLoading: boolean
  hasNoModels: boolean
  hasVisibleModels: boolean
  enabledSections: ModelListGroupSection[]
  disabled: boolean
  pendingModelIds: Set<string>
  defaultModelIds: Set<UniqueModelId>
  onEditModel: (model: Model) => void
  onDeleteModel?: (model: Model) => Promise<void>
  onDeleteModels?: (models: Model[]) => Promise<void>
  bulkActionDisabled?: boolean
  expansionCommand?: { expanded: boolean; version: number }
  onContinueApiSetup?: () => void
  onViewAlternatives?: (model: Model) => void
  onOpenProviderDetails?: () => void
}

type ModelListVirtualRow =
  | {
      type: 'group'
      key: string
      groupName: string
      items: ModelListGroupSection['items']
      defaultOpen: boolean
      open: boolean
    }
  | {
      type: 'model'
      key: string
      model: Model
      isLastInGroup: boolean
    }
  | {
      type: 'separator'
      key: string
    }

const ModelListSections: React.FC<ModelListSectionsProps> = ({
  scrollElement,
  provider,
  isLoading,
  hasNoModels,
  hasVisibleModels,
  enabledSections,
  disabled,
  pendingModelIds,
  defaultModelIds,
  onEditModel,
  onDeleteModel,
  onDeleteModels,
  bulkActionDisabled,
  expansionCommand,
  onContinueApiSetup,
  onViewAlternatives,
  onOpenProviderDetails
}) => {
  const { t } = useTranslation()
  const { completedModelStatuses, singleModelResult } = useModelListHealthRun()
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({})
  // Full-catalog failure evidence for alternative suggestions. Alternatives rank
  // the entire provider catalog, so exclusions must too: a search that filters
  // `enabledSections` must not let failed models outside the search occupy
  // recommendation slots. The persistent summary is the base (survives dialog
  // reopen/navigation); volatile results override per model by `checkedAt`, so a
  // successful retry clears a stale batch failure even after the dialog clears
  // its own result, and an older batch failure never hides a recovered model.
  // Single-key failures while other keys are enabled are key-specific, not
  // model-wide, and never exclude.
  const { models: providerModels } = useModels(provider?.id ? { providerId: provider.id } : undefined, {
    fetchEnabled: true
  })
  const failedModelIds = useMemo(() => {
    const catalog =
      providerModels.length > 0
        ? providerModels
        : enabledSections.flatMap((section) => section.items.map((item) => item.model))
    const latest = new Map<string, { kind: 'failed' | 'ok'; checkedAt: number }>()
    for (const model of catalog) {
      if (!isCherryInModelTarget(model, provider)) continue
      const summary = cherryInAvailabilityService.readValid(model, provider)
      if (summary) latest.set(model.id, { kind: summary.kind, checkedAt: summary.checkedAt })
    }
    const reconcileVolatile = (status: ModelWithStatus) => {
      if (!isCherryInModelTarget(status.model, provider)) return
      if (status.kind === 'checking' || status.kind === 'skipped') return
      if (status.kind === 'failed') {
        if (status.allEnabledCredentialsChecked === false) return
        if (!isModelCompletelyFailed(status)) return
      }
      const checkedAt = status.checkedAt ?? 0
      const current = latest.get(status.model.id)
      if (current && current.checkedAt > checkedAt) return
      latest.set(status.model.id, { kind: status.kind === 'ok' ? 'ok' : 'failed', checkedAt })
    }
    for (const status of completedModelStatuses) {
      reconcileVolatile(status)
    }
    if (singleModelResult) {
      reconcileVolatile(singleModelResult)
    }
    const ids = new Set<string>()
    for (const [modelId, evidence] of latest) {
      if (evidence.kind === 'failed') ids.add(modelId)
    }
    return ids
  }, [completedModelStatuses, enabledSections, provider, providerModels, singleModelResult])

  useEffect(() => {
    if (!expansionCommand) {
      return
    }

    setGroupOpenOverrides(
      Object.fromEntries(enabledSections.map(({ groupName }) => [groupName, expansionCommand.expanded]))
    )
  }, [enabledSections, expansionCommand])

  const toggleGroupOpen = useCallback((groupName: string, defaultOpen: boolean) => {
    setGroupOpenOverrides((current) => ({
      ...current,
      [groupName]: !(current[groupName] ?? defaultOpen)
    }))
  }, [])

  const virtualRows = useMemo<ModelListVirtualRow[]>(() => {
    return enabledSections.flatMap(({ groupName, items }, index) => {
      const defaultOpen = index <= 5
      const open = groupOpenOverrides[groupName] ?? defaultOpen
      const groupRow: ModelListVirtualRow = {
        type: 'group',
        key: `group:${groupName}`,
        groupName,
        items,
        defaultOpen,
        open
      }
      const separatorRow: ModelListVirtualRow = {
        type: 'separator',
        key: `separator:${groupName}`
      }

      if (!open) {
        return [groupRow, separatorRow]
      }

      return [
        groupRow,
        ...items.map(
          ({ model }, modelIndex): ModelListVirtualRow => ({
            type: 'model',
            key: `model:${model.id}`,
            model,
            isLastInGroup: modelIndex === items.length - 1
          })
        ),
        separatorRow
      ]
    })
  }, [enabledSections, groupOpenOverrides])

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-6">
        <LoadingIcon color="var(--muted-foreground)" />
      </div>
    )
  }

  if (hasNoModels) {
    return (
      <EmptyState
        compact
        title={t('settings.models.empty')}
        description={t(
          onContinueApiSetup ? 'settings.provider.api_setup.models_empty_hint' : 'settings.models.empty_hint'
        )}
        actionLabel={onContinueApiSetup ? t('settings.provider.api_setup.continue_models') : undefined}
        onAction={onContinueApiSetup}
        className="min-h-40"
      />
    )
  }

  if (!hasVisibleModels) {
    return <div className={modelListClasses.emptyState}>{t('common.no_results')}</div>
  }

  return (
    <DynamicVirtualList
      externalScrollElement={scrollElement}
      list={virtualRows}
      className={modelListClasses.listScroller}
      role="list"
      estimateSize={(index) => {
        const row = virtualRows[index]
        if (row?.type === 'group') return MODEL_LIST_GROUP_ROW_ESTIMATE
        if (row?.type === 'separator') return MODEL_LIST_GROUP_SEPARATOR_HEIGHT
        return MODEL_LIST_MODEL_ROW_ESTIMATE
      }}
      overscan={10}
      getItemKey={(index) => virtualRows[index]?.key ?? index}>
      {(row) => {
        if (row.type === 'separator') {
          return <div aria-hidden style={{ height: MODEL_LIST_GROUP_SEPARATOR_HEIGHT }} />
        }

        if (row.type === 'group') {
          return (
            <ModelListGroup
              groupName={row.groupName}
              items={row.items}
              defaultOpen={row.defaultOpen}
              open={row.open}
              disabled={disabled}
              bulkActionDisabled={bulkActionDisabled}
              pendingModelIds={pendingModelIds}
              defaultModelIds={defaultModelIds}
              onDeleteModels={onDeleteModels}
              onToggleOpen={() => toggleGroupOpen(row.groupName, row.defaultOpen)}
            />
          )
        }

        const Item = row.model.providerId === LOCAL_LLM_PROVIDER_ID ? ModelListItem : HealthAwareModelListItem
        return (
          <div
            className={cn(modelListClasses.virtualModelRow, row.isLastInGroup && modelListClasses.virtualModelRowLast)}>
            <Item
              provider={provider}
              model={row.model}
              failedModelIds={failedModelIds}
              onEdit={onEditModel}
              onDelete={onDeleteModel}
              disabled={disabled || pendingModelIds.has(row.model.id)}
              isDefaultModel={defaultModelIds.has(row.model.id)}
              onViewAlternatives={onViewAlternatives}
              onOpenProviderDetails={onOpenProviderDetails ? () => onOpenProviderDetails() : undefined}
            />
          </div>
        )
      }}
    </DynamicVirtualList>
  )
}

export default ModelListSections
