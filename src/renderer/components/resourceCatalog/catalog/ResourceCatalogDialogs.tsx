import { ResourceCreateWizard } from '@renderer/components/resourceCatalog/dialogs/create'
import { ResourceEditDialogHost } from '@renderer/components/resourceCatalog/dialogs/edit'
import { ExportAssistantsDialog } from '@renderer/components/resourceCatalog/dialogs/export/ExportAssistantsDialog'
import { ImportAssistantDialog } from '@renderer/components/resourceCatalog/dialogs/import'
import {
  ImportSkillDialog,
  SkillMarketplaceDialog,
  SystemSkillDialog
} from '@renderer/components/resourceCatalog/dialogs/skill'
import type { useResourceCatalogController } from '@renderer/hooks/resourceCatalog'
import type { ResourceType } from '@renderer/types/resourceCatalog'
import { isNonChatModel } from '@shared/utils/model'

import { AssistantLibraryDialog } from './AssistantLibraryDialog'

type ResourceCatalogDialogsProps = {
  dialogs: ReturnType<typeof useResourceCatalogController>['dialogs']
  onOpenAssistantChat?: (assistantId: string) => void
  onOpenAgentChat?: (agentId: string) => void
  onRefetch: ReturnType<typeof useResourceCatalogController>['refetch']
  resourceType: Extract<ResourceType, 'assistant' | 'agent' | 'skill'>
  settingsLayout: boolean
}

export function ResourceCatalogDialogs({
  dialogs,
  onOpenAssistantChat,
  onOpenAgentChat,
  onRefetch,
  resourceType,
  settingsLayout
}: ResourceCatalogDialogsProps) {
  return (
    <>
      <ImportAssistantDialog
        open={dialogs.assistantImportOpen}
        onOpenChange={dialogs.setAssistantImportOpen}
        onImported={onRefetch}
      />
      {resourceType === 'assistant' ? (
        <ExportAssistantsDialog
          open={dialogs.assistantExportOpen}
          onOpenChange={dialogs.handleAssistantExportOpenChange}
          assistants={dialogs.exportAssistants}
          loading={dialogs.assistantExportLoading}
          exporting={dialogs.assistantExporting}
          onExport={dialogs.handleExportAssistants}
        />
      ) : null}
      {resourceType === 'assistant' ? (
        <AssistantLibraryDialog
          open={dialogs.assistantLibraryOpen}
          onOpenChange={dialogs.setAssistantLibraryOpen}
          onAssistantAdded={onRefetch}
          onOpenAssistantChat={onOpenAssistantChat}
        />
      ) : null}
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
        kind={dialogs.createDialogKind ?? 'assistant'}
        open={dialogs.createDialogOpen}
        isSubmitting={dialogs.creatingResource}
        modelFilter={dialogs.createDialogKind === 'agent' ? undefined : (candidate) => !isNonChatModel(candidate)}
        onOpenChange={dialogs.handleCreateDialogOpenChange}
        onSubmit={dialogs.handleSubmitCreateResource}
        onStartConversation={(id) =>
          (dialogs.createDialogKind === 'agent' ? onOpenAgentChat : onOpenAssistantChat)?.(id)
        }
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
