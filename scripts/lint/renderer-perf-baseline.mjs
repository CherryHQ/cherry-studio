// Existing pre-ratchet occurrences only. Remove entries or lower ceilings as owners fix them; never add new entries or raise ceilings.
export const rendererPerfBaseline = {
  broadTransitionOrLayerPromotion: {},
  constructedContextValue: {
    'packages/ui/src/components/composites/form/index.tsx': ['FormFieldContext', 'FormItemContext'],
    'packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx': ['GenUiContext'],
    'packages/ui/src/components/primitives/shadcn-io/dropzone/index.tsx': ['DropzoneContext'],
    'packages/ui/src/components/primitives/tabs.tsx': ['TabsContext'],
    'src/renderer/components/McpInteractionHost.tsx': ['McpComposerContext'],
    'src/renderer/components/NotificationCenter.tsx': ['NotificationCenterContext'],
    'src/renderer/components/ThemeProvider.tsx': ['ThemeContext'],
    'src/renderer/components/layout/TabsProvider.tsx': ['TabsContext'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx': ['DesktopControlsContext'],
    'src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx': [
      'SessionMcpActivityContext'
    ],
    'src/renderer/pages/agents/components/AgentRunTaskStops.tsx': ['RunTaskStopsContext'],
    'src/renderer/pages/knowledge/panels/recallTest/RecallTestProvider.tsx': ['RecallQueryContext'],
    'src/renderer/windows/main/MainWindowShell.tsx': ['MinimalModeContext'],
    'src/renderer/windows/subWindow/SubWindowAppShell.tsx': ['MinimalModeContext']
  },
  renderPhaseRefMutation: {
    'packages/file-preview/src/Preview.tsx': ['write:callbacks'],
    'packages/file-preview/src/plugins/pdf/PdfFilePreview.tsx': ['write:backgroundRef'],
    'packages/ui/src/components/composites/chart/runtime/echarts.tsx': [
      'write:onClickRef',
      'write:onTimelineChangeRef',
      'write:onLegendAllDeselectedChangeRef',
      'write:timelineIndexRef'
    ],
    'packages/ui/src/components/composites/markdown/engine-markdown.tsx': [
      'write:session',
      'write:session',
      'write:session'
    ],
    'packages/ui/src/components/composites/markdown/internal.tsx': ['write:ref'],
    'packages/ui/src/components/composites/selector/selector.tsx': ['write:activeItemIdRef', 'write:onReachEndRef'],
    'packages/ui/src/components/composites/tree-view/use-expanded-state.ts': ['write:internalRef'],
    'packages/ui/src/components/primitives/keyboard-layer.tsx': ['write:lifetime', 'write:lifetime'],
    'packages/ui/src/hooks/use-sliding-indicator.ts': ['write:fallbackRef'],
    'src/renderer/components/Avatar/CherryIpAvatar.tsx': [
      'write:paletteRef',
      'write:rigRef',
      'write:rigRef',
      'write:rigRef',
      'write:rigRef'
    ],
    'src/renderer/components/BinaryInstallErrorDialog.tsx': ['write:lastError'],
    'src/renderer/components/FileEditor.tsx': ['write:committedCommentsRef', 'write:liveContents'],
    'src/renderer/components/FilePreview/FilePreview.tsx': ['write:pluginGeneration'],
    'src/renderer/components/ModelSelector/ModelSelector.tsx': [
      'write:presentationRef',
      'write:multiSelectModeRef',
      'write:listItemsRef',
      'write:navigableItemsRef',
      'write:visibleSelectedModelIdSetRef',
      'write:hasActiveTagFilterRef'
    ],
    'src/renderer/components/Preview/hooks/useDebouncedRender.ts': ['write:debouncedFunctionRef'],
    'src/renderer/components/QuickPanel/QuickPanelProvider.tsx': ['write:isVisibleRef'],
    'src/renderer/components/VoicePlaybackHost.tsx': ['write:currentStateRef'],
    'src/renderer/components/WebviewAnnotationControls/useWebviewAnnotationSession.ts': [
      'write:targetRef',
      'write:hostActiveRef',
      'write:configurationRef',
      'write:onAnnotationSavedRef'
    ],
    'src/renderer/components/app/sidebarShortcuts/runtime.tsx': [
      'write:shortcutsRef',
      'write:groupsRef',
      'write:resolveProviderRef'
    ],
    'src/renderer/components/channel/ChannelConfigDialog.tsx': ['write:lastChannelRef'],
    'src/renderer/components/chat/HtmlArtifactView.tsx': ['write:latestHtmlRef'],
    'src/renderer/components/chat/editing/MessageEditingContext.tsx': ['write:scopeKeyRef'],
    'src/renderer/components/chat/messages/MessageList.tsx': [
      'write:previousGroups',
      'write:directAssistantModelsByUserIdRef',
      'write:messageByIdRef',
      'write:updateActiveMessageOutlineRef',
      'write:updateActiveAnchorMessageRef',
      'write:runtimeActionsRef'
    ],
    'src/renderer/components/chat/messages/MessageListProvider.tsx': ['write:previous', 'write:previousRef'],
    'src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx': ['write:stableRef', 'write:stableRef'],
    'src/renderer/components/chat/messages/hooks/useMessageActivityState.ts': [
      'write:statusRef',
      'write:activeExecutionsRef',
      'write:awaitingApprovalAnchorsRef'
    ],
    'src/renderer/components/chat/messages/hooks/useMessageSelectionController.ts': [
      'write:latestExportDataRef',
      'write:latestDeleteDataRef',
      'write:latestSelectableIdsRef'
    ],
    'src/renderer/components/chat/messages/list/MessageListSearch.tsx': [
      'write:searchSourceRef',
      'write:currentRef',
      'write:rebuildMountedHighlightsRef',
      'write:syncPendingNavigationRef'
    ],
    'src/renderer/components/chat/messages/list/chatVirtualizerRuntime.tsx': [
      'write:itemsRef',
      'write:getItemKeyRef',
      'write:renderItemRef',
      'write:bottomFollowInsetRef',
      'write:onReachTopRef'
    ],
    'src/renderer/components/chat/messages/list/useScrollPositionMemory.ts': ['write:inputsRef'],
    'src/renderer/components/chat/panes/ArtifactPane.tsx': [
      'write:currentRefreshScope',
      'write:canCopyPreviewContentRef',
      'write:overlayPathsRef'
    ],
    'src/renderer/components/chat/resourceList/AgentResourceList.tsx': ['write:agentsRef'],
    'src/renderer/components/chat/resourceList/AssistantResourceList.tsx': [
      'write:activeTopicIdRef',
      'write:assistantsRef'
    ],
    'src/renderer/components/chat/resourceList/base/ResourceListGroups.tsx': [
      'write:groupRef',
      'write:deleteRef',
      'write:eligibleRef',
      'write:canRunRef'
    ],
    'src/renderer/components/chat/resourceList/base/SessionListOptionsMenu.tsx': [
      'write:committedShowConfigRef',
      'write:latestShowConfigRef'
    ],
    'src/renderer/components/chat/resourceList/base/useResourceListPermanentDelete.tsx': [
      'write:onDeleteRef',
      'write:isItemEligibleRef',
      'write:viewRef',
      'write:readFocusedItemRef'
    ],
    'src/renderer/components/chat/resourceList/base/useResourceListPinnedState.ts': [
      'write:optimisticPinnedByIdRef',
      'write:sourcePinnedIdSetRef',
      'write:togglingIdsRef'
    ],
    'src/renderer/components/chat/resourceList/useAgentRemoval.ts': ['write:agentsRef', 'write:activeSessionIdRef'],
    'src/renderer/components/chat/resourceList/useConversationListShortcuts.ts': ['write:stateRef'],
    'src/renderer/components/chat/shell/ChatAppShell.tsx': [
      'write:paneProfileRef',
      'write:leftPaneOpenRef',
      'write:frozenRef',
      'write:dockedPaneOpenRef',
      'write:widthsRef'
    ],
    'src/renderer/components/cherryCloud/CherryCloudModelSelector.tsx': ['write:selectAfterSignInRef'],
    'src/renderer/components/command/CommandFocusScope.tsx': ['write:optionsRef'],
    'src/renderer/components/command/CommandProvider.tsx': ['write:stateRef'],
    'src/renderer/components/composer/ComposerSurface.tsx': [
      'write:editableRef',
      'write:textRef',
      'write:onTextChangeRef'
    ],
    'src/renderer/components/composer/ComposerSurfaceRuntime.tsx': ['write:promptSuggestionRef'],
    'src/renderer/components/composer/ComposerToolRuntime.tsx': ['write:latestRef'],
    'src/renderer/components/composer/PromptVariableToken.tsx': ['write:onCommitRef', 'write:onSelectAllRef'],
    'src/renderer/components/composer/tools/ComposerToolProvider.tsx': ['write:launcherVersionRef'],
    'src/renderer/components/composer/tools/components/KnowledgeBaseButton.tsx': [
      'write:onSelectRef',
      'write:selectedBasesRef',
      'write:configuredBasesRef',
      'write:tRef'
    ],
    'src/renderer/components/composer/useCompactComposerPresentation.ts': ['write:renderedIsCompactRef'],
    'src/renderer/components/composer/useFollowupQueue.ts': ['write:scopeKeyRef', 'write:latestSnapshotRef'],
    'src/renderer/components/composer/variants/AgentComposer.tsx': [
      'write:launchIdentityRef',
      'write:launchIdentityRef',
      'write:launchIdentityRef',
      'write:launchIdentityRef',
      'write:launchSeedRef',
      'write:releaseFollowupEditRef',
      'write:consumeFollowupEditRef'
    ],
    'src/renderer/components/composer/variants/ChatComposer.tsx': ['write:releaseFollowupEditRef'],
    'src/renderer/components/composer/variants/agent/AgentComposerStateContext.tsx': [
      'write:selectorRef',
      'write:equalityFnRef'
    ],
    'src/renderer/components/composer/variants/agent/LocalAgentThoughtControl.tsx': [
      'write:activeKeyRef',
      'write:latestCurrentValueRef'
    ],
    'src/renderer/components/composer/variants/agent/useAgentResourceMentionSource.tsx': [
      'write:resourceMentionStateRef'
    ],
    'src/renderer/components/composer/variants/chat/ChatComposerStateContext.tsx': [
      'write:selectorRef',
      'write:equalityFnRef'
    ],
    'src/renderer/components/composer/variants/chat/useChatMentionedModels.ts': [
      'write:mentionedModelMultiSelectModeRef',
      'write:mentionedModelSelectorValueRef',
      'write:mentionedModelsRef'
    ],
    'src/renderer/components/composer/variants/chat/useNoteReferenceMentionItems.tsx': ['write:stateRef'],
    'src/renderer/components/composer/variants/shared/useComposerDraftBinding.ts': ['write:projectedRef'],
    'src/renderer/components/composer/variants/shared/useComposerKnowledgeBaseScope.ts': [
      'write:effectiveDraftScopeKeyRef',
      'write:scopeKeyRef'
    ],
    'src/renderer/components/composer/variants/shared/useEntityReferenceMentionSource.tsx': ['write:stateRef'],
    'src/renderer/components/composer/variants/shared/useScreenshotChat.ts': ['write:receiver'],
    'src/renderer/components/dependencies/EnvironmentDependencies.tsx': ['write:deleteTargetRef', 'write:settingsRef'],
    'src/renderer/components/diff/DiffReviewPanel.tsx': [
      'write:sessionRecordRef',
      'write:lastScopePrefRef',
      'write:loadedFilesRef',
      'write:searchQueryRef',
      'write:latestTargetSeqRef',
      'write:toolCallScopeLabelRef',
      'write:prevLayoutKeyRef',
      'write:layoutVersionRef',
      'write:selectedFilePathRef',
      'write:ownerRef',
      'write:persistSearchQueryRef'
    ],
    'src/renderer/components/extensions/InstallExtensionDialog.tsx': ['write:previewRef'],
    'src/renderer/components/history/AgentHistoryRecords.tsx': [
      'write:sessionItemsRef',
      'write:pinIdBySessionIdRef',
      'write:activeRecordIdRef',
      'write:timeSortedSessionsRef',
      'write:streamStatusBySessionIdRef'
    ],
    'src/renderer/components/history/AssistantHistoryRecords.tsx': [
      'write:activeRecordIdRef',
      'write:topicsRef',
      'write:timeSortedTopicsRef'
    ],
    'src/renderer/components/history/components/HistoryRecordList.tsx': ['write:rowActionsRef', 'write:rowStateRef'],
    'src/renderer/components/layout/AppShellTabBar.tsx': [
      'write:closeTabRef',
      'write:setActiveTabRef',
      'write:visualTabsRef',
      'write:activeTabIdRef',
      'write:handleStripMouseLeaveRef'
    ],
    'src/renderer/components/layout/TabRouter.tsx': [
      'write:keepAliveRoutesRef',
      'write:isSlotSelectedRef',
      'write:targetUrlRef',
      'write:onSlotUrlChangeRef',
      'write:onCrossSlotNavigateRef'
    ],
    'src/renderer/components/mcp/AddMcpServerModal.tsx': ['write:pendingUpgradePreviewRef'],
    'src/renderer/components/plugins/usePluginRightPanelCapabilities.tsx': ['write:toSessionScopeRef'],
    'src/renderer/components/plugins/versionControl/GitCloneWorkspaceSource.tsx': [
      'write:tRef',
      'write:resolvedIconRef'
    ],
    'src/renderer/components/plugins/versionControl/GitRefPickerPopover.tsx': ['write:trimmedQueryRef'],
    'src/renderer/components/plugins/versionControl/VcsDiffHeaderActions.tsx': ['write:latestScopeRef'],
    'src/renderer/components/plugins/versionControl/WorktreeBaseRefPicker.tsx': ['write:valueRef', 'write:onChangeRef'],
    'src/renderer/components/quickAssistant/home/QuickAssistantView.tsx': [
      'write:latestAttempt',
      'write:latestAttempt'
    ],
    'src/renderer/components/resourceCatalog/WorkspaceSelector.tsx': ['write:selectedIdRef'],
    'src/renderer/components/resourceCatalog/dialogs/components/McpCapabilityList.tsx': ['write:selectedIdsRef'],
    'src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx': [
      'write:iconRef',
      'write:activeSourceKeyRef',
      'write:activeSuggestedIconRef'
    ],
    'src/renderer/components/terminal/TerminalResourcesProvider.tsx': [
      'write:currentSession',
      'write:present',
      'write:observed',
      'write:selectedId',
      'write:completeList',
      'write:observed'
    ],
    'src/renderer/components/terminal/useTerminalView.ts': [
      'write:cursorSettings',
      'write:current',
      'write:closingRef',
      'write:callback',
      'write:findRef',
      'write:attachedCallback',
      'write:scrollGeometryRef'
    ],
    'src/renderer/data/hooks/createInfiniteQueryRetentionMiddleware.ts': ['write:getKeyRef'],
    'src/renderer/hooks/agent/useAgentTabIconChangeSync.ts': ['write:contextRef', 'write:writeCacheRef'],
    'src/renderer/hooks/agent/useLocalAgentSessionInfo.ts': ['write:selectorRef', 'write:equalityFnRef'],
    'src/renderer/hooks/agent/useSession.ts': ['write:previousSessionsRef', 'write:pinIdBySessionIdRef'],
    'src/renderer/hooks/command/useCommandRuntime.ts': [
      'write:handlerRef',
      'write:predicateRef',
      'write:allowedRef',
      'write:enabledRef'
    ],
    'src/renderer/hooks/plugins/useHostPluginQuery.ts': [
      'write:optionsRef',
      'write:barrierRef',
      'write:mountFreshRef',
      'write:latestDataRef',
      'write:latestErrorRef',
      'write:activeEventMatchesBoxRef'
    ],
    'src/renderer/hooks/tab/useConversationTabTitleChangeSync.ts': ['write:contextRef'],
    'src/renderer/hooks/translate/useTranslateHistories.ts': ['write:resetRef'],
    'src/renderer/hooks/useAssistant.ts': [
      'write:createTriggerRef',
      'write:updateTriggerRef',
      'write:restoreTriggerRef',
      'write:idRef',
      'write:assistantRef',
      'write:patchAssistantRef',
      'write:providersRef'
    ],
    'src/renderer/hooks/useBundledCatalog.ts': ['write:loadRef'],
    'src/renderer/hooks/useCodeCli.ts': ['write:configsRef'],
    'src/renderer/hooks/useConversationErrorToasts.ts': ['write:latest'],
    'src/renderer/hooks/useDictationShortcuts.ts': ['write:commandState'],
    'src/renderer/hooks/useDirectoryTree.ts': ['write:inputs'],
    'src/renderer/hooks/useKnowledgeBase.ts': ['write:lastCompleteBasesRef'],
    'src/renderer/hooks/useMiniApps.ts': ['write:tabsContextRef'],
    'src/renderer/hooks/useOptimisticResourceName.ts': ['write:sourceItemsRef', 'write:nameOverlaysRef'],
    'src/renderer/hooks/usePins.ts': ['write:stateRef', 'write:pinsRef', 'write:pinIdByEntityIdRef'],
    'src/renderer/hooks/useStableStringArray.ts': ['write:stableRef'],
    'src/renderer/hooks/useTopic.ts': ['write:previousTopicsRef'],
    'src/renderer/hooks/useTopicStreamStatus.ts': ['write:refreshRef'],
    'src/renderer/pages/agents/AgentChat.tsx': ['write:liveSessionRef', 'write:turnGateRef'],
    'src/renderer/pages/agents/AgentPage.tsx': ['write:currentTabRef'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx': ['write:fileActionDepsRef'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentSubscriptionUsage.tsx': ['write:sessionIdRef'],
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchContext.tsx': [
      'write:hintsRef',
      'write:configRef',
      'write:hasLocalMutationForSessionRef',
      'write:pendingClearRecoveredFilesRef',
      'write:suppressLateHydrationRef',
      'write:pendingRestorableToolIdsRef',
      'write:pendingRestoreOpenRef',
      'write:pendingRestoreMaximizedRef',
      'write:hydratedPlacementRef',
      'write:pendingRestorableToolIdsRef',
      'write:pendingRestoreOpenRef',
      'write:pendingRestoreMaximizedRef',
      'write:hydratedPlacementRef',
      'write:pendingRestorableToolIdsRef',
      'write:pendingRestoreOpenRef',
      'write:pendingRestoreMaximizedRef',
      'write:hydratedPlacementRef',
      'write:pendingRestorableToolIdsRef',
      'write:pendingRestoreOpenRef',
      'write:pendingRestoreMaximizedRef',
      'write:dockStateRef',
      'write:currentSessionIdRef'
    ],
    'src/renderer/pages/agents/components/AgentRightPane/AgentWorkbenchGroupPane.tsx': ['write:currentSessionIdRef'],
    'src/renderer/pages/agents/components/sessions/Sessions.tsx': ['write:sessionItemsReconciliationRef'],
    'src/renderer/pages/agents/useAgentChatRuntimeState.ts': [
      'write:stableRef',
      'write:currentSessionRef',
      'write:latestUiMessagesRef',
      'write:errorToastsRef'
    ],
    'src/renderer/pages/extensions/plugins/PluginSettingsDetail.tsx': [
      'write:getCachedPluginRef',
      'write:catalogItemRef'
    ],
    'src/renderer/pages/extensions/skills/SkillFileBrowser.tsx': ['write:selectedFileRef', 'write:flushRef'],
    'src/renderer/pages/files/FilesPage.tsx': ['write:stableRef'],
    'src/renderer/pages/home/Tabs/components/topics/Topics.tsx': ['write:topicItemsReconciliationRef'],
    'src/renderer/pages/home/hooks/useChatWriteActions.ts': ['write:currentTopicIdRef'],
    'src/renderer/pages/home/useChatRuntimeState.ts': [
      'write:currentTopicIdRef',
      'write:branchActiveExecutionsRef',
      'write:branchFlowActiveNodeIdRef',
      'write:finishRef',
      'write:errorToastsRef'
    ],
    'src/renderer/pages/marketplace/useMarketplace.ts': ['write:persistedCatalogRef'],
    'src/renderer/pages/miniApps/MiniAppsPage.tsx': ['write:openTabRef', 'write:miniAppsRef'],
    'src/renderer/pages/miniApps/components/MiniAppPane.tsx': [
      'write:webviewRef',
      'write:revisionRef',
      'write:onActivateRef'
    ],
    'src/renderer/pages/miniApps/components/MinimalToolbar.tsx': ['write:addressLoadOwnerRef'],
    'src/renderer/pages/miniApps/components/SplitPanePicker.tsx': ['write:openMiniAppInSplitRef', 'write:miniAppsRef'],
    'src/renderer/pages/notes/NotesEditor.tsx': ['write:activeViewModeRef', 'write:voiceIdentityRef'],
    'src/renderer/pages/paintings/PaintingPage.tsx': ['write:saveCurrentRef'],
    'src/renderer/pages/paintings/hooks/usePaintingComposerInputFiles.ts': ['write:inputFilesRef', 'write:filesRef'],
    'src/renderer/pages/paintings/hooks/usePaintingList.ts': ['write:historyItemsRef', 'write:paintingRef'],
    'src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/AddModelFormPanel.tsx': [
      'write:submitRunnerRef'
    ],
    'src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/EditModelDrawer.tsx': [
      'write:previousModelRef'
    ],
    'src/renderer/pages/settings/UsageSettings/useUsageData.ts': [
      'write:lastLoadedQueryKeyRef',
      'write:resetRef',
      'write:onLoadNextRef'
    ],
    'src/renderer/pages/translate/components/TranslateOutputPane.tsx': ['write:currentResultRef'],
    'src/renderer/pages/translate/pdf/PdfTranslationView.tsx': ['write:latestHandleRef'],
    'src/renderer/windows/main/AppShell.tsx': ['write:previousWorkspaceTabRef'],
    'src/renderer/windows/main/onboarding/OnboardingPage.tsx': ['write:cloudStatusRef'],
    'src/renderer/windows/screenshot/components/Magnifier.tsx': ['write:colorTextRef'],
    'src/renderer/windows/screenshot/components/TextInput.tsx': ['write:onConfirmRef', 'write:onCancelRef'],
    'src/renderer/windows/screenshot/components/Toolbar.tsx': ['write:prevLayoutRef'],
    'src/renderer/windows/screenshot/hooks/useOcr.ts': ['write:autoStartRef', 'write:boundsRef'],
    'src/renderer/windows/selection/action/components/ResultReadAloudButton.tsx': ['write:currentTextRef']
  },
  statefulControllerFactory: {},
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
