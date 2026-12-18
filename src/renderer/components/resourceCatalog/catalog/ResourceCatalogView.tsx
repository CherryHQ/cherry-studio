import { lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button } from '@cherrystudio/ui'
import { archiveAgentSessionsPopup } from '@renderer/components/chat/archiveAgentSessionsPopup'
import { ResourceDeleteConfirmDialog } from '@renderer/components/resourceCatalog/dialogs/delete'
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
  description?: ReactNode
  headerActions?: ReactNode
  /** Replaces the add button; the function form receives the catalog's own create action. */
  addActions?: ReactNode | ((actions: { create: () => void }) => ReactNode)
  toolbarFooter?: ReactNode
  filterResource?: (resource: ResourceItem) => boolean
  splitSecondarySection?: {
    title: string
    predicate: (resource: ResourceItem) => boolean
  }
  onManagePlugin?: (pluginId?: string) => void
  /** Placeholder for the settings search field. */
  searchPlaceholder?: string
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
  description,
  headerActions,
  addActions,
  toolbarFooter,
  filterResource,
  splitSecondarySection,
  onManagePlugin,
  searchPlaceholder
}: ResourceCatalogViewProps) {
  const { t } = useTranslation()
  const { resourceError, refetch, gridProps, dialogs } = useResourceCatalogController(resourceType, {
    onOpenSkill,
    onLaunchSkill,
    onConfirmArchiveAgentSessions: (agentName, action) => archiveAgentSessionsPopup.show({ agentName, t, action })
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
              <Alert
                type="error"
                showIcon
                message={t('common.error')}
                description={resourceError.message}
                action={
                  <Button variant="outline" size="sm" onClick={refetch}>
                    {t('common.retry')}
                  </Button>
                }
                className="max-w-lg rounded-md px-4 py-3 shadow-none"
              />
            </div>
          </>
        ) : (
          <ResourceGrid
            {...gridProps}
            resources={visibleResources}
            hasHiddenResources={hasHiddenResources}
            headerActions={headerActions}
            addActions={
              typeof addActions === 'function'
                ? addActions({ create: () => gridProps.onCreate(resourceType) })
                : addActions
            }
            toolbarFooter={toolbarFooter}
            splitSecondarySection={splitSecondarySection}
            onOpenSystemSkills={resourceType === 'skill' ? gridProps.onOpenSystemSkills : undefined}
            onManagePlugin={onManagePlugin}
            onStartChat={
              variant === 'settings' && resourceType === 'agent' && onOpenAgentChat
                ? (resource) => onOpenAgentChat(resource.id)
                : undefined
            }
            searchPlaceholder={searchPlaceholder}
            toolbarLeading={toolbarLeading}
            variant={variant}
            title={title}
            description={description}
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
