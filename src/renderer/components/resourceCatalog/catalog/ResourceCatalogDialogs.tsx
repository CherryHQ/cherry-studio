import { ResourceCreateWizard } from '@renderer/components/resourceCatalog/dialogs/create'
import { ResourceEditDialogHost } from '@renderer/components/resourceCatalog/dialogs/edit'
import {
  ImportSkillDialog,
  SkillMarketplaceDialog,
  SystemSkillDialog
} from '@renderer/components/resourceCatalog/dialogs/skill'
import type { useResourceCatalogController } from '@renderer/hooks/resourceCatalog'
import type { ResourceType } from '@renderer/types/resourceCatalog'

type ResourceCatalogDialogsProps = {
  dialogs: ReturnType<typeof useResourceCatalogController>['dialogs']
  onOpenAgentChat?: (agentId: string) => void
  resourceType: Extract<ResourceType, 'agent' | 'skill'>
  settingsLayout: boolean
}

export function ResourceCatalogDialogs({
  dialogs,
  onOpenAgentChat,
  resourceType,
  settingsLayout
}: ResourceCatalogDialogsProps) {
  return (
    <>
      <ImportSkillDialog open={dialogs.skillImportOpen} onOpenChange={dialogs.setSkillImportOpen} />
      <SkillMarketplaceDialog
        open={dialogs.skillMarketplaceOpen}
        onOpenChange={dialogs.setSkillMarketplaceOpen}
        settingsLayout={settingsLayout}
      />
      {resourceType === 'skill' ? (
        <SystemSkillDialog mode="manage" open={dialogs.systemSkillOpen} onOpenChange={dialogs.setSystemSkillOpen} />
      ) : null}
      <ResourceCreateWizard
        kind="agent"
        open={dialogs.createDialogOpen}
        isSubmitting={dialogs.creatingResource}
        onOpenChange={dialogs.handleCreateDialogOpenChange}
        onSubmit={dialogs.handleSubmitCreateResource}
        onStartConversation={(id) => onOpenAgentChat?.(id)}
      />
      <ResourceEditDialogHost
        target={dialogs.editDialogTarget}
        onOpenChange={(open) => {
          if (!open) dialogs.setEditDialogTarget(null)
        }}
      />
    </>
  )
}
