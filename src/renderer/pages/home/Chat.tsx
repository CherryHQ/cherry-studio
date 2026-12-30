import type { FC, ReactNode } from 'react'
import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { MessageEditingProvider } from '@renderer/components/chat/editing/MessageEditingContext'
import { ChatLayoutModeProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import {
  ResourcePaneCountButton,
  type ResourcePaneCountButtonProps,
  useRightPanelActions
} from '@renderer/components/chat/panes/Shell'
import ConversationCenterState from '@renderer/components/chat/shell/ConversationCenterState'
import { ConversationIdentityCapsule } from '@renderer/components/chat/shell/ConversationIdentityCapsule'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { useConversationTopBarPortalLayout } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import type { ChatPanePosition } from '@renderer/components/chat/shell/paneLayout'
import { useMessageHeadersHidden } from '@renderer/components/chat/shell/useMessageHeadersHidden'
import {
  ChatAssistantControl,
  ChatConversationControls,
  type ChatConversationControlsProps
} from '@renderer/components/composer/variants/chat/ChatConversationControls'
import type { ChatConversationControlsSnapshot } from '@renderer/components/composer/variants/ChatComposer'
import EditNameDialog from '@renderer/components/EditNameDialog'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import PromptPopup from '@renderer/components/popups/PromptPopup'
import { useClearTopicMessages } from '@renderer/hooks/chat/useClearTopicMessages'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTopicMutations } from '@renderer/hooks/useTopic'
import { topicBrowserRuntimeService } from '@renderer/services/AgentBrowserRuntimeService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { ConversationCenterSlot, PaneManualToggleSignal } from '@renderer/types/conversationLayout'
import type { Citation } from '@renderer/types/message'
import type { Topic } from '@renderer/types/topic'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'

import ChatContent from './ChatContent'
import ChatNavbar from './components/ChatNavbar'
import { TopicRightPane, useTopicBranchLiveStateSetter } from './components/TopicRightPane'
import type { AddNewTopicPayload } from './types'

const logger = loggerService.withContext('Chat')
const CitationsPanel = React.lazy(() => import('@renderer/components/chat/citations/CitationsPanel'))

const EMPTY_MODELS: ChatConversationControlsSnapshot['mentionedModels'] = []
const NOOP_MODEL_SELECT: ChatConversationControlsSnapshot['onModelSelect'] = () => undefined
const NOOP_MODELS_SELECT: ChatConversationControlsSnapshot['onMentionedModelsSelect'] = () => undefined
const NOOP_MULTI_SELECT_MODE_CHANGE: ChatConversationControlsSnapshot['onMentionedModelMultiSelectModeChange'] = () =>
  undefined
const NOOP_MODEL_SELECTOR_RESTORE: ChatConversationControlsSnapshot['onMentionedModelSelectorRestore'] = () => undefined

type ChatTopBarControlsProps = Omit<ChatConversationControlsProps, 'iconOnly' | 'side'> & {
  topicTitle?: string
  onRenameTopic?: () => void
}

function ChatTopBarControls({ topicTitle, onRenameTopic, ...props }: ChatTopBarControlsProps) {
  const { t } = useTranslation()
  const { iconOnly } = useConversationTopBarPortalLayout()

  return (
    <>
      <ChatConversationControls {...props} side="bottom" iconOnly={iconOnly} />
      {topicTitle && (
        <Tooltip content={t('chat.topics.edit.title')} placement="bottom" asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 max-w-60 shrink rounded-lg px-1.5 text-xs font-medium text-foreground hover:bg-accent"
            aria-label={`${t('chat.topics.edit.title')}: ${topicTitle}`}
            onClick={onRenameTopic}>
            <OverflowTitle title={topicTitle}>
              <span className="min-w-0 truncate">{topicTitle}</span>
            </OverflowTitle>
          </Button>
        </Tooltip>
      )}
    </>
  )
}

