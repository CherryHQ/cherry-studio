import type React from 'react'
import { useCallback, useEffect, useState } from 'react'

import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'

import { useProviderMeta } from '../hooks/providerSetting/useProviderMeta'
import { LocalModelSettingsDrawer } from '../LocalModelSettingsDrawer'
import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import type { ModelWithStatus } from '../types/healthCheck'
import { EditModelDrawer } from './ModelDrawer'
import ModelListHeader from './ModelListHeader'
import ModelListSections from './ModelListSections'
import { useProviderModelList } from './useProviderModelList'

interface ProviderModelListProps {
  scrollElement?: HTMLDivElement | null
  providerId: string
  disabled: boolean
  completedModelStatuses?: readonly ModelWithStatus[]
  onContinueApiSetup?: () => void
  actions?: (state: { disabled: boolean; hasVisibleModels: boolean }) => React.ReactNode
}

const ProviderModelList: React.FC<ProviderModelListProps> = ({
  scrollElement,
  providerId,
  disabled,
  completedModelStatuses,
  onContinueApiSetup,
  actions
}) => {
  const [groupExpansionCommand, setGroupExpansionCommand] = useState({ expanded: true, version: 0 })
  const modelList = useProviderModelList({
    providerId,
    disabled,
    completedModelStatuses
  })
  const providerMeta = useProviderMeta(providerId)
  const isLocalProvider = providerId === LOCAL_LLM_PROVIDER_ID
  const editingModel = modelList.editDrawer.model
  const localModel =
    isLocalProvider && editingModel
      ? {
          bundleId: editingModel.id.startsWith(`${LOCAL_LLM_PROVIDER_ID}::`)
            ? editingModel.id.slice(LOCAL_LLM_PROVIDER_ID.length + 2)
            : editingModel.id,
          name: editingModel.name
        }
      : undefined
  const showContinueApiSetup =
    providerMeta.isApiKeyFieldVisible &&
    providerMeta.provider?.authOptional !== true &&
    providerMeta.provider?.apiKeys.some((entry) => entry.isEnabled) === true
  const toolbarDisabled = disabled
  const toggleGroupsExpanded = useCallback(() => {
    setGroupExpansionCommand((current) => ({
      expanded: !current.expanded,
      version: current.version + 1
    }))
  }, [])

  const handleViewAlternatives = useCallback(
    (alternative: { name: string }) => {
      modelList.header.setSelectedFilter('all')
      modelList.header.setSearchText(alternative.name)
    },
    [modelList.header]
  )

  const handleOpenProviderDetails = useCallback(() => {
    const url = providerMeta.modelsWebsite || providerMeta.docsWebsite
    if (url) window.open(url, '_blank', 'noopener,noreferrer')
  }, [providerMeta.docsWebsite, providerMeta.modelsWebsite])

  useEffect(() => {
    if (!modelList.header.searchText.trim()) {
      return
    }

    setGroupExpansionCommand((current) => {
      if (current.expanded) {
        return current
      }

      return {
        expanded: true,
        version: current.version + 1
      }
    })
  }, [modelList.header.searchText])

  return (
    <>
      <div className={modelListClasses.headerBlock}>
        <ModelListHeader
          providerId={providerId}
          hasNoModels={modelList.header.hasNoModels}
          searchText={modelList.header.searchText}
          setSearchText={modelList.header.setSearchText}
          selectedFilter={modelList.header.selectedFilter}
          setSelectedFilter={modelList.header.setSelectedFilter}
          typeCounts={modelList.header.typeCounts}
          failedModelCount={modelList.header.failedModelCount}
          groupsExpanded={groupExpansionCommand.expanded}
          onToggleGroupsExpanded={toggleGroupsExpanded}
          docsWebsite={isLocalProvider ? undefined : providerMeta.docsWebsite}
          modelsWebsite={isLocalProvider ? undefined : providerMeta.modelsWebsite}
          actions={actions?.({
            disabled: toolbarDisabled,
            hasVisibleModels: modelList.header.hasVisibleModels
          })}
        />
        <ModelListSections
          scrollElement={scrollElement}
          provider={providerMeta.provider}
          isLoading={modelList.sections.isLoading}
          hasNoModels={modelList.sections.hasNoModels}
          hasVisibleModels={modelList.sections.hasVisibleModels}
          enabledSections={modelList.sections.enabledSections}
          disabled={modelList.sections.disabled}
          pendingModelIds={modelList.sections.pendingModelIds}
          defaultModelIds={modelList.sections.defaultModelIds}
          onEditModel={modelList.sections.onEditModel}
          onDeleteModel={isLocalProvider ? undefined : modelList.sections.onDeleteModel}
          onDeleteModels={isLocalProvider ? undefined : modelList.sections.onDeleteModels}
          bulkActionDisabled={toolbarDisabled}
          expansionCommand={groupExpansionCommand}
          onContinueApiSetup={showContinueApiSetup ? onContinueApiSetup : undefined}
          onViewAlternatives={handleViewAlternatives}
          onOpenProviderDetails={handleOpenProviderDetails}
        />
      </div>
      {localModel && (
        <LocalModelSettingsDrawer
          key={localModel.bundleId}
          modelId={localModel.bundleId}
          name={localModel.name}
          onClose={modelList.editDrawer.onClose}
        />
      )}
      {!isLocalProvider && (
        <EditModelDrawer
          providerId={providerId}
          open={modelList.editDrawer.open}
          model={modelList.editDrawer.model}
          onClose={modelList.editDrawer.onClose}
        />
      )}
    </>
  )
}

export default ProviderModelList
