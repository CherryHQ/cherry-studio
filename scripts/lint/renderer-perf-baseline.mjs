// Existing pre-ratchet occurrences only. Remove entries as owners fix them; never add new entries.
export const rendererPerfBaseline = {
  broadTransitionOrLayerPromotion: {
    'packages/ui/src/components/primitives/checkbox.tsx': ['transition-all'],
    'packages/ui/src/components/primitives/custom-tag.tsx': ['transition-all'],
    'packages/ui/src/components/primitives/segmented-control.tsx': ['will-change-transform'],
    'packages/ui/src/components/primitives/slider.tsx': [
      'transition-all',
      '[&_[data-slot=slider-range]]:will-change-transform',
      '[&>span:has(>[data-slot=slider-thumb])]:will-change-transform'
    ],
    'src/renderer/components/ActionIconButton.tsx': ['transition-all'],
    'src/renderer/components/BrowserCursorOverlay.tsx': ['will-change-transform', 'will-change-transform'],
    'src/renderer/components/CodeBlockView/CodeBlockView.tsx': [
      '[&_.code-toolbar]:transform-gpu',
      '[&_.code-toolbar]:will-change-[opacity]'
    ],
    'src/renderer/components/CodeToolbar/styles.ts': ['transition-all'],
    'src/renderer/components/LocalModelDownloadProgress.tsx': ['transition-all'],
    'src/renderer/components/Preview/styles.ts': [
      '[&_.preview-toolbar]:transform-gpu',
      '[&_.preview-toolbar]:will-change-[opacity]'
    ],
    'src/renderer/components/PromptEditorField.tsx': ['transition-all'],
    'src/renderer/components/ProviderLogoPicker.tsx': ['transition-all'],
    'src/renderer/components/QuickPanel/QuickPanelView.tsx': ['transform-gpu', 'will-change-[translate,opacity]'],
    'src/renderer/components/chat/citations/KnowledgeCitation.tsx': ['transition-all'],
    'src/renderer/components/chat/citations/WebCitation.tsx': ['transition-all'],
    'src/renderer/components/chat/messages/blocks/ErrorBlock.tsx': ['transition-all', 'transition-all'],
    'src/renderer/components/chat/messages/tools/agent/DiffStyleToggle.tsx': ['transition-all'],
    'src/renderer/components/chat/resourceList/base/ResourceList.tsx': ['transition-all', 'transition-all'],
    'src/renderer/components/composer/variants/agent/AgentConversationControls.tsx': [
      'transition-all',
      'transition-all'
    ],
    'src/renderer/components/layout/AppShellTabBar.tsx': ['transition-all'],
    'src/renderer/components/markdown/MarkdownTable.tsx': [
      'transform-[translateZ(0)]',
      'will-change-[opacity]',
      'transition-all',
      'will-change-[background-color,opacity]',
      'transition-all',
      'will-change-[background-color,opacity]'
    ],
    'src/renderer/components/resourceCatalog/dialogs/components/AvatarPicker.tsx': ['transition-all', 'transition-all'],
    'src/renderer/pages/agents/AgentChatMain.tsx': ['translate-z-0'],
    'src/renderer/pages/home/Chat.tsx': ['transform-[translateZ(0)]'],
    'src/renderer/pages/knowledge/panels/dataSource/KnowledgeItemChunkDetailPanel.tsx': ['transition-all'],
    'src/renderer/pages/knowledge/panels/recallTest/RecallHistoryList.tsx': ['transition-all'],
    'src/renderer/pages/knowledge/panels/recallTest/RecallResultCard.tsx': [
      'transition-all',
      'transition-all',
      'transition-all'
    ],
    'src/renderer/pages/knowledge/panels/recallTest/RecallSearchBar.tsx': ['transition-all'],
    'src/renderer/pages/notes/NotesEditor.tsx': [
      '[&_.notes-rich-editor_.rich-editor-content]:transition-all',
      '[&_.notes-rich-editor_.rich-editor-wrapper]:transition-all'
    ],
    'src/renderer/pages/notes/NotesSidebar.tsx': ['transition-all'],
    'src/renderer/pages/paintings/components/Artboard.tsx': ['will-change-transform'],
    'src/renderer/pages/paintings/components/PaintingTemplateShowcase.tsx': ['will-change-transform'],
    'src/renderer/pages/paintings/form/PaintingFieldRenderer.tsx': ['transition-all', 'transition-all'],
    'src/renderer/pages/paintings/form/fields/SizeChipsField.tsx': ['transition-all'],
    'src/renderer/pages/settings/ProviderSettings/ModelList/ModelCheckDialog.tsx': ['transition-all'],
    'src/renderer/pages/settings/SelectionAssistantSettings/components/SelectionActionUserModal.tsx': [
      'transition-all'
    ],
    'src/renderer/pages/settings/UsageSettings/LocalAgentUsage.tsx': ['transition-all'],
    'src/renderer/windows/selection/action/components/WindowFooter.tsx': ['transition-all']
  },
  syncLayoutReadInLayoutEffect: {
    'packages/file-preview/src/plugins/word/WordFilePreview.tsx': [
      'getBoundingClientRect',
      'offsetWidth',
      'clientWidth',
      'clientWidth'
    ],
    'packages/ui/src/components/composites/image-preview/image-preview-viewport.tsx': ['getBoundingClientRect'],
    'packages/ui/src/components/primitives/dialog.tsx': ['getComputedStyle'],
    'packages/ui/src/components/primitives/slider.tsx': ['missing-deps', 'getComputedStyle'],
    'packages/ui/src/hooks/use-sliding-indicator.ts': ['getBoundingClientRect', 'getBoundingClientRect'],
    'src/renderer/components/CodeViewer.tsx': [
      'getComputedStyle',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'clientWidth',
      'offsetHeight',
      'scrollHeight',
      'scrollHeight'
    ],
    'src/renderer/components/DeviceConnectionsPanel/DeviceConnectionsPanel.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/components/GlobalSearch/GlobalSearchMessagePreviewPanel.tsx': ['scrollHeight'],
    'src/renderer/components/ModelSelector/ModelSelector.tsx': ['getBoundingClientRect', 'missing-deps'],
    'src/renderer/components/QuickPanel/QuickPanelView.tsx': [
      'clientWidth',
      'clientHeight',
      'clientHeight',
      'clientHeight',
      'getComputedStyle',
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/components/RichEditor/useRichTextEditorKernel.ts': ['missing-deps'],
    'src/renderer/components/RightPaneTabs.tsx': ['getBoundingClientRect'],
    'src/renderer/components/VirtualList/DynamicVirtualList.tsx': ['getBoundingClientRect', 'getBoundingClientRect'],
    'src/renderer/components/WebviewSurface.tsx': ['getBoundingClientRect'],
    'src/renderer/components/chat/messages/hooks/useTrailingEdgeSnap.ts': [
      'getBoundingClientRect',
      'getBoundingClientRect',
      'missing-deps'
    ],
    'src/renderer/components/chat/messages/list/MessageAnchorLine.tsx': [
      'getBoundingClientRect',
      'scrollHeight',
      'clientHeight'
    ],
    'src/renderer/components/chat/messages/tools/agent/TerminalOutput.tsx': [
      'scrollHeight',
      'clientHeight',
      'scrollHeight',
      'clientHeight'
    ],
    'src/renderer/components/chat/resourceList/SessionHoverPreview.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/components/chat/shell/BottomPaneHost.tsx': ['getBoundingClientRect'],
    'src/renderer/components/chat/shell/ChatAppShell.tsx': ['offsetHeight'],
    'src/renderer/components/chat/shell/ConversationGreeting.tsx': ['getBoundingClientRect', 'getBoundingClientRect'],
    'src/renderer/components/chat/shell/RightPaneHost.tsx': ['getBoundingClientRect', 'getBoundingClientRect'],
    'src/renderer/components/chat/shell/useElevatedComposerInset.ts': [
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/components/command/CommandFocusScope.tsx': ['missing-deps', 'missing-deps'],
    'src/renderer/components/composer/ComposerDockTransitionFrame.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'clientWidth',
      'getBoundingClientRect'
    ],
    'src/renderer/components/composer/useCompactComposerPresentation.ts': [
      'scrollHeight',
      'clientHeight',
      'scrollHeight',
      'clientHeight',
      'scrollWidth',
      'clientWidth'
    ],
    'src/renderer/components/composer/useComposerEditorFrameSizing.ts': [
      'clientHeight',
      'getBoundingClientRect',
      'offsetHeight',
      'offsetHeight',
      'offsetHeight'
    ],
    'src/renderer/components/composer/variants/AskUserQuestionComposer.tsx': ['clientHeight', 'getComputedStyle'],
    'src/renderer/components/composer/variants/PermissionRequestComposer.tsx': ['clientWidth'],
    'src/renderer/components/diff/DiffFileSection.tsx': ['getBoundingClientRect'],
    'src/renderer/components/layout/AppShellTabBar.tsx': [
      'scrollWidth',
      'clientWidth',
      'getBoundingClientRect',
      'getComputedStyle',
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/hooks/useTextOverflow.ts': ['scrollWidth', 'clientWidth', 'scrollHeight', 'clientHeight'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx': ['missing-deps'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchToolbar.tsx': [
      'getBoundingClientRect',
      'clientWidth'
    ],
    'src/renderer/pages/knowledge/panels/dataSource/KnowledgeItemList.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/pages/knowledge/panels/dataSource/KnowledgeItemRow.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/pages/paintings/components/PaintingImageSkeleton.tsx': ['clientWidth', 'clientHeight'],
    'src/renderer/pages/paintings/components/PaintingMaskEditorDialog.tsx': ['getBoundingClientRect'],
    'src/renderer/pages/paintings/components/PaintingSkeletonSurface.tsx': ['getBoundingClientRect'],
    'src/renderer/pages/translate/components/TranslateInputPane.tsx': ['scrollHeight'],
    'src/renderer/windows/screenshot/components/OcrTextOverlay.tsx': ['scrollWidth']
  },
  chainedCallbackCluster: {
    'packages/file-preview/src/plugins/pdf/PdfFilePreview.tsx': ['PdfFilePreview'],
    'packages/file-preview/src/plugins/spreadsheet/XlsxGrid.tsx': ['XlsxGrid'],
    'packages/ui/src/components/composites/image-preview/use-image-preview-transform.ts': ['useImagePreviewTransform'],
    'src/renderer/components/ActionTools/hooks/useImageTools.tsx': ['useImageTools'],
    'src/renderer/components/CodeViewer.tsx': ['CodeViewer'],
    'src/renderer/components/GlobalSearch/GlobalSearchPanel.tsx': ['GlobalSearchPanel'],
    'src/renderer/components/ModelSelector/ModelSelector.tsx': ['ModelSelector'],
    'src/renderer/components/QuickPanel/QuickPanelView.tsx': ['QuickPanelView'],
    'src/renderer/components/RichEditor/components/YamlFrontMatterNodeView.tsx': ['YamlFrontMatterNodeView'],
    'src/renderer/components/VirtualList/GroupedSortableVirtualList.tsx': ['GroupedSortableVirtualList'],
    'src/renderer/components/WebviewAnnotationControls/useWebviewAnnotationSession.ts': ['useWebviewAnnotationSession'],
    'src/renderer/components/WebviewSearch.tsx': ['WebviewSearch'],
    'src/renderer/components/chat/messages/MessageList.tsx': ['MessageList'],
    'src/renderer/components/chat/messages/hooks/useMessageExportActions.ts': ['useMessageExportActions'],
    'src/renderer/components/chat/messages/hooks/useMessageSelectionController.ts': ['useMessageSelectionController'],
    'src/renderer/components/chat/messages/list/chatVirtualizerRuntime.tsx': ['useChatVirtualizerRuntime'],
    'src/renderer/components/chat/resourceList/AssistantResourceList.tsx': ['AssistantResourceList'],
    'src/renderer/components/composer/ComposerSurfaceRuntime.tsx': ['ComposerSurfaceRuntime'],
    'src/renderer/components/composer/tokenView/ComposerToken.tsx': ['ComposerTokenHoverPopover'],
    'src/renderer/components/composer/useComposerEditorFrameSizing.ts': ['useComposerEditorFrameSizing'],
    'src/renderer/components/composer/variants/AgentComposer.tsx': ['AgentComposerInner'],
    'src/renderer/components/composer/variants/AskUserQuestionComposer.tsx': ['AskUserQuestionComposer'],
    'src/renderer/components/composer/variants/ChatComposer.tsx': ['ChatComposerInner'],
    'src/renderer/components/composer/variants/SelectedModelsTrigger.tsx': ['SelectedModelsTrigger'],
    'src/renderer/components/diff/DiffReviewPanel.tsx': ['SessionDiffReviewPanel'],
    'src/renderer/components/extensions/InstallExtensionDialog.tsx': ['InstallExtensionDialog'],
    'src/renderer/components/history/AssistantHistoryRecords.tsx': ['AssistantHistoryRecords'],
    'src/renderer/components/layout/TabsProvider.tsx': ['TabsProvider'],
    'src/renderer/components/plugins/versionControl/GitRefPickerPopover.tsx': ['GitRefPickerRootInner'],
    'src/renderer/components/quickAssistant/home/QuickAssistantView.tsx': ['QuickAssistantView'],
    'src/renderer/components/resourceCatalog/selectors/ResourceSelectorShell.tsx': ['ResourceSelectorShell'],
    'src/renderer/components/terminal/useTerminalView.ts': ['useTerminalView'],
    'src/renderer/hooks/doctor/useDoctorController.ts': ['useDoctorController'],
    'src/renderer/hooks/useAgentSessionParts.ts': ['useAgentSessionParts'],
    'src/renderer/hooks/useInPlaceEdit.ts': ['useInPlaceEdit'],
    'src/renderer/hooks/useLongPress.ts': ['useLongPressToContextMenu'],
    'src/renderer/hooks/useMiniApps.ts': ['useMiniApps'],
    'src/renderer/pages/agents/AgentChat.tsx': ['AgentChat'],
    'src/renderer/pages/agents/AgentPage.tsx': ['AgentPage'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx': ['AgentRightPaneStateProvider'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx': ['AgentWorkbenchProvider'],
    'src/renderer/pages/agents/components/sessions/Sessions.tsx': ['Sessions'],
    'src/renderer/pages/agents/components/sessions/useSessionItemMenuActions.ts': ['useSessionItemMenuActions'],
    'src/renderer/pages/agents/useAgentChatRuntimeState.ts': ['useAgentChatRuntimeState'],
    'src/renderer/pages/extensions/mcp/McpServerCard.tsx': ['McpServerCard'],
    'src/renderer/pages/extensions/skills/SkillFileBrowser.tsx': ['SkillFileBrowser'],
    'src/renderer/pages/files/FilesPage.tsx': ['FilesPage'],
    'src/renderer/pages/home/HomePage.tsx': ['HomePage'],
    'src/renderer/pages/home/Tabs/components/topics/Topics.tsx': ['Topics'],
    'src/renderer/pages/home/hooks/useChatWriteActions.ts': ['useChatWriteActions'],
    'src/renderer/pages/home/hooks/useTopicMessagesCache.ts': ['useTopicMessagesCache'],
    'src/renderer/pages/home/messages/homeMessageListAdapter.tsx': ['useHomeMessageListProviderValue'],
    'src/renderer/pages/knowledge/KnowledgePageProvider.tsx': ['KnowledgePageProvider'],
    'src/renderer/pages/knowledge/components/AddKnowledgeItemDialog.tsx': ['AddKnowledgeItemDialog'],
    'src/renderer/pages/localAgents/components/configEditPanel/useConfigDraftController.ts': [
      'useConfigDraftController'
    ],
    'src/renderer/pages/marketplace/useMarketplace.ts': ['useMarketplace'],
    'src/renderer/pages/notes/NotesPage.tsx': ['NotesPage'],
    'src/renderer/pages/settings/FileProcessingSettings/components/ProcessorPanel.tsx': ['ProcessorPanel'],
    'src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiSetupDialog.tsx': [
      'ProviderApiSetupDialog'
    ],
    'src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/EditModelDrawer.tsx': ['EditModelDrawer'],
    'src/renderer/pages/settings/UsageSettings/UsageSettings.tsx': ['UsageSettings'],
    'src/renderer/pages/translate/TranslatePage.tsx': ['TranslatePage'],
    'src/renderer/windows/screenshot/CaptureOverlay.tsx': ['CaptureOverlay']
  }
}
