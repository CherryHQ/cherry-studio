import { lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { archiveAgentSessionsPopup } from '@renderer/components/chat/archiveAgentSessionsPopup'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { ResourceDeleteConfirmDialog } from '@renderer/components/resourceCatalog/dialogs/delete'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { useResourceCatalogController } from '@renderer/hooks/resourceCatalog'
import type { ResourceItem, ResourceType } from '@renderer/types/resourceCatalog'
import { cn } from '@renderer/utils/style'
import type { InstalledSkill } from '@shared/data/types/agent'

import { ResourceGrid } from './ResourceGrid'

const ResourceCatalogDialogs = lazy(() =>
  import('./ResourceCatalogDialogs').then((module) => ({ default: module.ResourceCatalogDialogs }))
)

type ResourceCatalogViewType = Extract<ResourceType, 'assistant' | 'agent' | 'skill'>

export type ResourceCatalogViewProps = {
  className?: string
  onOpenAssistantChat?: (assistantId: string) => void
  onOpenAgentChat?: (agentId: string) => void
  onOpenSkill?: (skill: InstalledSkill) => void
  onLaunchSkill?: (skill: InstalledSkill) => Promise<void>
  resourceType: ResourceCatalogViewType
  toolbarLeading?: ReactNode
  /** `settings` swaps the full-bleed toolbar for a settings page header (title + add button + search row). */
  variant?: 'library' | 'settings'
  title?: ReactNode
  headerActions?: ReactNode
  addActions?: ReactNode
  toolbarTabs?: ReactNode
  filterResource?: (resource: ResourceItem) => boolean
  splitSecondarySection?: {
    title: string
    predicate: (resource: ResourceItem) => boolean
  }
  onManagePlugin?: (pluginId?: string) => void
}

export function ResourceCatalogView({
  className,
  onOpenAssistantChat,
  onOpenAgentChat,
  onOpenSkill,
  onLaunchSkill,
  resourceType,
  toolbarLeading,
  variant = 'library',
  title,
  headerActions,
  addActions,
  toolbarTabs,
  filterResource,
  splitSecondarySection,
  onManagePlugin
}: ResourceCatalogViewProps) {
  const { t } = useTranslation()
  const { resourceError, refetch, gridProps, dialogs } = useResourceCatalogController(resourceType, {
    onOpenSkill,
    onLaunchSkill,
    onConfirmArchiveAgentSessions: (agent, action) =>
      archiveAgentSessionsPopup.show({ agentId: agent.id, agentName: agent.name, t, action })
  })
  const hasActiveDialog = Boolean(
    dialogs.assistantImportOpen ||
    (resourceType === 'assistant' && dialogs.assistantExportOpen) ||
    (resourceType === 'assistant' && dialogs.assistantLibraryOpen) ||
    dialogs.skillImportOpen ||
    dialogs.skillMarketplaceOpen ||
    (resourceType === 'skill' && dialogs.systemSkillOpen) ||
    dialogs.createDialogOpen ||
    dialogs.createDialogKind ||
    dialogs.editDialogTarget
  )
  const [dialogsActivated, setDialogsActivated] = useState(hasActiveDialog)
  const visibleResources = useMemo(
    () => (filterResource ? gridProps.resources.filter(filterResource) : gridProps.resources),
    [filterResource, gridProps.resources]
  )
  const hasHiddenResources = Boolean(filterResource && gridProps.resources.length > 0 && visibleResources.length === 0)

  useEffect(() => {
    if (hasActiveDialog) setDialogsActivated(true)
  }, [hasActiveDialog])

  return (
    <div
      className={cn(
        'flex min-h-0 flex-1',
        resourceType === 'skill' ? 'bg-transparent' : variant === 'library' && 'bg-background',
        className
      )}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {resourceError ? (
          <>
            {toolbarLeading ? (
              <div className="flex h-(--navbar-height) shrink-0 items-center gap-2 border-b border-border-subtle px-2">
                <div className="flex shrink-0 items-center">{toolbarLeading}</div>
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <ErrorNotice
                className="max-w-lg"
                title={t('common.load_failed')}
                action={{ label: t('common.retry'), onClick: refetch }}
                detail={
                  <ErrorDetailAction
                    error={resourceError}
                    message={t('common.load_failed')}
                    source="resource.catalog"
                    operation={`${resourceType}.list`}
                  />
                }
              />
            </div>
          </>
        ) : (
          <ResourceGrid
            {...gridProps}
            resources={visibleResources}
            hasHiddenResources={hasHiddenResources}
            headerActions={headerActions}
            addActions={addActions}
            toolbarTabs={toolbarTabs}
            splitSecondarySection={splitSecondarySection}
            onOpenSystemSkills={resourceType === 'skill' ? gridProps.onOpenSystemSkills : undefined}
            onManagePlugin={onManagePlugin}
            toolbarLeading={toolbarLeading}
            variant={variant}
            title={title}
          />
        )}
      </div>

      <ResourceDeleteConfirmDialog resource={dialogs.deleteConfirm} onClose={() => dialogs.setDeleteConfirm(null)} />
      {dialogsActivated ? (
        <Suspense fallback={null}>
          <ResourceCatalogDialogs
            dialogs={dialogs}
            onOpenAssistantChat={onOpenAssistantChat}
            onOpenAgentChat={onOpenAgentChat}
            onRefetch={refetch}
            resourceType={resourceType}
            settingsLayout={variant === 'settings'}
          />
        </Suspense>
      ) : null}
    </div>
  )
}

export function ResourceCatalogSettingsView(props: Omit<ResourceCatalogViewProps, 'variant'>) {
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <ResourceCatalogView {...props} variant="settings" />
    </SettingsContentBody>
  )
}
