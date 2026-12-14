import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@cherrystudio/ui'
import LoadingIcon from '@renderer/components/icons/LoadingIcon'
import { readValidCherryInAvailability } from '@renderer/components/cherryIn/cherryInAvailabilityCache'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { cn } from '@renderer/utils/style'
import { isCherryInModelTarget } from '@renderer/utils/cherryInModelAvailability'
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
  const modelStatus = useModelHealthStatus(props.model.id)
  return <ModelListItem {...props} modelStatus={modelStatus} failedModelIds={failedModelIds} />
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
  onDeleteModel: (model: Model) => Promise<void>
  onDeleteModels: (models: Model[]) => Promise<void>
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
  const { apiKeyEntries, savingKeyId, toggleApiKey, completedModelStatuses, singleModelResult } =
    useModelListHealthRun()
  const [groupOpenOverrides, setGroupOpenOverrides] = useState<Record<string, boolean>>({})
  // Current failure evidence for alternative suggestions. The persistent summary
  // is the base: it survives dialog reopen/navigation, and a successful retry
  // clears it (recorded as `ok`). Volatile results then override per model —
  // `ok` clears a stale batch failure, a complete failure adds newer evidence —
  // so recovered alternatives are never hidden and failed ones never suggested.
  const failedModelIds = useMemo(() => {
    const ids = new Set<string>()
    for (const section of enabledSections) {
      for (const { model } of section.items) {
        if (!isCherryInModelTarget(model, provider)) continue
        if (readValidCherryInAvailability(model)?.kind === 'failed') ids.add(model.id)
      }
    }
    const reconcileVolatile = (status: ModelWithStatus) => {
      if (status.kind === 'ok') ids.delete(status.model.id)
      else if (isModelCompletelyFailed(status)) ids.add(status.model.id)
    }
    for (const status of completedModelStatuses) {
      reconcileVolatile(status)
    }
    if (singleModelResult) {
      reconcileVolatile(singleModelResult)
    }
    return ids
  }, [completedModelStatuses, enabledSections, provider, singleModelResult])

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

        return (
          <div
            className={cn(modelListClasses.virtualModelRow, row.isLastInGroup && modelListClasses.virtualModelRowLast)}>
            <HealthAwareModelListItem
              provider={provider}
              model={row.model}
              failedModelIds={failedModelIds}
              apiKeyEntries={apiKeyEntries}
              savingKeyId={savingKeyId}
              onToggleApiKey={toggleApiKey}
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
