// Existing prop-to-state effect syncs recorded before the derived-state rule existed.
// Remove entries as their owners derive the value during render or reset with a key.
export const derivedStateBaseline = {
  'packages/ui/src/components/composites/entity-selector/parts/item-context-menu.tsx': ['setAdjusted'],
  'packages/ui/src/components/primitives/slider.tsx': ['setLocalValues'],
  'packages/ui/src/components/primitives/tooltip.tsx': ['setVisible'],
  'src/renderer/components/Avatar/AvatarCropPopup.tsx': ['setOpenState'],
  'src/renderer/components/EditNameDialog.tsx': ['setName', 'setName'],
  'src/renderer/components/GlobalSearch/GlobalSearchMessagePreviewPanel.tsx': ['setActiveMessageId'],
  'src/renderer/components/GlobalSearch/useImeAwareDebouncedValue.ts': ['setCommittedValue'],
  'src/renderer/components/MarkdownImageExportPopup.tsx': ['setOpen'],
  'src/renderer/components/ObsidianExportDialog.tsx': ['setOpen'],
  'src/renderer/components/RichEditor/components/LinkEditor.tsx': ['setHref', 'setText'],
  'src/renderer/components/RichEditor/components/MathInputDialog.tsx': ['setValue'],
  'src/renderer/components/SelectorShell.tsx': ['setHasOpened'],
  'src/renderer/components/channel/ChannelForms.tsx': ['setFieldValues'],
  'src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx': ['setHasEverAnimated'],
  'src/renderer/components/chat/messages/layout/MessageListLoading.tsx': ['setVisible', 'setVisible'],
  'src/renderer/components/chat/messages/list/MessageGroup.tsx': ['setSelectedMessageIdState'],
  'src/renderer/components/chat/panes/Shell/RightPanel.tsx': ['setOpen', 'setRequestedPanel'],
  'src/renderer/components/chat/shell/PageSidebar.tsx': ['setHasOpened'],
  'src/renderer/components/composer/variants/shared/useComposerKnowledgeBaseScope.ts': ['setHydrationState'],
  'src/renderer/components/extensions/AddCustomMcpDialog.tsx': ['setActiveTab'],
  'src/renderer/components/mcp/AddMcpServerModal.tsx': ['setImportMethod'],
  'src/renderer/components/resourceCatalog/catalog/ResourceCardMenu.tsx': ['setLocalGroupId'],
  'src/renderer/components/resourceCatalog/dialogs/components/AgentLanguageField.tsx': ['setDraft'],
  'src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx': [
    'setPage',
    'setAvatarSrc',
    'setModelLabels'
  ],
  'src/renderer/components/resourceCatalog/dialogs/edit/AssistantEditDialog.tsx': [
    'setFormBaseline',
    'setPage',
    'setModelLabels'
  ],
  'src/renderer/components/resourceCatalog/dialogs/edit/PromptEditDialog.tsx': ['setFormData'],
  'src/renderer/components/resourceCatalog/dialogs/edit/ResourceEditDialogHost.tsx': ['setOpen'],
  'src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceEditDialog.tsx': [
    'setName',
    'setIcon',
    'setName',
    'setIcon'
  ],
  'src/renderer/components/resourceCatalog/selectors/ConversationPickerDialog.tsx': ['setVisibleCount'],
  'src/renderer/components/translate/TranslateSettings.tsx': ['setValue', 'setEmoji'],
  'src/renderer/hooks/doctor/useDoctorController.ts': ['setIsAutoRunPending', 'setIsAutoRunPending'],
  'src/renderer/hooks/useExitPresence.ts': ['setIsPresent'],
  'src/renderer/hooks/useTopic.ts': ['setPendingTopic'],
  'src/renderer/hooks/useTopicMessages.ts': ['setReadyTopicId', 'setReadyTopicId', 'setReadyTopicId'],
  'src/renderer/hooks/useWebviewNavigation.ts': ['setCurrentPageUrl', 'setAddressValue'],
  'src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx': [
    'setFlowTabState',
    'setFileWorkspace',
    'setCommittedLineCommentsState'
  ],
  'src/renderer/pages/agents/components/ScheduledTaskRuns.tsx': ['setFlash'],
  'src/renderer/pages/home/useChatRuntimeState.ts': ['setBranchLiveState'],
  'src/renderer/pages/knowledge/components/RestoreKnowledgeBaseDialog.tsx': ['setValues'],
  'src/renderer/pages/settings/FileProcessingSettings/components/FileProcessingApiKeyList.tsx': [
    'setEditValue',
    'setIsEditing'
  ],
  'src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiSetupDialog.tsx': ['setStep'],
  'src/renderer/pages/settings/ProviderSettings/ModelList/ModelTypeFilterTabs.tsx': ['setOptimisticValue'],
  'src/renderer/pages/settings/ProviderSettings/ProviderList/ProviderList.tsx': ['setFilterModeOverride'],
  'src/renderer/pages/settings/WebSearchSettings/components/WebSearchApiKeyList.tsx': ['setEditValue', 'setIsEditing']
}
