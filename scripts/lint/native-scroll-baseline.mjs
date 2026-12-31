// Existing scroll surfaces only. Remove entries as their owners migrate to ScrollArea.
export const nativeScrollBaseline = {
  'packages/file-preview/src/plugins/pdf/PdfFilePreview.tsx': [
    '"absolute inset-0 touch-pan-x touch-pan-y overflow-auto bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&[data-picker=true]_.page:not([data-pdf-picked=true]):hover]:outline [&[data-picker=true]_.page:not([data-pdf-picked=true]):hover]:outline-2 [&[data-picker=true]_.page:not([data-pdf-picked=true]):hover]:outline-primary/40 [&[data-picker=true]_.page]:cursor-pointer [&_.page[data-pdf-picked=true]]:outline [&_.page[data-pdf-picked=true]]:outline-2 [&_.page[data-pdf-picked=true]]:outline-primary"'
  ],
  'packages/file-preview/src/plugins/powerpoint/PowerPointFilePreview.tsx': [
    '"h-full w-full overflow-auto bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&_[data-slide-index][data-pptx-picked=true]]:outline [&_[data-slide-index][data-pptx-picked=true]]:outline-2 [&_[data-slide-index][data-pptx-picked=true]]:outline-primary [&[data-picker=true]_[data-slide-index]]:cursor-pointer [&[data-picker=true]_[data-slide-index]:not([data-pptx-picked=true]):hover]:outline [&[data-picker=true]_[data-slide-index]:not([data-pptx-picked=true]):hover]:outline-2 [&[data-picker=true]_[data-slide-index]:not([data-pptx-picked=true]):hover]:outline-primary/40"'
  ],
  'packages/file-preview/src/plugins/pptd/PptdFilePreview.tsx': [
    '"flex w-44 flex-col gap-2 overflow-y-auto border-r-[0.5px] border-border p-2"',
    '"flex-1 overflow-auto p-4 font-mono text-xs whitespace-pre-wrap"',
    '"flex flex-1 items-center justify-center overflow-auto p-4"'
  ],
  'packages/file-preview/src/plugins/spreadsheet/XlsxGrid.tsx': [
    "'relative h-full w-full overflow-auto bg-background'"
  ],
  'packages/file-preview/src/plugins/word/WordFilePreview.tsx': [
    '"absolute inset-0 touch-pan-x touch-pan-y overflow-auto bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"'
  ],
  'packages/ui/src/components/composites/code-editor/lazy-code-editor.tsx': ["'auto'"],
  'packages/ui/src/components/composites/data-table/index.tsx': ["'overflow-y-auto'"],
  'packages/ui/src/components/composites/gen-ui/registry.tsx': ["'min-w-0 space-y-1 overflow-y-auto text-sm'"],
  'packages/ui/src/components/primitives/error-boundary/index.tsx': [
    '"mt-2 max-h-48 overflow-auto font-mono text-xs leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap select-text"',
    '"flex w-full min-w-0 justify-center overflow-auto p-3"'
  ],
  'packages/ui/src/components/primitives/table.tsx': ['"relative w-full overflow-auto"'],
  'packages/ui/src/components/primitives/toast.tsx': [
    '"max-h-[calc(100dvh-6rem)] min-w-0 flex-1 overflow-y-auto"',
    '"mt-1 max-h-40 overflow-auto font-mono break-words whitespace-pre-wrap"',
    "'flex max-h-[calc(100vh-2.5rem)] flex-col items-center gap-2 overflow-y-auto px-4 pt-2 pb-6'"
  ],
  'src/renderer/components/BinaryInstallErrorDialog.tsx': [
    '"max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-muted-foreground select-text"'
  ],
  'src/renderer/components/FileEditor.tsx': ["'h-full min-h-0 overflow-auto'"],
  'src/renderer/components/McpInteractionHost.tsx': [
    '"max-h-96 space-y-4 overflow-auto"',
    '"max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-muted p-3 text-xs"'
  ],
  'src/renderer/components/MiniApp/InstallConsentDialog.tsx': [
    '"flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto py-2"',
    '"max-h-[5lh] shrink-0 overflow-y-auto text-sm"'
  ],
  'src/renderer/components/MiniApp/MiniAppDetailPanel.tsx': [
    '"flex min-h-0 min-w-0 flex-col gap-5 overflow-y-auto py-2 text-sm"',
    '"flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto font-mono text-xs"'
  ],
  'src/renderer/components/MiniApp/UpdateReviewDialog.tsx': [
    '"flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto py-2"'
  ],
  'src/renderer/components/ModelSelector/ModelSelectorDetailCard.tsx': [
    '"max-h-[min(420px,70vh,var(--radix-hover-card-content-available-height,70vh))] overflow-auto p-3"'
  ],
  'src/renderer/components/NutstorePathSelector.tsx': [
    '"flex h-full flex-col overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"'
  ],
  'src/renderer/components/ObsidianExportDialog.tsx': ['"min-h-0 space-y-4 overflow-y-auto"'],
  'src/renderer/components/PromptEditorField.tsx': [
    "'prompt-preview markdown max-w-full min-w-0 overflow-auto p-3 text-xs text-foreground'"
  ],
  'src/renderer/components/ProviderLogoPicker.tsx': ['"grid flex-1 grid-cols-5 gap-2 overflow-y-auto p-1"'],
  'src/renderer/components/SettingsPrimitives.tsx': [
    "'flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4 [&::-webkit-scrollbar]:hidden'"
  ],
  'src/renderer/components/Sidebar/Sidebar.tsx': [
    '"min-h-0 flex-1 overflow-y-auto py-1 [&::-webkit-scrollbar]:hidden"',
    "'min-h-0 flex-1 overflow-y-auto pb-1 [&::-webkit-scrollbar]:hidden'"
  ],
  'src/renderer/components/StreamText/__tests__/StreamText.test.tsx': ["'auto'", "'auto'"],
  'src/renderer/components/TextFilePreviewPopup.tsx': [
    '"h-full cursor-text overflow-auto px-5 py-4 text-sm whitespace-pre text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"'
  ],
  'src/renderer/components/WebviewAnnotationControls/WebviewAnnotationControls.tsx': [
    '"min-h-0 min-w-0 overflow-y-auto"'
  ],
  'src/renderer/components/WebviewNavigation.tsx': ['"max-h-82 overflow-y-auto p-1"'],
  'src/renderer/components/__tests__/CodeViewer.test.tsx': [
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'"
  ],
  'src/renderer/components/chat/messages/list/MessageAnchorLine.tsx': [
    "'absolute inset-x-0 flex flex-col items-end overflow-y-auto transition-opacity duration-150 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'"
  ],
  'src/renderer/components/chat/messages/list/__tests__/MessageVirtualList.test.tsx': [
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'",
    "'auto'"
  ],
  'src/renderer/components/chat/messages/tools/agent/SkillTool.tsx': [
    '"max-h-40 overflow-y-auto rounded-md bg-muted/50 p-2"',
    '"max-h-60 overflow-y-auto rounded-md bg-muted/30 p-2"'
  ],
  'src/renderer/components/chat/messages/tools/agent/WorkflowTool.tsx': [
    '"max-h-72 overflow-auto rounded-md bg-background-subtle p-2 font-mono text-xs text-foreground"'
  ],
  'src/renderer/components/chat/messages/tools/automation/MessageAutomationRepl.tsx': [
    '"max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background-subtle p-3 font-mono text-xs text-foreground"',
    '"max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs"'
  ],
  'src/renderer/components/chat/messages/tools/shared/DeferredToolDetails.tsx': [
    '"m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs"'
  ],
  'src/renderer/components/composer/tools/definitions/mcpPromptArgumentDialog.tsx': [
    '"flex max-h-80 flex-col gap-3 overflow-y-auto"'
  ],
  'src/renderer/components/composer/variants/AgentConfigChangePreview.tsx': [
    '"max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1.5 text-muted-foreground line-through"',
    '"max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1.5 text-foreground"'
  ],
  'src/renderer/components/composer/variants/AskUserQuestionComposer.tsx': [
    '"max-h-36 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-medium text-foreground text-sm leading-5"'
  ],
  'src/renderer/components/dependencies/EnvironmentDependencies.tsx': [
    '"absolute top-full right-0 left-0 z-10 mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover shadow-md"'
  ],
  'src/renderer/components/doctor/DoctorAgentConsultation.tsx': [
    '"max-h-[55vh] space-y-3 overflow-y-auto rounded-xl border border-border bg-background p-4 text-sm"'
  ],
  'src/renderer/components/history/components/HistoryTableParts.tsx': ['"min-h-0 flex-1 overflow-auto"'],
  'src/renderer/components/mcp/McpTaskRespondDialog.tsx': ['"max-h-80 space-y-4 overflow-auto"'],
  'src/renderer/components/mcp/McpTrustWarningContent.tsx': [
    '"flex max-h-[min(24rem,calc(100dvh-13rem))] flex-col gap-3 overflow-y-auto text-left"',
    '"min-h-0 flex-1 overflow-y-auto"',
    '"flex max-h-[min(24rem,calc(100dvh-13rem))] flex-col gap-3 overflow-y-auto text-left"',
    '"min-h-0 flex-1 space-y-3 overflow-y-auto"'
  ],
  'src/renderer/components/resourceCatalog/WorkspaceCreationTaskDock.tsx': [
    '"max-h-40 overflow-y-auto rounded-md border border-border-subtle bg-background-subtle px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground select-text"'
  ],
  'src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx': [
    '} min-h-0 flex-1 overflow-y-auto rounded-xl bg-muted/40 px-3 py-2.5`'
  ],
  'src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx': [
    '"min-h-0 overflow-y-auto overscroll-contain px-5 py-4"',
    '"w-44 shrink-0 space-y-1 overflow-y-auto border-r-[0.5px] border-border-subtle bg-background-subtle p-2"'
  ],
  'src/renderer/components/resourceCatalog/dialogs/edit/PromptEditDialog.tsx': [
    '"-m-1 flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto overscroll-contain p-1"'
  ],
  'src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx': [
    '"flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-0.5 py-0.5 sm:border-l sm:border-border-subtle sm:pl-5"'
  ],
  'src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceDeleteConfirmDialog.tsx': [
    '"max-h-32 overflow-y-auto p-1 focus-visible:outline-none"',
    '"-m-[3px] min-h-0 space-y-3 overflow-y-auto p-[3px]"'
  ],
  'src/renderer/pages/agents/ScheduledTasksPage.tsx': [
    '"min-h-0 flex-1 scroll-py-[3px] overflow-y-auto px-[3px] pt-px pb-3"'
  ],
  'src/renderer/pages/agents/__tests__/AgentChatArtifactPane.test.tsx': ['"overflow-auto"'],
  'src/renderer/pages/agents/components/AgentRightPane/AgentDetailsCustomize.tsx': [
    '"max-h-[min(60vh,24rem)] overflow-y-auto overscroll-contain"'
  ],
  'src/renderer/pages/agents/components/ForkSessionDialog.tsx': [
    '"grid max-h-[calc(100dvh-2rem)] min-w-0 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto overscroll-contain p-5"'
  ],
  'src/renderer/pages/agents/components/ScheduledTaskRuns.tsx': [
    '"flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs leading-5 select-text"'
  ],
  'src/renderer/pages/agents/components/ScheduledTaskViews.tsx': [
    '"h-full min-h-0 overflow-y-auto"',
    '"h-full min-h-0 overflow-y-auto"'
  ],
  'src/renderer/pages/agents/components/WorkspaceProvisioningCard.tsx': [
    '"mt-1 max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere select-text"'
  ],
  'src/renderer/pages/extensions/mcp/McpResourcePreview.tsx': [
    '"max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 text-sm"'
  ],
  'src/renderer/pages/knowledge/components/addKnowledgeItemDialog/AddKnowledgeItemDialogFooter.tsx': [
    '"max-h-16 w-full min-w-0 overflow-y-auto rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs leading-4 wrap-break-word whitespace-pre-wrap text-error-subtle-foreground"'
  ],
  'src/renderer/pages/knowledge/components/addKnowledgeItemDialog/KnowledgeAddConflictDialog.tsx': [
    '"flex max-h-60 flex-col gap-1 overflow-y-auto"'
  ],
  'src/renderer/pages/knowledge/components/addKnowledgeItemDialog/sources/NoteImportContent.tsx': [
    '"min-h-0 flex-1 overflow-y-auto"'
  ],
  'src/renderer/pages/knowledge/components/addKnowledgeItemDialog/sources/UrlSourceContent.tsx': [
    '"-mx-[3px] min-h-0 min-w-0 flex-1 overflow-y-auto px-[3px]"',
    '"mt-2 max-h-32 overflow-y-auto text-xs leading-4"',
    '"mt-2 max-h-32 overflow-y-auto text-xs leading-4 text-error-subtle-foreground"'
  ],
  'src/renderer/pages/knowledge/panels/recallTest/RecallTestBody.tsx': [
    '"mx-auto h-full w-full max-w-3xl min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-border-subtle bg-card [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"',
    '"h-full min-h-0 min-w-0 overflow-x-hidden overflow-y-auto [&::-webkit-scrollbar]:hidden"',
    '"h-full min-h-0 min-w-0 overflow-x-hidden overflow-y-auto [&::-webkit-scrollbar]:hidden"'
  ],
  'src/renderer/pages/notes/NoteEncodingDialog.tsx': [
    '"max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background-subtle p-3 font-mono text-sm text-foreground"'
  ],
  'src/renderer/pages/paintings/components/Artboard.tsx': [
    '"max-h-80 w-fit max-w-md overflow-y-auto rounded-md bg-neutral-900 p-2 text-xs leading-relaxed text-neutral-50 shadow-md"'
  ],
  'src/renderer/pages/paintings/components/PaintingComposer.tsx': [
    '"flex max-h-[60vh] flex-col gap-4 overflow-y-auto pr-1"'
  ],
  'src/renderer/pages/settings/ChannelsSettings/ChannelsSettings.tsx': [
    '"max-h-100 overflow-y-auto rounded-md bg-background-subtle p-2 font-mono text-[11px] leading-[1.6]"'
  ],
  'src/renderer/pages/settings/DataSettings/AgentImportPopup.tsx': ['"max-h-32 overflow-auto"'],
  'src/renderer/pages/settings/DataSettings/ClearCachePopup.tsx': [
    '"flex max-h-[60vh] flex-col gap-2 overflow-y-auto pr-1"'
  ],
  'src/renderer/pages/settings/DataSettings/LocalHistoryImportPopup.tsx': [
    '"min-h-0 space-y-4 overflow-y-auto"',
    '"min-h-0 space-y-6 overflow-y-auto"'
  ],
  'src/renderer/pages/settings/ProviderSettings/BillingSettings/BillingTimePicker.tsx': [
    '"h-56 space-y-1 overflow-y-auto px-1"'
  ],
  'src/renderer/pages/settings/ProviderSettings/ModelList/ModelCheckDialog.tsx': [
    '"-m-1 min-h-0 space-y-4 overflow-y-auto overscroll-contain p-1"',
    '"min-h-0 flex-1 space-y-4 overflow-y-auto pr-1"'
  ],
  'src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/AddModelDrawer.tsx': [
    '"-m-1 min-h-0 overflow-y-auto p-1"'
  ],
  'src/renderer/pages/settings/SelectionAssistantSettings/components/SelectionActionIconGrid.tsx': [
    '"mt-2 h-64 overflow-y-auto"'
  ],
  'src/renderer/pages/settings/SelectionAssistantSettings/components/SelectionActionUserModal.tsx': [
    '"flex min-h-0 w-full min-w-0 flex-col gap-4 overflow-y-auto pr-1"'
  ],
  'src/renderer/pages/translate/components/TranslateHistory.tsx': [
    '"-mx-[3px] flex min-h-0 flex-1 flex-col overflow-y-auto p-[3px]"',
    '"wrap-break-word max-h-50 overflow-y-auto whitespace-pre-wrap rounded-sm text-foreground text-sm leading-relaxed"',
    '"wrap-break-word max-h-50 overflow-y-auto whitespace-pre-wrap rounded-sm text-foreground text-sm leading-relaxed"'
  ],
  'src/renderer/windows/legacyUpgrade/LegacyUpgradeApp.tsx': ['"min-h-0 flex-1 overflow-y-auto px-8 pb-4"'],
  'src/renderer/windows/selection/action/ActionWindow.tsx': [
    '"relative flex h-full w-full min-w-0 justify-center overflow-auto"',
    '"flex min-w-0 max-w-[1280px] flex-1 flex-col overflow-auto p-4 text-sm select-text"'
  ],
  'src/renderer/windows/selection/capsule/SelectionCapsuleStack.tsx': [
    '"flex max-h-screen flex-col-reverse overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"'
  ],
  'src/renderer/windows/userDataRelocation/RelocationApp.tsx': [
    '"max-h-24 w-full overflow-auto rounded border border-border bg-background-subtle px-3 py-2 text-left text-xs break-words whitespace-pre-wrap text-foreground-tertiary"'
  ]
}