interface Props {
  activeTopic?: Topic
  /** The entry topic is still resolving — hold the loading center instead of the empty one. */
  topicPending?: boolean
  centerSurface?: ConversationCenterSlot | null
  pane?: ReactNode
  paneOpen?: boolean
  panePosition?: ChatPanePosition
  onNewTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  onCreateEmptyTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  sidebarOpen?: boolean
  onSidebarToggle?: () => void
  locateMessageId?: string
  locateToEnd?: boolean
  onLocateMessageHandled?: () => void
  onPaneCollapse?: () => void
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  paneManualToggle?: PaneManualToggleSignal
  resourcePaneCount?: ResourcePaneCountButtonProps
}

interface CitationPanelState {
  topicId: string
  citations: Citation[]
}

const Chat: FC<Props> = (props) => {
  const { updateTopic: patchTopic } = useTopicMutations()
  const clearTopicMessages = useClearTopicMessages()
  const { t } = useTranslation()
  const [messageStyle] = usePreference('chat.message.style')
  const [topicDisplayMode] = usePreference('topic.tab.display_mode')
  const [citationPanelState, setCitationPanelState] = useState<CitationPanelState | null>(null)
  const [shouldMountCitationsPanel, setShouldMountCitationsPanel] = useState(false)
  const [branchLocateState, setBranchLocateState] = useState<{ topicId: string; messageId: string } | null>(null)
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const setTopicBranchLiveState = useTopicBranchLiveStateSetter()
  const rightPanelActions = useRightPanelActions()

  const mainRef = React.useRef<HTMLDivElement>(null)
  const activeTopic = props.activeTopic
  const centerSurface = props.centerSurface
  const showConversation = Boolean(activeTopic && !centerSurface)
  const isActiveTab = useIsActiveTab()
  const showConversationChrome = !centerSurface
  // Keep assistant edit accessible from the top bar even when the sidebar scrolls past the group header.
  const assistantTriggerAction = topicDisplayMode !== 'assistant' ? 'select' : 'edit'
  const showIdentityCapsule = useMessageHeadersHidden() && showConversationChrome
  const activeTopicId = activeTopic?.id
  const citationPanelCitations =
    citationPanelState && citationPanelState.topicId === activeTopicId ? citationPanelState.citations : null
  const assistantContext = useAssistant(activeTopic?.assistantId, {
    loadDefaultModel: Boolean(activeTopic)
  })
  const [conversationControlsSnapshot, setConversationControlsSnapshot] =
    useState<ChatConversationControlsSnapshot | null>(null)
  const activeConversationControlsSnapshot =
    conversationControlsSnapshot?.scopeKey === activeTopicId ? conversationControlsSnapshot : null
  const composerModels = activeConversationControlsSnapshot
    ? activeConversationControlsSnapshot.lockedMentionedModels.length > 1
      ? activeConversationControlsSnapshot.lockedMentionedModels
      : activeConversationControlsSnapshot.mentionedModelSelectorValue
    : EMPTY_MODELS
  const composerModelId = composerModels.length === 1 ? composerModels[0].id : undefined
  // Provider metadata supplies the user-facing name for both the single-model trigger and
  // selected-model details. Model entities only carry the provider id.
  const shouldLoadProviders = Boolean(
    activeTopic &&
    (assistantContext.model ||
      (activeConversationControlsSnapshot &&
        (activeConversationControlsSnapshot.mentionedModels.length > 0 ||
          activeConversationControlsSnapshot.mentionedModelSelectorValue.length > 0 ||
          activeConversationControlsSnapshot.lockedMentionedModels.length > 0)))
  )
  const { providers } = useProviders(undefined, { enabled: shouldLoadProviders })
  const locateToEnd = props.locateToEnd
  const locateMessageIdProp = props.locateMessageId
  const onLocateMessageHandledProp = props.onLocateMessageHandled

  useEffect(() => {
    setCitationPanelState(null)
    setRenameDialogOpen(false)
  }, [activeTopicId])

  useEffect(() => {
    if (!activeTopicId) return

    setTopicBranchLiveState(activeTopicId, null)
    return () => {
      setTopicBranchLiveState(activeTopicId, null)
    }
  }, [activeTopicId, setTopicBranchLiveState])

  useCommandHandler(
    'topic.rename',
    async () => {
      if (!showConversation) return

      const topic = activeTopic
      if (!topic) return

      const name = await PromptPopup.show({
        title: t('chat.topics.edit.title'),
        message: '',
        defaultValue: topic.name || '',
        extraNode: <div className="text-muted-foreground mt-2">{t('chat.topics.edit.title_tip')}</div>
      })
      if (name && topic.name !== name) {
        await patchTopic(topic.id, { name, isNameManuallyEdited: true })
      }
    },
    { enabled: showConversation }
  )
  useCommandHandler(
    'topic.clear_messages',
    async () => {
      if (!activeTopic) return
      const confirmed = await popup.confirm({
        title: t('chat.input.clear.title'),
        content: t('chat.input.clear.content'),
        autoFocusConfirm: true,
        centered: true
      })
      if (!confirmed) return
      try {
        await clearTopicMessages(activeTopic.id)
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('message.error.unknown')))
      }
    },
    { enabled: showConversation && isActiveTab }
  )

  const citationsPanelOpen = citationPanelCitations !== null
  const openCitationInBrowser = useCallback(
    (url: string) => {
      if (!activeTopicId) return
      topicBrowserRuntimeService.openPage(activeTopicId, url)
      rightPanelActions.tryOpen('browser', { userInitiated: true })
      setCitationPanelState(null)
    },
    [activeTopicId, rightPanelActions]
  )

  const handleOpenCitationsPanel = useCallback(
    ({ citations }: { citations: Citation[] }) => {
      if (!activeTopicId) return
      setShouldMountCitationsPanel(true)
      setCitationPanelState({ topicId: activeTopicId, citations })
    },
    [activeTopicId]
  )
  const handleAssistantChange = useCallback(
    async (nextAssistantId: string | null) => {
      if (!activeTopic || !nextAssistantId || nextAssistantId === activeTopic.assistantId) return
      await patchTopic(activeTopic.id, { assistantId: nextAssistantId })
    },
    [activeTopic, patchTopic]
  )
  const handleRestoreComposerFocus = useCallback(() => {
    if (!activeTopicId) return
    void EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId: activeTopicId })
  }, [activeTopicId])
  const handleOpenRenameDialog = useCallback(() => {
    if (!activeTopic) return
    setRenameDialogOpen(true)
  }, [activeTopic])
  const handleRenameTopicSubmit = useCallback(
    async (name: string) => {
      if (!activeTopic) return false
      const trimmedName = name.trim()
      if (!trimmedName || trimmedName === activeTopic.name.trim()) return true
      try {
        await patchTopic(activeTopic.id, { name: trimmedName, isNameManuallyEdited: true })
        toast.success(t('common.saved'))
        return true
      } catch (error) {
        logger.error('Failed to rename topic from top bar', { error, topicId: activeTopic.id })
        toast.error(formatErrorMessageWithPrefix(error, t('common.error')))
        return false
      }
    },
    [activeTopic, patchTopic, t]
  )

  const handleBranchLiveStateChange = useCallback(
    (state: Parameters<typeof setTopicBranchLiveState>[1]) => {
      const topicId = state?.topicId ?? activeTopicId
      if (topicId) setTopicBranchLiveState(topicId, state)
    },
    [activeTopicId, setTopicBranchLiveState]
  )
  const branchLocateMessageId =
    branchLocateState && branchLocateState.topicId === activeTopicId ? branchLocateState.messageId : undefined
  const locateMessageId = locateToEnd ? undefined : (locateMessageIdProp ?? branchLocateMessageId)
  const handleLocateBranchMessage = useCallback(
    (messageId: string) => {
      if (!activeTopicId) return
      setBranchLocateState({ topicId: activeTopicId, messageId })
    },
    [activeTopicId]
  )
  const handleLocateMessageHandled = useCallback(() => {
    setBranchLocateState(null)
    if (locateMessageIdProp || locateToEnd) {
      onLocateMessageHandledProp?.()
    }
  }, [locateMessageIdProp, locateToEnd, onLocateMessageHandledProp])
  const centerContent =
    centerSurface?.content ??
    (activeTopic ? (
      <ChatContent
        topic={activeTopic}
        onOpenCitationsPanel={handleOpenCitationsPanel}
        onNewTopic={props.onNewTopic}
        onCreateEmptyTopic={props.onCreateEmptyTopic}
        locateMessageId={locateMessageId}
        locateToEnd={locateToEnd}
        onLocateMessageHandled={handleLocateMessageHandled}
        onBranchLiveStateChange={handleBranchLiveStateChange}
        assistantContext={assistantContext}
        providers={providers}
        onConversationControlsChange={setConversationControlsSnapshot}
        composerModelId={composerModelId}
      />
    ) : (
      // Nothing left to resolve and still no topic: the library is genuinely empty, so settle on
      // the empty center rather than spinning forever. Same split as AgentChat.
      <ConversationCenterState state={props.topicPending ? 'loading' : 'empty'} />
    ))
  const topicName = topicDisplayMode === 'assistant' ? activeTopic?.name.trim() : undefined
  // Hide the repeated title while the sidebar is open so the assistant edit button owns the top bar.
  const showTopBarTopicTitle = topicDisplayMode === 'assistant' && !props.sidebarOpen
  const assistantName =
    assistantContext.assistant?.name ??
    (assistantContext.isLoading ? t('common.loading') : t('button.select_assistant'))
  // Keep layout and editing state across topic switches and center-surface unmounts.
  const center = (
    <ChatLayoutModeProvider>
      <MessageEditingProvider>{centerContent}</MessageEditingProvider>
    </ChatLayoutModeProvider>
  )

  return (
    <>
      <ConversationShell
        id="chat"
        className={activeTopic || centerSurface ? messageStyle : undefined}
        pane={props.pane}
        paneOpen={props.paneOpen}
        panePosition={props.panePosition}
        hideLeftPane={centerSurface?.hideLeftPane}
        onPaneCollapse={props.onPaneCollapse}
        onPaneAutoCollapseChange={props.onPaneAutoCollapseChange}
        paneManualToggle={props.paneManualToggle}
        topBar={
          showConversationChrome ? (
            <ChatNavbar
              conversationControls={
                activeTopic && !showIdentityCapsule ? (
                  <ChatTopBarControls
                    topicTitle={showTopBarTopicTitle ? topicName || t('chat.conversation.new') : undefined}
                    onRenameTopic={showTopBarTopicTitle ? handleOpenRenameDialog : undefined}
                    assistantId={assistantContext.assistant?.id ?? null}
                    assistantName={assistantName}
                    assistantEmoji={assistantContext.assistant?.emoji}
                    assistantAvatarSrc={assistantContext.assistant?.avatarSrc}
                    model={assistantContext.model}
                    modelPending={
                      assistantContext.isLoading ||
                      assistantContext.isModelPending ||
                      !activeConversationControlsSnapshot
                    }
                    providers={providers}
                    mentionedModels={activeConversationControlsSnapshot?.mentionedModels ?? EMPTY_MODELS}
                    mentionedModelSelectorValue={
                      activeConversationControlsSnapshot?.mentionedModelSelectorValue ??
                      (assistantContext.model ? [assistantContext.model] : EMPTY_MODELS)
                    }
                    lockedMentionedModels={activeConversationControlsSnapshot?.lockedMentionedModels ?? EMPTY_MODELS}
                    mentionedModelMultiSelectMode={
                      activeConversationControlsSnapshot?.mentionedModelMultiSelectMode ?? false
                    }
                    selectModelLabel={assistantContext.isModelPending ? t('common.loading') : t('button.select_model')}
                    useMentionedModelSelector
                    showModelControl={false}
                    shouldAutoSelectCreatedAssistant={false}
                    assistantTriggerAction={assistantTriggerAction}
                    onDialogCloseAutoFocus={handleRestoreComposerFocus}
                    onAssistantChange={handleAssistantChange}
                    onModelSelect={activeConversationControlsSnapshot?.onModelSelect ?? NOOP_MODEL_SELECT}
                    onMentionedModelsSelect={
                      activeConversationControlsSnapshot?.onMentionedModelsSelect ?? NOOP_MODELS_SELECT
                    }
                    onMentionedModelMultiSelectModeChange={
                      activeConversationControlsSnapshot?.onMentionedModelMultiSelectModeChange ??
                      NOOP_MULTI_SELECT_MODE_CHANGE
                    }
                    onMentionedModelSelectorRestore={
                      activeConversationControlsSnapshot?.onMentionedModelSelectorRestore ?? NOOP_MODEL_SELECTOR_RESTORE
                    }
                  />
                ) : undefined
              }
              sidebarOpen={props.sidebarOpen}
              onSidebarToggle={props.onSidebarToggle}
            />
          ) : undefined
        }
        topBarCenter={
          activeTopic && showIdentityCapsule ? (
            <ConversationIdentityCapsule
              name={assistantName}
              title={topicName || undefined}
              titleAction={{ label: `${t('chat.topics.edit.title')}: ${topicName}`, onClick: handleOpenRenameDialog }}>
              {({ iconOnly, nameRef }) => (
                <ChatAssistantControl
                  assistantId={assistantContext.assistant?.id ?? null}
                  assistantName={assistantName}
                  assistantEmoji={assistantContext.assistant?.emoji}
                  assistantAvatarSrc={assistantContext.assistant?.avatarSrc}
                  shouldAutoSelectCreatedAssistant={false}
                  assistantTriggerAction={assistantTriggerAction}
                  side="bottom"
                  iconOnly={iconOnly}
                  nameRef={nameRef}
                  onDialogCloseAutoFocus={handleRestoreComposerFocus}
                  onAssistantChange={handleAssistantChange}
                />
              )}
            </ConversationIdentityCapsule>
          ) : undefined
        }
        topRightTool={
          showConversation ? (
            <>
              {props.resourcePaneCount && <ResourcePaneCountButton {...props.resourcePaneCount} />}
              <TopicRightPane.Shortcuts
                browserEnabled={
                  !!assistantContext.assistant && assistantContext.assistant.settings.enableBrowser !== false
                }
              />
            </>
          ) : undefined
        }
        showTopRightToolWhenPaneOpen
        sidePanel={
          showConversation && shouldMountCitationsPanel ? (
            <React.Suspense fallback={null}>
              <CitationsPanel
                openBrowserUrl={openCitationInBrowser}
                open={citationsPanelOpen}
                onClose={() => setCitationPanelState(null)}
                citations={citationPanelCitations ?? []}
              />
            </React.Suspense>
          ) : undefined
        }
        center={center}
        rightPane={<TopicRightPane.Viewport onLocateMessage={handleLocateBranchMessage} />}
        centerId={centerSurface?.id ?? (showConversation ? 'chat-main' : undefined)}
        centerRef={centerSurface?.ref ?? (showConversation ? mainRef : undefined)}
        centerClassName={
          centerSurface?.className ??
          (showConversation ? 'transform-[translateZ(0)] relative justify-between' : undefined)
        }
      />
      {activeTopic && (
        <EditNameDialog
          open={renameDialogOpen}
          title={t('chat.topics.edit.title')}
          initialName={activeTopic.name}
          placeholder={t('chat.topics.edit.placeholder')}
          onSubmit={handleRenameTopicSubmit}
          onOpenChange={setRenameDialogOpen}
        />
      )}
    </>
  )
}

export default Chat
