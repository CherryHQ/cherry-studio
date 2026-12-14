import type React from 'react'
import { useCallback, useEffect, useState } from 'react'

import { useProviderMeta } from '../hooks/providerSetting/useProviderMeta'
import { modelListClasses } from '../primitives/ProviderSettingsPrimitives'
import { EditModelDrawer } from './ModelDrawer'
import ModelListHeader from './ModelListHeader'
import ModelListSections from './ModelListSections'
import { useProviderModelList } from './useProviderModelList'

interface ProviderModelListProps {
  scrollElement?: HTMLDivElement | null
  providerId: string
  disabled: boolean
  onContinueApiSetup?: () => void
  actions?: (state: { disabled: boolean; hasVisibleModels: boolean }) => React.ReactNode
}

const ProviderModelList: React.FC<ProviderModelListProps> = ({
  scrollElement,
  providerId,
  disabled,
  onContinueApiSetup,
  actions
}) => {
  const [groupExpansionCommand, setGroupExpansionCommand] = useState({ expanded: true, version: 0 })
  const modelList = useProviderModelList({
    providerId,
    disabled
  })
  const providerMeta = useProviderMeta(providerId)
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
          docsWebsite={providerMeta.docsWebsite}
          modelsWebsite={providerMeta.modelsWebsite}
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
          onDeleteModel={modelList.sections.onDeleteModel}
          onDeleteModels={modelList.sections.onDeleteModels}
          bulkActionDisabled={toolbarDisabled}
          expansionCommand={groupExpansionCommand}
          onContinueApiSetup={showContinueApiSetup ? onContinueApiSetup : undefined}
          onViewAlternatives={handleViewAlternatives}
          onOpenProviderDetails={handleOpenProviderDetails}
        />
      </div>
      <EditModelDrawer
        providerId={providerId}
        open={modelList.editDrawer.open}
        model={modelList.editDrawer.model}
        onClose={modelList.editDrawer.onClose}
      />
    </>
  )
}

export default ProviderModelList
