// Existing pre-ratchet occurrences only. Remove entries or lower ceilings as owners fix them; never add new entries or raise ceilings.
export const rendererPerfBaseline = {
  broadTransitionOrLayerPromotion: {},
  syncLayoutReadInLayoutEffect: {
    'packages/file-preview/src/plugins/word/WordFilePreview.tsx': [
      'getBoundingClientRect',
      'offsetWidth',
      'clientWidth',
      'clientWidth'
    ],
    'packages/ui/src/components/composites/image-preview/image-preview-viewport.tsx': ['getBoundingClientRect'],
    'packages/ui/src/components/composites/selector/selector.tsx': [
      'getComputedStyle',
      'getComputedStyle',
      'getComputedStyle',
      'getComputedStyle'
    ],
    'packages/ui/src/components/primitives/dialog.tsx': ['getComputedStyle'],
    'packages/ui/src/components/primitives/slider.tsx': ['missing-deps', 'getComputedStyle'],
    'packages/ui/src/hooks/use-sliding-indicator.ts': ['getBoundingClientRect', 'getBoundingClientRect'],
    'src/renderer/components/CodeBlockView/HtmlArtifactPreviewSurface.tsx': ['clientHeight', 'getBoundingClientRect'],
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
    'src/renderer/components/ModelSelector/ModelSelector.tsx': [
      'getBoundingClientRect',
      'missing-deps',
      'clientWidth',
      'scrollWidth'
    ],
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
    'src/renderer/components/chat/HtmlArtifactView.tsx': [
      'scrollHeight',
      'scrollHeight',
      'scrollHeight',
      'getComputedStyle',
      'clientHeight',
      'clientHeight',
      'clientHeight',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getComputedStyle',
      'getBoundingClientRect'
    ],
    'src/renderer/components/chat/messages/frame/MessageTokenDetailsCard.tsx': ['scrollWidth', 'clientWidth'],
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
    'src/renderer/components/chat/shell/useCompactLevel.ts': [
      'clientWidth',
      'clientWidth',
      'offsetWidth',
      'scrollWidth',
      'clientWidth'
    ],
    'src/renderer/components/chat/shell/useElevatedComposerInset.ts': [
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/components/chat/trace/TraceTree.tsx': ['scrollHeight', 'clientHeight'],
    'src/renderer/components/command/CommandFocusScope.tsx': ['missing-deps', 'missing-deps'],
    'src/renderer/components/composer/ComposerDockTransitionFrame.tsx': [
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'clientWidth',
      'getBoundingClientRect'
    ],
    'src/renderer/components/composer/PromptVariableToken.tsx': ['scrollHeight', 'scrollHeight'],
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
    'src/renderer/data/BoundedSwrCache.ts': ['missing-deps'],
    'src/renderer/hooks/useOverflowIconOnly.ts': ['clientWidth', 'getBoundingClientRect', 'scrollWidth'],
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
      'scrollWidth',
      'clientWidth',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getBoundingClientRect',
      'getBoundingClientRect'
    ],
    'src/renderer/pages/launchpad/LaunchpadContent.tsx': ['scrollWidth', 'clientWidth'],
    'src/renderer/pages/paintings/components/PaintingImageSkeleton.tsx': ['clientWidth', 'clientHeight'],
    'src/renderer/pages/paintings/components/PaintingMaskEditorDialog.tsx': ['getBoundingClientRect'],
    'src/renderer/pages/paintings/components/PaintingSkeletonSurface.tsx': ['getBoundingClientRect'],
    'src/renderer/pages/translate/components/TranslateInputPane.tsx': ['scrollHeight'],
    'src/renderer/windows/screenshot/components/OcrTextOverlay.tsx': ['scrollWidth']
  },
  chainedCallbackCluster: {
    'packages/file-preview/src/plugins/pdf/PdfFilePreview.tsx': {
      PdfFilePreview: {
        callbacks: 9,
        refs: 4
      }
    },
    'packages/file-preview/src/plugins/spreadsheet/XlsxGrid.tsx': {
      XlsxGrid: {
        callbacks: 24,
        refs: 35
      }
    },
    'packages/ui/src/components/composites/image-preview/use-image-preview-transform.ts': {
      useImagePreviewTransform: {
        callbacks: 8,
        refs: 6
      }
    },
    'src/renderer/components/ActionTools/hooks/useImageTools.tsx': {
      useImageTools: {
        callbacks: 10,
        refs: 11
      }
    },
    'src/renderer/components/CodeViewer.tsx': {
      CodeViewer: {
        callbacks: 12,
        refs: 7
      }
    },
    'src/renderer/components/GlobalSearch/GlobalSearchPanel.tsx': {
      GlobalSearchPanel: {
        callbacks: 19,
        refs: 15
      }
    },
    'src/renderer/components/ModelSelector/ModelSelector.tsx': {
      ModelSelector: {
        callbacks: 39,
        refs: 42
      }
    },
    'src/renderer/components/QuickPanel/QuickPanelView.tsx': {
      QuickPanelView: {
        callbacks: 12,
        refs: 9
      }
    },
    'src/renderer/components/RichEditor/components/YamlFrontMatterNodeView.tsx': {
      YamlFrontMatterNodeView: {
        callbacks: 8,
        refs: 7
      }
    },
    'src/renderer/components/VirtualList/GroupedSortableVirtualList.tsx': {
      GroupedSortableVirtualList: {
        callbacks: 14,
        refs: 11
      }
    },
    'src/renderer/components/WebviewAnnotationControls/useWebviewAnnotationSession.ts': {
      useWebviewAnnotationSession: {
        callbacks: 13,
        refs: 15
      }
    },
    'src/renderer/components/WebviewSearch.tsx': {
      WebviewSearch: {
        callbacks: 12,
        refs: 12
      }
    },
    'src/renderer/components/chat/messages/MessageList.tsx': {
      MessageList: {
        callbacks: 21,
        refs: 7
      }
    },
    'src/renderer/components/chat/messages/hooks/useMessageExportActions.ts': {
      useMessageExportActions: {
        callbacks: 13,
        refs: 6
      }
    },
    'src/renderer/components/chat/messages/hooks/useMessageSelectionController.ts': {
      useMessageSelectionController: {
        callbacks: 11,
        refs: 11
      }
    },
    'src/renderer/components/chat/messages/list/chatVirtualizerRuntime.tsx': {
      useChatVirtualizerRuntime: {
        callbacks: 53,
        refs: 86
      }
    },
    'src/renderer/components/chat/panes/useArtifactPanePreviewNavigation.ts': {
      useArtifactPanePreviewNavigation: {
        callbacks: 9,
        refs: 7
      }
    },
    'src/renderer/components/chat/resourceList/AgentResourceList.tsx': {
      AgentResourceList: {
        callbacks: 14,
        refs: 5
      }
    },
    'src/renderer/components/chat/resourceList/AssistantResourceList.tsx': {
      AssistantResourceList: {
        callbacks: 16,
        refs: 8
      }
    },
    'src/renderer/components/composer/ComposerSurfaceRuntime.tsx': {
      ComposerSurfaceRuntime: {
        callbacks: 26,
        refs: 16
      }
    },
    'src/renderer/components/composer/tokenView/ComposerToken.tsx': {
      ComposerTokenHoverPopover: {
        callbacks: 16,
        refs: 17
      }
    },
    'src/renderer/components/composer/useComposerEditorFrameSizing.ts': {
      useComposerEditorFrameSizing: {
        callbacks: 12,
        refs: 11
      }
    },
    'src/renderer/components/composer/variants/AgentComposer.tsx': {
      AgentComposerInner: {
        callbacks: 35,
        refs: 19
      }
    },
    'src/renderer/components/composer/variants/AskUserQuestionComposer.tsx': {
      AskUserQuestionComposer: {
        callbacks: 10,
        refs: 10
      }
    },
    'src/renderer/components/composer/variants/ChatComposer.tsx': {
      ChatComposerInner: {
        callbacks: 40,
        refs: 33
      }
    },
    'src/renderer/components/composer/variants/SelectedModelsTrigger.tsx': {
      SelectedModelsTrigger: {
        callbacks: 11,
        refs: 9
      }
    },
    'src/renderer/components/diff/DiffReviewPanel.tsx': {
      SessionDiffReviewPanel: {
        callbacks: 16,
        refs: 7
      }
    },
    'src/renderer/components/extensions/InstallExtensionDialog.tsx': {
      InstallExtensionDialog: {
        callbacks: 9,
        refs: 8
      }
    },
    'src/renderer/components/history/AgentHistoryRecords.tsx': {
      AgentHistoryRecords: {
        callbacks: 14,
        refs: 7
      }
    },
    'src/renderer/components/history/AssistantHistoryRecords.tsx': {
      AssistantHistoryRecords: {
        callbacks: 17,
        refs: 13
      }
    },
    'src/renderer/components/layout/TabsProvider.tsx': {
      TabsProvider: {
        callbacks: 19,
        refs: 24
      }
    },
    'src/renderer/components/plugins/versionControl/GitRefPickerPopover.tsx': {
      GitRefPickerRootInner: {
        callbacks: 8,
        refs: 4
      }
    },
    'src/renderer/components/quickAssistant/home/QuickAssistantView.tsx': {
      QuickAssistantView: {
        callbacks: 13,
        refs: 6
      }
    },
    'src/renderer/components/resourceCatalog/selectors/ResourceSelectorShell.tsx': {
      ResourceSelectorShell: {
        callbacks: 13,
        refs: 8
      }
    },
    'src/renderer/components/terminal/useTerminalView.ts': {
      useTerminalView: {
        callbacks: 14,
        refs: 8
      }
    },
    'src/renderer/hooks/doctor/useDoctorController.ts': {
      useDoctorController: {
        callbacks: 13,
        refs: 5
      }
    },
    'src/renderer/hooks/useAgentSessionParts.ts': {
      useAgentSessionParts: {
        callbacks: 16,
        refs: 5
      }
    },
    'src/renderer/hooks/useInPlaceEdit.ts': {
      useInPlaceEdit: {
        callbacks: 8,
        refs: 9
      }
    },
    'src/renderer/hooks/useLongPress.ts': {
      useLongPressToContextMenu: {
        callbacks: 8,
        refs: 9
      }
    },
    'src/renderer/hooks/useMiniApps.ts': {
      useMiniApps: {
        callbacks: 13,
        refs: 7
      }
    },
    'src/renderer/pages/agents/AgentChat.tsx': {
      AgentChat: {
        callbacks: 17,
        refs: 6
      }
    },
    'src/renderer/pages/agents/AgentPage.tsx': {
      AgentPage: {
        callbacks: 27,
        refs: 24
      }
    },
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx': {
      AgentWorkbenchProvider: {
        callbacks: 39,
        refs: 57
      }
    },
    'src/renderer/pages/agents/components/sessions/Sessions.tsx': {
      Sessions: {
        callbacks: 46,
        refs: 32
      }
    },
    'src/renderer/pages/agents/components/sessions/useSessionItemMenuActions.ts': {
      useSessionItemMenuActions: {
        callbacks: 20,
        refs: 5
      }
    },
    'src/renderer/pages/agents/useAgentChatRuntimeState.ts': {
      useAgentChatRuntimeState: {
        callbacks: 12,
        refs: 5
      }
    },
    'src/renderer/pages/extensions/mcp/McpServerCard.tsx': {
      McpServerCard: {
        callbacks: 10,
        refs: 4
      }
    },
    'src/renderer/pages/extensions/skills/SkillFileBrowser.tsx': {
      SkillFileBrowser: {
        callbacks: 8,
        refs: 4
      }
    },
    'src/renderer/pages/files/FilesPage.tsx': {
      FilesPage: {
        callbacks: 22,
        refs: 9
      }
    },
    'src/renderer/pages/home/HomePage.tsx': {
      HomePage: {
        callbacks: 26,
        refs: 20
      }
    },
    'src/renderer/pages/home/Tabs/components/topics/Topics.tsx': {
      Topics: {
        callbacks: 43,
        refs: 19
      }
    },
    'src/renderer/pages/home/hooks/useChatWriteActions.ts': {
      useChatWriteActions: {
        callbacks: 14,
        refs: 7
      }
    },
    'src/renderer/pages/home/hooks/useTopicMessagesCache.ts': {
      useTopicMessagesCache: {
        callbacks: 12,
        refs: 9
      }
    },
    'src/renderer/pages/home/messages/homeMessageListAdapter.tsx': {
      useHomeMessageListProviderValue: {
        callbacks: 35,
        refs: 20
      }
    },
    'src/renderer/pages/knowledge/KnowledgePageProvider.tsx': {
      KnowledgePageProvider: {
        callbacks: 32,
        refs: 5
      }
    },
    'src/renderer/pages/knowledge/components/AddKnowledgeItemDialog.tsx': {
      AddKnowledgeItemDialog: {
        callbacks: 14,
        refs: 7
      }
    },
    'src/renderer/pages/localAgents/components/configEditPanel/useConfigDraftController.ts': {
      useConfigDraftController: {
        callbacks: 11,
        refs: 13
      }
    },
    'src/renderer/pages/marketplace/MarketplaceSkills.tsx': {
      MarketplaceSkills: {
        callbacks: 8,
        refs: 6
      }
    },
    'src/renderer/pages/marketplace/useMarketplace.ts': {
      useMarketplace: {
        callbacks: 9,
        refs: 9
      }
    },
    'src/renderer/pages/notes/NotesPage.tsx': {
      NotesPage: {
        callbacks: 28,
        refs: 31
      }
    },
    'src/renderer/pages/settings/AppearanceSettings/AppearanceSettings.tsx': {
      AppearanceSettings: {
        callbacks: 9,
        refs: 4
      }
    },
    'src/renderer/pages/settings/FileProcessingSettings/components/ProcessorPanel.tsx': {
      ProcessorPanel: {
        callbacks: 9,
        refs: 8
      }
    },
    'src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer.tsx': {
      ProviderApiKeyListDrawer: {
        callbacks: 8,
        refs: 6
      }
    },
    'src/renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiSetupDialog.tsx': {
      ProviderApiSetupDialog: {
        callbacks: 15,
        refs: 12
      }
    },
    'src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/EditModelDrawer.tsx': {
      EditModelDrawer: {
        callbacks: 10,
        refs: 9
      }
    },
    'src/renderer/pages/settings/UsageSettings/UsageSettings.tsx': {
      UsageSettings: {
        callbacks: 10,
        refs: 6
      }
    },
    'src/renderer/pages/translate/TranslatePage.tsx': {
      TranslatePage: {
        callbacks: 27,
        refs: 23
      }
    },
    'src/renderer/windows/screenshot/CaptureOverlay.tsx': {
      CaptureOverlay: {
        callbacks: 9,
        refs: 5
      }
    }
  }
}
