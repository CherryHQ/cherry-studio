import { Eraser, ScanLine } from 'lucide-react'
import mime from 'mime'
import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, NormalTooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ContextUsageMeter, ContextUsageSummary } from '@renderer/components/chat/contextUsage'
import {
  MessageEditingProvider,
  type SavedComposerDraft,
  type StoredMessageEditDraft,
  type StoredMessageEditSession,
  useMessageEditing
} from '@renderer/components/chat/editing/MessageEditingContext'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { replaceReasoningPartText } from '@renderer/components/chat/messages/blocks/reasoningEditing'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { useConversationTopBarPortalLayout } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import { useActiveComposerOverride, useComposerLayerActive } from '@renderer/components/composer/ComposerContext'
import ComposerSurface, { type ComposerSurfaceActions } from '@renderer/components/composer/ComposerSurface'
import {
  ComposerPinnedToolsProvider,
  ComposerToolDerivedStateProvider,
  ComposerToolRuntimeHost,
  ComposerToolRuntimeProvider,
  useComposerTokenReconcile,
  useComposerToolDispatch,
  useComposerToolLauncherController,
  useComposerToolLauncherVersion,
  useComposerToolState
} from '@renderer/components/composer/ComposerToolRuntime'
import type { ComposerInputFilePreviewAction } from '@renderer/components/composer/filePreview'
import { ComposerPanelSymbol, getQuickPanelSearchAliases } from '@renderer/components/composer/quickPanel'
import { isMcpToolbarActive } from '@renderer/components/composer/tools/definitions/mcpToolbarState'
import { getComposerToolConfig } from '@renderer/components/composer/tools/registry'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { resolveSupportedReasoningEffort, resolveSupportedServiceTier } from '@renderer/components/ModelSpeedControl'
import { type QuickPanelListItem, useOptionalQuickPanelSession } from '@renderer/components/QuickPanel'
import { useCache } from '@renderer/data/hooks/useCache'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useChatWrite } from '@renderer/hooks/chat/ChatWriteContext'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useCherryCloudQuotaExhaustion } from '@renderer/hooks/useCherryCloudQuotaExhaustion'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useLatest } from '@renderer/hooks/useLatest'
import { useModelById, useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useTopicMutations } from '@renderer/hooks/useTopic'
import { useTopicAwaitingApproval, useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { useWebSearchProviders } from '@renderer/hooks/useWebSearch'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { messageEditingSessionService } from '@renderer/services/MessageEditingSessionService'
import { toast } from '@renderer/services/toast'
import { type Topic, TopicType } from '@renderer/types/topic'
import { resolveResendModelIds } from '@renderer/utils/chat/resendModelIds'
import { removeFileExtension, removeSpecialCharactersForFileName } from '@renderer/utils/file'
import { buildFilePartsForAttachments, withComposerFilePartMeta } from '@renderer/utils/file/buildFileParts'
import { getImageBlobFromSource } from '@renderer/utils/image'
import { resolveSendShortcut } from '@renderer/utils/input'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { createComposerFileTokenSourceId } from '@renderer/utils/message/composerFileTokenSource'
import { canEditAssistantMessageParts } from '@renderer/utils/message/partsHelpers'
import { resolveReasoningEffortForModel } from '@renderer/utils/model'
import { getUnavailableReasoningEfforts } from '@renderer/utils/reasoning'
import type { ComposerChatTarget, ComposerQueuedMessagePayload } from '@shared/ai/transport'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  type Model,
  type ReasoningSummary,
  type ServiceTierSelection,
  type UniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getKnowledgeBaseIdsFromParts, withKnowledgeScopePart } from '@shared/data/types/uiParts'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { imageExts, videoExts } from '@shared/utils/file'
import { getEffectiveMcpMode } from '@shared/utils/mcp'
import { isNonChatModel, isVisionModel } from '@shared/utils/model'
import { resolveReadyWebSearchProvider } from '@shared/utils/webSearch'

import { CherryCloudQuotaNotice } from '../CherryCloudQuotaNotice'
import { createComposerUserMessageParts, trimComposerDraftBoundaryBlankLines } from '../composerDraft'
import type { InputHistoryDirection } from '../inputHistoryNavigation'
import { ProviderQuotaNotice } from '../ProviderQuotaNotice'
import { QueuedFollowupsDock } from '../QueuedFollowupsDock'
import { SubscriptionModelNotice } from '../SubscriptionModelNotice'
import {
  isSameComposerSerializedDraft,
  type ComposerDraftToken,
  type ComposerSerializedDraft,
  type ComposerSerializedToken
} from '../tokens'
import { type FollowupEditLease, type FollowupQueueItem, useFollowupQueue } from '../useFollowupQueue'
import { useInputHistory } from '../useInputHistory'
import {
  type ChatComposerControlsRenderer,
  type ComposerInputAdapter,
  type ComposerUnifiedPanelControl,
  renderChatHomeControls,
  renderChatHomeInputControls,
  renderChatInputControls,
  renderChatToolbarControls
} from './chat/chatComposerControls'
import {
  type ChatComposerResolvedContext,
  type ChatContextUsageSource,
  useChatComposerStateSelector,
  useChatComposerStateStore,
  useChatContextUsage
} from './chat/ChatComposerStateContext'
import { ChatModelControl } from './chat/ChatConversationControls'
import {
  type ChatComposerDraftCache,
  hasChatDraftContent,
  readChatDraftCache,
  registerChatDraftPresence,
  writeChatDraftCache
} from './chat/chatDraftCache'
import {
  createEditableMessageDraft,
  getEditableKnowledgeBases,
  replaceEditedMessageParts
} from './chat/messageEditingDraft'
import { useChatMentionedModels } from './chat/useChatMentionedModels'
import { useNoteReferenceMentionItems } from './chat/useNoteReferenceMentionItems'
import {
  chatComposerTokenId,
  fileToComposerToken,
  getComposerTokenIds,
  knowledgeBaseToComposerToken
} from './chatComposerTokens'
import { ComposerDictationButton } from './shared/ComposerDictationButton'
import { type AddNewTopicPayload, emptyActions, type ProviderActionHandlers } from './shared/composerProviderActions'
import {
  buildComposerQueuedPayload,
  getComposerHistoryText,
  hasUnsyncedComposerAttachments
} from './shared/composerQueuedPayload'
import { useComposerQuoteInsertion } from './shared/composerQuote'
import { type ComposerToolbarCustomTool, ComposerToolbarShortcuts } from './shared/ComposerToolbarShortcuts'
import { useComposerFileCapabilities } from './shared/useComposerFileCapabilities'
import { useComposerKnowledgeBaseScope } from './shared/useComposerKnowledgeBaseScope'
import { useComposerPrefill } from './shared/useComposerPrefill'
import { useComposerToolbarPinnedTools } from './shared/useComposerToolbarPinnedTools'
import { useEntityReferenceMentionSource } from './shared/useEntityReferenceMentionSource'
import { useScreenshotChat } from './shared/useScreenshotChat'

const logger = loggerService.withContext('ChatComposer')
const CHAT_MANAGED_TOKEN_KINDS = ['file', 'knowledge'] as const satisfies readonly ComposerDraftToken['kind'][]
const CHAT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE = [
  'file'
] as const satisfies readonly ComposerDraftToken['kind'][]
const CHAT_NEW_CONVERSATION_TOOL_ID = 'composer:new-conversation'
const CHAT_CLEAR_CONTEXT_TOOL_ID = 'composer:clear-context'
const EMPTY_MODELS: Model[] = []
const isChatModel = (model: Model) => !isNonChatModel(model)
const resolveCurrentModelRecord = (candidate: Model, currentModels: readonly Model[]) =>
  currentModels.find((current) => current.id === candidate.id) ?? candidate
const openChatMcpStatusPanel = ({
  unifiedPanelControl
}: {
  unifiedPanelControl?: Parameters<ComposerToolbarCustomTool['onSelect']>[0]['unifiedPanelControl']
}) => unifiedPanelControl?.open({ launcherId: ComposerPanelSymbol.McpStatus, searchText: 'MCP' })

export type { ChatComposerResolvedContext, ChatContextUsageSource }

export interface ChatConversationControlsSnapshot {
  scopeKey: string
  supportsImageInput: boolean
  mentionedModels: Model[]
  mentionedModelSelectorValue: Model[]
  lockedMentionedModels: Model[]
  /** The models a send from the composer requests; empty leaves the choice to the topic's assistant. */
  submittedMentionedModels: Model[]
  mentionedModelMultiSelectMode: boolean
  onModelSelect: (model: Model | undefined) => void
  onMentionedModelsSelect: (models: Model[]) => void
  onMentionedModelMultiSelectModeChange: (enabled: boolean) => void
  onMentionedModelSelectorRestore: () => void
}

export type ChatConversationControlsChangeHandler = (snapshot: ChatConversationControlsSnapshot | null) => void

export interface ChatComposerProps {
  topic?: Topic
  contextUsage?: ChatContextUsageSource | null
  /** Model of the topic's latest assistant reply; restored when the topic is opened. */
  lastUsedModelId?: UniqueModelId | null
  lastUsedModelPending?: boolean
  /** The latest reply failed because a provider other than Cherry Cloud ran out of quota. */
  providerQuotaExhausted?: boolean
  scopeKey?: string
  topicId?: string
  assistantId?: string
  resolvedContext?: ChatComposerResolvedContext
  resolvedProviders?: Provider[]
  externalContextControls?: boolean
  onConversationControlsChange?: ChatConversationControlsChangeHandler
  onSend: (
    text: string,
    options?: {
      mentionedModels?: UniqueModelId[]
      userMessageParts?: CherryMessagePart[]
      reasoningEffort?: ReasoningEffortOption
      serviceTier?: ServiceTierSelection
      fastMode?: boolean
      chatTarget?: ComposerChatTarget
    }
  ) => boolean | void | Promise<boolean | void>
  chatTarget?: ComposerChatTarget
  sendDisabled?: boolean
  useMentionedModelSelector?: boolean
  onDraftAssistantChange?: (assistantId: string | null) => void | Promise<void>
  onNewTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  onCreateEmptyTopic?: (payload?: AddNewTopicPayload) => void | Promise<void>
  previewInputFile?: ComposerInputFilePreviewAction
  /** The latest reply failed at another provider in a way a subscription model can get past. */
  suggestSubscriptionModel?: boolean
}

interface InputHistoryToolSnapshot extends Pick<SavedComposerDraft, 'files' | 'selectedKnowledgeBases'> {
  mentionedModels: Model[]
  knowledgeBaseIds: string[]
}

type ComposerFilePart = Extract<CherryMessagePart, { type: 'file' }>

type ComposerSurfaceProps = React.ComponentProps<typeof ComposerSurface>

function ChatComposerContextUsage({ usage: propUsage }: { usage?: ChatContextUsageSource | null }) {
  const usage = useChatContextUsage(propUsage)
  const { t } = useTranslation()
  const { model } = useModelById(usage?.modelId)
  const [contextUsageFormat] = usePreference('chat.input.context_usage_format')
  const maxTokens = model?.contextWindow
  if (!usage || !model || typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) return null

  if (usage.contextTokens === 'pending') {
    const hint = t('chat.input.context_usage_pending')
    return (
      <NormalTooltip side="top" content={hint}>
        <span role="status" tabIndex={0} aria-label={hint} className="mx-1.25 text-xs text-muted-foreground">
          {t('agent.right_pane.info.context_usage')}…
        </span>
      </NormalTooltip>
    )
  }

  const percentage = (usage.contextTokens / maxTokens) * 100
  const label = t('agent.right_pane.info.context_usage')

  return (
    <NormalTooltip
      side="top"
      sideOffset={8}
      showArrow={false}
      contentProps={{
        className:
          'w-64 max-w-64 rounded-md border border-border bg-card p-3 text-card-foreground shadow-md dark:bg-card dark:text-card-foreground'
      }}
      content={
        <ContextUsageSummary
          title={label}
          emptyLabel={t('common.none')}
          tokenFormat={contextUsageFormat}
          data={{ usedTokens: usage.contextTokens, maxTokens, percentage, modelName: model.name }}
        />
      }>
      <ContextUsageMeter className="mx-1.25" label={label} percentage={percentage} />
    </NormalTooltip>
  )
}

function ChatComposerNotices({
  quotaExhaustion,
  providerQuotaExhaustedProp,
  suggestSubscriptionModelProp,
  loading,
  effectiveSubmittedModels,
  effectiveSubmittedModel,
  isMentionedModelSelectorLocked,
  onSelectSubscriptionModel
}: {
  quotaExhaustion: ReturnType<typeof useCherryCloudQuotaExhaustion>
  providerQuotaExhaustedProp?: boolean
  suggestSubscriptionModelProp?: boolean
  loading: boolean
  effectiveSubmittedModels: Model[]
  effectiveSubmittedModel: Model | undefined
  isMentionedModelSelectorLocked: boolean
  onSelectSubscriptionModel: (model: Model | undefined) => void
}) {
  const storeNotices = useChatComposerStateSelector(
    (state) => ({
      providerQuotaExhausted: state?.providerQuotaExhausted ?? false,
      suggestSubscriptionModel: state?.suggestSubscriptionModel ?? false
    }),
    (a, b) =>
      a.providerQuotaExhausted === b.providerQuotaExhausted && a.suggestSubscriptionModel === b.suggestSubscriptionModel
  )
  const providerQuotaExhausted = providerQuotaExhaustedProp ?? storeNotices.providerQuotaExhausted
  const suggestSubscriptionModel = suggestSubscriptionModelProp ?? storeNotices.suggestSubscriptionModel
  // Once the user has moved to a Cherry Cloud model, the subscription suggestion has served its purpose.
  const showProviderQuotaNotice =
    providerQuotaExhausted &&
    !loading &&
    !effectiveSubmittedModels.some((model) => isManagedCherryCloudModel(model.providerId))

  return (
    <>
      {quotaExhaustion && quotaExhaustion.reason !== 'unknown' ? (
        <CherryCloudQuotaNotice exhaustion={quotaExhaustion} />
      ) : showProviderQuotaNotice ? (
        <ProviderQuotaNotice />
      ) : null}
      <SubscriptionModelNotice
        providerFailed={suggestSubscriptionModel && !isMentionedModelSelectorLocked}
        currentModel={effectiveSubmittedModel}
        filter={isChatModel}
        onSelect={onSelectSubscriptionModel}
      />
    </>
  )
}

interface ChatComposerPresentationProps {
  placement: 'home' | 'docked'
  compactWhenSingleLine?: boolean
}

type ChatComposerRootProps = ChatComposerProps &
  ChatComposerPresentationProps & {
    renderControls: ChatComposerControlsRenderer
    forceNarrowLayout?: boolean
    deferQuickPanel?: boolean
  }

type ChatPlacementPresentationProps =
  | { externalContextControls: true; compactWhenSingleLine?: boolean }
  | { externalContextControls?: false; compactWhenSingleLine?: never }
type ChatPlacementHomeProps = Omit<ChatComposerProps, 'externalContextControls'> & ChatPlacementPresentationProps
type ChatPlacementDockedProps = Omit<ChatComposerProps, 'externalContextControls' | 'onDraftAssistantChange'> &
  ChatPlacementPresentationProps
type ChatPlacementComposerProps =
  | (ChatPlacementHomeProps & { placement: 'home' })
  | (ChatPlacementDockedProps & { placement: 'docked' })

const ChatComposerRoot = ({
  topic,
  contextUsage,
  lastUsedModelId,
  lastUsedModelPending,
  providerQuotaExhausted,
  scopeKey,
  topicId,
  assistantId,
  resolvedContext,
  resolvedProviders,
  externalContextControls,
  onConversationControlsChange,
  onSend,
  chatTarget,
  sendDisabled,
  placement,
  compactWhenSingleLine = false,
  useMentionedModelSelector,
  onDraftAssistantChange,
  onNewTopic,
  onCreateEmptyTopic,
  previewInputFile,
  suggestSubscriptionModel,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false
}: ChatComposerRootProps) => {
  const resolvedScopeKey = scopeKey ?? topic?.id
  const resolvedTopicId = topicId ?? topic?.id
  const resolvedAssistantId = assistantId ?? topic?.assistantId
  const draftCacheScopeKey = resolvedTopicId ?? resolvedScopeKey ?? ''
  const actionsRef = useRef<ProviderActionHandlers>({ ...emptyActions })
  // Snapshot the topic draft before mounting its tool provider: files seed the provider synchronously so
  // the surface's managed-token sync does not strip restored file tokens, and the same snapshot
  // feeds text/draftTokens in ChatComposerInner so files and tokens stay consistent.
  const initialDraftRef = useRef<{
    scopeKey: string
    draft: ChatComposerDraftCache
    editSession?: StoredMessageEditSession
  } | null>(null)
  if (initialDraftRef.current?.scopeKey !== draftCacheScopeKey) {
    initialDraftRef.current = {
      scopeKey: draftCacheScopeKey,
      draft: readChatDraftCache(draftCacheScopeKey),
      editSession: resolvedTopicId
        ? messageEditingSessionService.getSession<MessageListItem>(resolvedTopicId)
        : undefined
    }
  }
  const initialDraft = initialDraftRef.current.draft
  const initialEditSession = initialDraftRef.current.editSession
  const initialState = useMemo(
    () => ({
      files: initialEditSession?.draft ? initialEditSession.draft.files : initialDraft.files,
      mentionedModels: [] as Model[],
      selectedKnowledgeBases: [] as KnowledgeBase[],
      isExpanded: false,
      couldAddImageFile: false,
      extensions: [] as string[]
    }),
    [initialDraft, initialEditSession]
  )

  return (
    <MessageEditingProvider scopeKey={resolvedScopeKey}>
      <ComposerToolRuntimeProvider
        initialState={initialState}
        actions={{
          addNewTopic: () => actionsRef.current.addNewTopic(),
          onTextChange: (updater) => actionsRef.current.onTextChange(updater)
        }}>
        {resolvedScopeKey ? (
          <ChatComposerInner
            scopeKey={resolvedScopeKey}
            topicId={resolvedTopicId}
            contextUsage={contextUsage}
            lastUsedModelId={lastUsedModelId}
            lastUsedModelPending={lastUsedModelPending}
            providerQuotaExhausted={providerQuotaExhausted}
            assistantId={resolvedAssistantId}
            resolvedContext={resolvedContext}
            resolvedProviders={resolvedProviders}
            externalContextControls={externalContextControls}
            onConversationControlsChange={onConversationControlsChange}
            initialDraft={initialDraft}
            initialEditSession={initialEditSession}
            draftCacheScopeKey={draftCacheScopeKey}
            actionsRef={actionsRef}
            onSend={onSend}
            chatTarget={chatTarget}
            sendDisabled={sendDisabled}
            placement={placement}
            compactWhenSingleLine={compactWhenSingleLine}
            useMentionedModelSelector={useMentionedModelSelector}
            onDraftAssistantChange={onDraftAssistantChange}
            onNewTopic={onNewTopic}
            onCreateEmptyTopic={onCreateEmptyTopic}
            previewInputFile={previewInputFile}
            suggestSubscriptionModel={suggestSubscriptionModel}
            renderControls={renderControls}
            forceNarrowLayout={forceNarrowLayout}
            deferQuickPanel={deferQuickPanel}
          />
        ) : null}
      </ComposerToolRuntimeProvider>
    </MessageEditingProvider>
  )
}

interface ChatComposerInnerProps extends Omit<ChatComposerProps, 'scopeKey'>, ChatComposerPresentationProps {
  scopeKey: string
  initialDraft: ChatComposerDraftCache
  initialEditSession?: StoredMessageEditSession
  draftCacheScopeKey: string
  actionsRef: React.RefObject<ProviderActionHandlers>
  renderControls: ChatComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
}

const ChatComposerInner = ({
  scopeKey,
  topicId,
  contextUsage,
  lastUsedModelId: lastUsedModelIdProp,
  lastUsedModelPending: lastUsedModelPendingProp,
  providerQuotaExhausted: providerQuotaExhaustedProp,
  assistantId,
  resolvedContext: resolvedContextProp,
  resolvedProviders: resolvedProvidersProp,
  externalContextControls = false,
  onConversationControlsChange,
  initialDraft,
  initialEditSession,
  draftCacheScopeKey,
  actionsRef,
  onSend,
  chatTarget: chatTargetProp,
  sendDisabled = false,
  placement,
  compactWhenSingleLine = false,
  useMentionedModelSelector,
  onDraftAssistantChange,
  onNewTopic,
  onCreateEmptyTopic,
  previewInputFile,
  suggestSubscriptionModel: suggestSubscriptionModelProp,
  renderControls,
  forceNarrowLayout = false,
  deferQuickPanel = false
}: ChatComposerInnerProps) => {
  const { t } = useTranslation()
  const composerStateStore = useChatComposerStateStore()
  const storeLastUsedModel = useChatComposerStateSelector(
    (state) => ({
      id: state?.lastUsedModelId ?? null,
      pending: state?.lastUsedModelPending ?? false
    }),
    (a, b) => a.id === b.id && a.pending === b.pending
  )
  const storeAssistantContext = useChatComposerStateSelector((state) => state?.assistantContext, Object.is)
  const storeProviders = useChatComposerStateSelector((state) => state?.providers, Object.is)
  const lastUsedModelId = lastUsedModelIdProp !== undefined ? lastUsedModelIdProp : storeLastUsedModel.id
  const lastUsedModelPending =
    lastUsedModelPendingProp !== undefined ? lastUsedModelPendingProp : storeLastUsedModel.pending
  const resolvedContext = resolvedContextProp ?? storeAssistantContext
  const resolvedProviders = resolvedProvidersProp ?? storeProviders
  const streamScopeKey = topicId ?? scopeKey
  const awaitingApproval = useTopicAwaitingApproval(streamScopeKey)
  const scope = TopicType.Chat
  const config = getComposerToolConfig(scope)
  const { files, mentionedModels, selectedKnowledgeBases, isExpanded } = useComposerToolState()
  const { setFiles, setMentionedModels, setSelectedKnowledgeBases, setIsExpanded, toolsRegistry } =
    useComposerToolDispatch()
  const { getLaunchers, dispatchLauncher } = useComposerToolLauncherController()
  const toolLaunchersVersion = useComposerToolLauncherVersion()
  const loadedContext = useAssistant(externalContextControls ? null : assistantId, {
    loadDefaultModel: !externalContextControls
  })
  const {
    assistant,
    isLoading: isAssistantLoading,
    model,
    isModelPending,
    isModelMissing,
    setModel,
    updateAssistantSettings
  } = resolvedContext ?? loadedContext
  const { updateTopic } = useTopicMutations()
  const { model: lastUsedModel, isLoading: isLastUsedModelLoading } = useModelById(lastUsedModelId)
  const [storedSendShortcut] = usePreference('chat.input.send_message_shortcut')
  const sendMessageShortcut = resolveSendShortcut(storedSendShortcut)
  const [enableSpellCheck] = usePreference('app.spell_check.enabled')
  const {
    pinnedIds: pinnedToolIds,
    setPinnedIds: setPinnedToolIds,
    resetPinnedIds: resetPinnedToolIds,
    isDefault: pinnedToolsAtDefault,
    customizeOpen: customizeToolbarOpen,
    setCustomizeOpen: setCustomizeToolbarOpen,
    customizeFooterAction
  } = useComposerToolbarPinnedTools('chat.input.toolbar.pinned_tools')
  const [modelToolsPreferred] = usePreference('chat.web_search.model_tools_preferred')
  const {
    providers: webSearchProviders,
    defaultSearchKeywordsProvider,
    defaultFetchUrlsProvider
  } = useWebSearchProviders()
  const [fontSize] = usePreference('chat.message.font_size')
  const [renderInputMessageAsMarkdown] = usePreference('chat.message.render_as_markdown')
  const [narrowMode] = usePreference('chat.narrow_mode')
  // Yield the same rail gutter as the message column so the composer stays aligned.
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const { available: topBarPortalAvailable, iconOnly: topBarPortalIconOnly } = useConversationTopBarPortalLayout()
  const composerOverridden = useActiveComposerOverride() !== null
  const layerActive = useComposerLayerActive()
  const [searching, setSearching] = useCache('chat.web_search.searching')
  const [isMultiSelectMode] = useCache('chat.multi_select_mode')
  const chatWrite = useChatWrite()
  const { editingMessage, isSavingEditing, cancelEditing, stopEditing, syncTopic } = useMessageEditing()
  const editingMessageForCurrentTopic = topicId && editingMessage?.message.topicId === topicId ? editingMessage : null
  const staleEditingMessage = editingMessage && !editingMessageForCurrentTopic
  const initialEditDraft = initialEditSession?.draft
  // Assistant edits expose the reasoning above the main text. Signed reasoning
  // is saved with a replay marker so the main-process pipeline can send the
  // corrected text as a plain `<think>` block. A message with several reasoning
  // parts keeps the plain anchor behaviour.
  const editingReasoning = useMemo(() => {
    const snapshot = editingMessageForCurrentTopic
    if (!snapshot || snapshot.message.role !== 'assistant') return undefined
    const reasoningIndexes = snapshot.parts.flatMap((part, index) => (part.type === 'reasoning' ? [index] : []))
    if (reasoningIndexes.length !== 1) return undefined
    const index = reasoningIndexes[0]
    const part = snapshot.parts[index]
    if (part.type !== 'reasoning') return undefined
    return { index, text: part.text ?? '' }
  }, [editingMessageForCurrentTopic])
  const [reasoningDraft, setReasoningDraft] = useState(() => initialEditDraft?.reasoningDraft ?? '')
  const reasoningDraftRef = useLatest(reasoningDraft)
  const reasoningHydratedSessionIdRef = useRef<number | null>(
    initialEditSession && initialEditDraft ? initialEditSession.snapshot.editingSessionId : null
  )
  useEffect(() => {
    const currentSessionId = editingMessageForCurrentTopic?.editingSessionId ?? null
    if (currentSessionId !== null && reasoningHydratedSessionIdRef.current === currentSessionId) return
    reasoningHydratedSessionIdRef.current = currentSessionId
    setReasoningDraft(editingReasoning?.text ?? '')
  }, [editingMessageForCurrentTopic?.editingSessionId, editingReasoning?.index, editingReasoning?.text])
  const { isPending } = useTopicStreamStatus(streamScopeKey)
  const [sendingScopeKeys, setSendingScopeKeys] = useState<string[]>([])
  const [directSendingScopeKeys, setDirectSendingScopeKeys] = useState<string[]>([])
  const inFlightDirectSendScopeKeysRef = useRef(new Set<string>())
  const draftCacheScopeKeyRef = useLatest(draftCacheScopeKey)
  const releaseFollowupEditRef = useRef<() => void>(() => {})
  const consumeFollowupEditRef = useRef<() => void>(() => {})
  const [startingNewContextScopeKeys, setStartingNewContextScopeKeys] = useState<string[]>([])
  const isSending = sendingScopeKeys.includes(draftCacheScopeKey)
  const isDirectSending = directSendingScopeKeys.includes(draftCacheScopeKey)
  const isStartingNewContext = startingNewContextScopeKeys.includes(draftCacheScopeKey)
  const [savingEditingSessionId, setSavingEditingSessionId] = useState<number | null>(null)
  const [text, setText] = useState(() => (initialEditDraft ? initialEditDraft.text : initialDraft.text))
  const [draftTokens, setDraftTokens] = useState<ComposerSerializedToken[] | undefined>(() => {
    const initialTokens = initialEditDraft ? initialEditDraft.draftTokens : initialDraft.tokens
    return initialTokens.length ? [...initialTokens] : undefined
  })
  const surfaceGetDraftRef = useRef<ComposerSurfaceActions['getDraft']>(emptyActions.getDraft)
  const [draftTokenRevision, setDraftTokenRevision] = useState(0)
  const mentionedModelDraftRef = useRef({
    mentionedModelIds: [...initialDraft.mentionedModelIds],
    modelMultiSelectMode: initialDraft.modelMultiSelectMode
  })
  const shouldHydrateMentionedModelDraft =
    Boolean(useMentionedModelSelector) &&
    (initialDraft.mentionedModelIds.length > 0 || initialDraft.modelMultiSelectMode)
  const [isMentionedModelDraftHydrated, setIsMentionedModelDraftHydrated] = useState(!shouldHydrateMentionedModelDraft)
  const { models: draftModels, isLoading: isDraftModelsLoading } = useModels(
    { enabled: true },
    { fetchEnabled: shouldHydrateMentionedModelDraft && initialDraft.mentionedModelIds.length > 0 }
  )
  const quickPanel = useOptionalQuickPanelSession()
  const rootPanelVisible = Boolean(quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.Root)
  const knowledgeBasePanelVisible = Boolean(
    quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.KnowledgeBase
  )
  const knowledgeBasesDataEnabled =
    selectedKnowledgeBases.length > 0 ||
    initialDraft.knowledgeBaseIds.length > 0 ||
    getComposerTokenIds(draftTokens ?? [], 'knowledge').size > 0 ||
    Boolean(editingMessageForCurrentTopic) ||
    rootPanelVisible ||
    knowledgeBasePanelVisible
  const { bases: allKnowledgeBases, isLoading: isKnowledgeBasesLoading } = useKnowledgeBases({
    enabled: knowledgeBasesDataEnabled
  })
  const filesRef = useLatest(files)
  const selectedKnowledgeBasesRef = useLatest(selectedKnowledgeBases)
  const mentionedModelsRef = useLatest(mentionedModels)
  const editingMessageForCurrentTopicRef = useLatest(editingMessageForCurrentTopic)
  const inputHistoryToolsRef = useRef<InputHistoryToolSnapshot | null>(null)
  const liveKnowledgeBaseIdsRef = useRef<string[]>([])
  const skipDraftCacheWriteForHistoryPreviewRef = useRef(false)
  const applyHistoryDraft = useCallback(
    (historyDraft: ComposerSerializedDraft, options: { source: 'history' | 'draft' }) => {
      skipDraftCacheWriteForHistoryPreviewRef.current = options.source === 'history'
      releaseFollowupEditRef.current()
      actionsRef.current.replaceDraft(historyDraft)
      setText(historyDraft.text)
      setDraftTokens(historyDraft.tokens.length ? historyDraft.tokens : undefined)

      if (options.source === 'history') {
        inputHistoryToolsRef.current ??= {
          files: filesRef.current,
          mentionedModels: mentionedModelsRef.current,
          selectedKnowledgeBases: selectedKnowledgeBasesRef.current,
          knowledgeBaseIds: [...liveKnowledgeBaseIdsRef.current]
        }
        setFiles([])
        setSelectedKnowledgeBases([])
        return
      }

      const savedTools = inputHistoryToolsRef.current
      inputHistoryToolsRef.current = null
      if (!savedTools) return
      setFiles(savedTools.files)
      setMentionedModels(savedTools.mentionedModels)
      setSelectedKnowledgeBases(savedTools.selectedKnowledgeBases)
    },
    [
      actionsRef,
      filesRef,
      mentionedModelsRef,
      selectedKnowledgeBasesRef,
      setFiles,
      setMentionedModels,
      setSelectedKnowledgeBases
    ]
  )
  const {
    isInputHistoryActive,
    navigateHistory,
    resetHistoryIndex,
    takeDraftBeforeHistory,
    peekDraftBeforeHistory,
    saveHistory
  } = useInputHistory({
    applyDraft: applyHistoryDraft
  })
  const handleInputHistoryNavigate = useCallback(
    (direction: InputHistoryDirection) => navigateHistory(direction, actionsRef.current.getDraft()),
    [actionsRef, navigateHistory]
  )
  const handleTextChange = useCallback(
    (nextText: string) => {
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      skipDraftCacheWriteForHistoryPreviewRef.current = false
      setText(nextText)
    },
    [resetHistoryIndex]
  )
  const savedDraftBeforeEditingRef = useRef<SavedComposerDraft | null>(
    initialEditSession?.savedDraftBeforeEditing ?? null
  )
  const activeEditingSessionRef = useRef<{ topicId: string; editingSessionId: number } | null>(
    initialEditSession && initialEditDraft
      ? {
          topicId: initialEditSession.snapshot.message.topicId,
          editingSessionId: initialEditSession.snapshot.editingSessionId
        }
      : null
  )
  const editSaveInFlightSessionIdRef = useRef<number | null>(null)
  const editingOriginalFilePartsByTokenIdRef = useRef(
    new Map<string, ComposerFilePart>(initialEditDraft?.originalFilePartsByTokenId ?? [])
  )
  const restoredEditingSessionIdRef = useRef<number | null>(
    initialEditSession && initialEditDraft ? initialEditSession.snapshot.editingSessionId : null
  )
  const isSavingEdit = isSavingEditing || savingEditingSessionId === editingMessageForCurrentTopic?.editingSessionId
  const { screenshotEnabled, startScreenshot } = useScreenshotChat({
    scopeKey: streamScopeKey,
    editingId: editingMessageForCurrentTopic?.editingSessionId,
    active: layerActive,
    actionsRef,
    setFiles,
    isBlocked: () => isSavingEdit || inFlightDirectSendScopeKeysRef.current.has(draftCacheScopeKeyRef.current)
  })
  const selectAssistantMessage = t('button.select_assistant')
  const displayAssistant = assistant
  const hasMissingPersistedAssistant = !!assistantId && !isAssistantLoading && !assistant
  const runtimeModel = assistant || !assistantId ? model : undefined
  const runtimeModelPending = isAssistantLoading || isModelPending
  const selectedAssistantId = assistant?.id ?? null
  const canonicalReasoningEffort = assistant?.settings.reasoning_effort ?? 'default'
  const [reasoningOverride, setReasoningOverride] = useState<{
    assistantId: string
    value: ReasoningEffortOption
    version: number
  } | null>(null)
  const reasoningMutationVersionRef = useRef(0)
  const reasoningEffort =
    reasoningOverride?.assistantId === selectedAssistantId ? reasoningOverride.value : canonicalReasoningEffort
  const canonicalServiceTier = assistant?.settings.service_tier ?? 'standard'
  const [serviceTierOverride, setServiceTierOverride] = useState<{
    assistantId: string
    value: ServiceTierSelection
    version: number
  } | null>(null)
  const serviceTierMutationVersionRef = useRef(0)
  const serviceTier =
    serviceTierOverride?.assistantId === selectedAssistantId ? serviceTierOverride.value : canonicalServiceTier
  const [fastMode, setFastMode] = useState(false)

  // A local override only bridges the latest PATCH/revalidation window. Do
  // not retire it on an intermediate refresh from an older mutation.
  useEffect(() => {
    setReasoningOverride((current) => {
      if (!current) return current
      if (current.assistantId !== selectedAssistantId) return null
      return current
    })
  }, [selectedAssistantId])

  useEffect(() => {
    setServiceTierOverride((current) => {
      if (!current) return current
      return current.assistantId === selectedAssistantId ? current : null
    })
  }, [selectedAssistantId])

  const handleModelSelect = useCallback(
    (nextModel: Model | undefined) => {
      if (!nextModel) return
      if (!assistant) return

      const nextReasoningEffort = resolveReasoningEffortForModel(nextModel, reasoningEffort)
      const version = ++reasoningMutationVersionRef.current
      setReasoningOverride({
        assistantId: assistant.id,
        value: nextReasoningEffort ?? 'default',
        version
      })
      // No web-search reconciliation here: `setModel` already runs `reconcileWebSearchForModel`
      // with the provider data owned by that operation. Repeating it here would duplicate the
      // state transition against the composer's presentation-oriented provider list.
      const extraSettings: {
        reasoning_effort?: ReasoningEffortOption
      } = {}
      if (reasoningOverride?.assistantId === assistant.id) {
        extraSettings.reasoning_effort = nextReasoningEffort
      }
      const update = setModel(nextModel, extraSettings)
      return update
        ?.then(() => {
          setReasoningOverride((current) => (current?.version === version ? null : current))
        })
        .catch((error) => {
          setReasoningOverride((current) => (current?.version === version ? null : current))
          throw error
        })
    },
    [assistant, reasoningEffort, reasoningOverride, setModel]
  )

  const {
    mentionedModelSelectorValue,
    mentionedModelMultiSelectMode,
    handleMentionedModelsSelect: selectMentionedModels,
    handleMentionedModelMultiSelectModeChange: changeMentionedModelMultiSelectMode,
    handleMentionedModelSelectorRestore: restoreMentionedModelSelector,
    restoreMentionedModelDraft,
    restoreMentionedModelSelection
  } = useChatMentionedModels({
    enabled: useMentionedModelSelector,
    runtimeModel,
    runtimeModelPending,
    topicLastModel: lastUsedModel,
    topicLastModelPending: lastUsedModelPending || (!!lastUsedModelId && isLastUsedModelLoading),
    selectedAssistantId,
    topicId: scopeKey,
    mentionedModels,
    setMentionedModels,
    preserveExplicitSelectionOnRuntimeChange: !assistant && !assistantId,
    onModelSelect: handleModelSelect
  })
  const mentionedModelSelectorValueRef = useLatest(mentionedModelSelectorValue)
  const mentionedModelMultiSelectModeRef = useLatest(mentionedModelMultiSelectMode)
  const runtimeModelRef = useLatest(runtimeModel)

  useEffect(() => {
    if (isMentionedModelDraftHydrated || !useMentionedModelSelector) return
    if (runtimeModelPending || (initialDraft.mentionedModelIds.length > 0 && isDraftModelsLoading)) return

    const modelById = new Map(draftModels.map((model) => [model.id, model]))
    const restoredModels = initialDraft.mentionedModelIds.flatMap((modelId) => {
      const restoredModel = modelById.get(modelId)
      return restoredModel ? [restoredModel] : []
    })
    if (initialDraft.mentionedModelIds.length > 0 && restoredModels.length === 0) {
      restoreMentionedModelSelector()
    } else if (initialDraft.mentionedModelIds.length > 0 || initialDraft.modelMultiSelectMode) {
      restoreMentionedModelDraft(restoredModels, initialDraft.modelMultiSelectMode)
    }
    setIsMentionedModelDraftHydrated(true)
  }, [
    draftModels,
    initialDraft.mentionedModelIds,
    initialDraft.modelMultiSelectMode,
    isDraftModelsLoading,
    isMentionedModelDraftHydrated,
    restoreMentionedModelDraft,
    restoreMentionedModelSelector,
    runtimeModelPending,
    useMentionedModelSelector
  ])

  useEffect(() => {
    if (!useMentionedModelSelector || !isMentionedModelDraftHydrated) return
    mentionedModelDraftRef.current = {
      mentionedModelIds: mentionedModels.map((model) => model.id),
      modelMultiSelectMode: mentionedModelMultiSelectMode
    }
  }, [isMentionedModelDraftHydrated, mentionedModelMultiSelectMode, mentionedModels, useMentionedModelSelector])

  const selectedKnowledgeBasesScopeKey = `${scopeKey}:${selectedAssistantId ?? 'no-assistant'}`
  const knowledgeBaseRetrievalLabel = t('chat.input.knowledge_base_retrieval_label')
  const {
    selectableKnowledgeBases,
    selectedKnowledgeBasesInScope,
    resolveKnowledgeBaseMarker,
    restoreKnowledgeBaseSelection,
    isKnowledgeBaseDraftHydrated,
    knowledgeBaseIdsRef,
    syncKnowledgeBaseIds,
    resetKnowledgeBaseDraftScope
  } = useComposerKnowledgeBaseScope({
    configuredKnowledgeBaseIds: assistant?.knowledgeBaseIds,
    allKnowledgeBases,
    isKnowledgeBasesLoading,
    isKnowledgeBasesEnabled: knowledgeBasesDataEnabled,
    scopeKey: selectedKnowledgeBasesScopeKey,
    draftScopeKey: draftCacheScopeKey,
    selectedKnowledgeBases,
    setSelectedKnowledgeBases,
    knowledgeBaseRetrievalLabel,
    initialKnowledgeBaseIds: initialEditDraft ? initialEditDraft.knowledgeBaseIds : initialDraft.knowledgeBaseIds
  })

  const exitInputHistoryPreview = useCallback(() => {
    const draft = takeDraftBeforeHistory()
    const tools = inputHistoryToolsRef.current
    inputHistoryToolsRef.current = null
    skipDraftCacheWriteForHistoryPreviewRef.current = false
    return { draft, tools }
  }, [takeDraftBeforeHistory])
  const exitInputHistoryPreviewForModelChange = useCallback(() => {
    const historyPreview = exitInputHistoryPreview()
    if (!historyPreview.draft) return

    const visibleDraft = actionsRef.current.getDraft()
    writeChatDraftCache(draftCacheScopeKey, {
      text: visibleDraft.text,
      tokens: visibleDraft.tokens,
      files: filesRef.current,
      knowledgeBaseIds: knowledgeBaseIdsRef.current,
      ...mentionedModelDraftRef.current
    })
  }, [actionsRef, draftCacheScopeKey, exitInputHistoryPreview, filesRef, knowledgeBaseIdsRef])
  const handleMentionedModelsSelect = useCallback(
    (nextModels: Model[]) => {
      exitInputHistoryPreviewForModelChange()
      selectMentionedModels(nextModels)
    },
    [exitInputHistoryPreviewForModelChange, selectMentionedModels]
  )
  // Go through the composer's own picker path so the visible model selection follows the switch.
  const selectSubscriptionModel = useCallback(
    (nextModel: Model | undefined) => {
      if (!nextModel) return
      if (!useMentionedModelSelector) return void handleModelSelect(nextModel)
      // Multi-select only mentions models per turn; leave it so the switch reaches the assistant model.
      if (mentionedModelMultiSelectModeRef.current) changeMentionedModelMultiSelectMode(false)
      handleMentionedModelsSelect([nextModel])
    },
    [
      changeMentionedModelMultiSelectMode,
      handleMentionedModelsSelect,
      handleModelSelect,
      mentionedModelMultiSelectModeRef,
      useMentionedModelSelector
    ]
  )
  const handleMentionedModelMultiSelectModeChange = useCallback(
    (enabled: boolean) => {
      changeMentionedModelMultiSelectMode(enabled)
    },
    [changeMentionedModelMultiSelectMode]
  )
  const handleMentionedModelSelectorRestore = useCallback(() => {
    exitInputHistoryPreviewForModelChange()
    restoreMentionedModelSelector()
  }, [exitInputHistoryPreviewForModelChange, restoreMentionedModelSelector])

  const selectedModelForMissingAssistantDefault =
    assistant && !assistant.modelId ? mentionedModelSelectorValue[0] : undefined
  const originalModels = editingMessageForCurrentTopic?.lockedMentionedModels ?? EMPTY_MODELS
  const lockedMentionedModels = originalModels.length > 1 ? originalModels : EMPTY_MODELS
  // forkAndResend also preserves a single original model on assistant-free topics.
  // The message snapshot has no capabilities, so resolve it before checking attachments.
  const inheritedModel = !assistantId && originalModels.length === 1 ? originalModels[0] : undefined
  const { model: resolvedInheritedModel } = useModelById(inheritedModel?.id)
  const shouldLoadProviders =
    !resolvedProviders &&
    Boolean(
      runtimeModel ||
      mentionedModels.length > 0 ||
      mentionedModelSelectorValue.length > 0 ||
      lockedMentionedModels.length > 0
    )
  const { providers: loadedProviders } = useProviders(undefined, { enabled: shouldLoadProviders })
  const providers = resolvedProviders ?? loadedProviders
  const effectiveSubmittedModels =
    lockedMentionedModels.length > 1
      ? lockedMentionedModels
      : useMentionedModelSelector
        ? mentionedModelSelectorValue
        : mentionedModels.length > 0
          ? mentionedModels
          : runtimeModel
            ? [runtimeModel]
            : EMPTY_MODELS
  const supportsImageInput = effectiveSubmittedModels.length > 0 && effectiveSubmittedModels.every(isVisionModel)
  const supportsImageInputRef = useLatest(supportsImageInput)
  const effectiveSubmittedModel = effectiveSubmittedModels.length === 1 ? effectiveSubmittedModels[0] : undefined
  // Multi-select submits to every selected model, so any Codex model in the set can hit the sign-in wall (#26931).
  const codexProvider =
    placement === 'docked' && effectiveSubmittedModels.some((model) => model.providerId === OPENAI_CODEX_PROVIDER_ID)
      ? providers.find((provider) => provider.id === OPENAI_CODEX_PROVIDER_ID)
      : undefined
  const codexSignInRequired = codexProvider?.authType === 'api-key'
  // Persisted assistant refreshes may clear transient mentions; submit the visible selector
  // snapshot so the next turn cannot fall back to stale assistant state.
  // Without an assistant or topic history, the visible selection can still differ from what the default
  // dispatch would use (history restored B, then was cleared in place), so the override must follow it.
  const selectorDiffersFromRuntime =
    mentionedModelSelectorValue.length > 0 &&
    (mentionedModelSelectorValue.length !== 1 || mentionedModelSelectorValue[0].id !== runtimeModel?.id)
  const submittedMentionedModels =
    (assistant || lastUsedModelId || selectorDiffersFromRuntime) && useMentionedModelSelector
      ? mentionedModelSelectorValue
      : mentionedModels
  const { models: queueModels, isLoading: areModelsLoading } = useModels()
  const isEditingUserMessage = editingMessageForCurrentTopic?.message.role === 'user'
  const membershipIds =
    isEditingUserMessage && editingMessageForCurrentTopic
      ? (chatWrite?.getDirectAssistantModelIds?.(editingMessageForCurrentTopic.message.id) ??
        originalModels.map((model) => model.id))
      : []
  const resendModelIds = resolveResendModelIds(membershipIds, Boolean(assistantId))
  // Unknown ids remain in resendModelIds for dispatch but cannot be classified.
  const resendModels = resendModelIds.flatMap((id) => {
    const record = queueModels.find((model) => model.id === id) ?? originalModels.find((model) => model.id === id)
    return record ? [record] : []
  })
  const unresolvedResendModelIds = isEditingUserMessage
    ? resendModelIds.filter((id) => !resendModels.some((model) => model.id === id))
    : []
  const resendValidationModels = resendModelIds.length > 0 ? resendModels : model ? [model] : EMPTY_MODELS
  const validationModels = isEditingUserMessage ? resendValidationModels : effectiveSubmittedModels
  const pendingModels = isEditingUserMessage ? resendModels : submittedMentionedModels
  const validationPending =
    isEditingUserMessage && resendModelIds.length === 0
      ? isModelPending
      : (pendingModels.length > 0 || unresolvedResendModelIds.length > 0) && areModelsLoading
  const isValidationBlockingSend = validationPending && editingMessageForCurrentTopic?.message.role !== 'assistant'
  const currentSubmittedModels = validationModels.map((model) => resolveCurrentModelRecord(model, queueModels))
  // Current records are authoritative for capability classification; snapshots are the fallback.
  const hasNonChatModel = !validationPending && currentSubmittedModels.some(isNonChatModel)
  // Advice follows the resend set, even when inherited replies do not activate the selector lock.
  const nonChatReason = hasNonChatModel
    ? t(resendModelIds.length > 1 ? 'chat.input.non_chat_model_locked' : 'chat.input.non_chat_model')
    : undefined
  // Without an assistant, persistent request controls have no owner. Keep per-turn Fast available.
  const speedControlModel = useMemo(
    () =>
      effectiveSubmittedModel && !selectedAssistantId
        ? { ...effectiveSubmittedModel, reasoning: undefined, requestControls: undefined }
        : effectiveSubmittedModel,
    [effectiveSubmittedModel, selectedAssistantId]
  )

  const unavailableReasoningEfforts = useMemo(() => {
    if (!speedControlModel || !assistant?.settings.enableWebSearch) return []
    const provider = providers.find((provider) => provider.id === speedControlModel.providerId)
    return getUnavailableReasoningEfforts(speedControlModel, provider, {
      webSearchEnabled: true,
      clientSearchAvailable: Boolean(
        resolveReadyWebSearchProvider(webSearchProviders, defaultSearchKeywordsProvider, 'searchKeywords')
      ),
      clientFetchAvailable: Boolean(
        resolveReadyWebSearchProvider(webSearchProviders, defaultFetchUrlsProvider, 'fetchUrls')
      ),
      modelToolsPreferred,
      endpointType:
        speedControlModel.endpointTypes?.[0] ??
        (provider ? resolveGatewayChatRoute(provider, speedControlModel)?.endpointType : undefined),
      hasFunctionToolSignals: getEffectiveMcpMode(assistant) !== 'disabled'
    })
  }, [
    assistant,
    defaultFetchUrlsProvider,
    defaultSearchKeywordsProvider,
    modelToolsPreferred,
    providers,
    speedControlModel,
    webSearchProviders
  ])

  useEffect(() => {
    if (speedControlModel?.supportsFastMode !== true) setFastMode(false)
  }, [speedControlModel?.supportsFastMode])

  const handleReasoningEffortChange = useCallback(
    (option: ReasoningEffortOption) => {
      if (!selectedAssistantId) return
      const version = ++reasoningMutationVersionRef.current
      setReasoningOverride({
        assistantId: selectedAssistantId,
        value: option,
        version
      })
      void updateAssistantSettings({ reasoning_effort: option })
        .then(() => {
          setReasoningOverride((current) => (current?.version === version ? null : current))
        })
        .catch((error) => {
          setReasoningOverride((current) => (current?.version === version ? null : current))
          logger.warn('Failed to persist reasoning effort', { error })
        })
    },
    [selectedAssistantId, updateAssistantSettings]
  )
  const handleReasoningSummaryChange = useCallback(
    (summary: ReasoningSummary) => {
      void updateAssistantSettings({ reasoning_summary: summary }).catch((error) => {
        logger.warn('Failed to persist reasoning summary', { error })
      })
    },
    [updateAssistantSettings]
  )
  const handleServiceTierChange = useCallback(
    (tier: ServiceTierSelection) => {
      if (!selectedAssistantId) return
      const version = ++serviceTierMutationVersionRef.current
      setServiceTierOverride({ assistantId: selectedAssistantId, value: tier, version })
      void updateAssistantSettings({ service_tier: tier })
        .then(() => {
          setServiceTierOverride((current) => (current?.version === version ? null : current))
        })
        .catch((error) => {
          setServiceTierOverride((current) => (current?.version === version ? null : current))
          logger.warn('Failed to persist service tier', { error })
        })
    },
    [selectedAssistantId, updateAssistantSettings]
  )
  const conversationControlsSnapshot = useMemo<ChatConversationControlsSnapshot>(
    () => ({
      scopeKey,
      supportsImageInput,
      mentionedModels,
      mentionedModelSelectorValue,
      lockedMentionedModels,
      submittedMentionedModels,
      mentionedModelMultiSelectMode,
      onModelSelect: handleModelSelect,
      onMentionedModelsSelect: handleMentionedModelsSelect,
      onMentionedModelMultiSelectModeChange: handleMentionedModelMultiSelectModeChange,
      onMentionedModelSelectorRestore: handleMentionedModelSelectorRestore
    }),
    [
      handleMentionedModelMultiSelectModeChange,
      handleMentionedModelSelectorRestore,
      handleMentionedModelsSelect,
      handleModelSelect,
      lockedMentionedModels,
      mentionedModelMultiSelectMode,
      mentionedModelSelectorValue,
      mentionedModels,
      submittedMentionedModels,
      supportsImageInput,
      scopeKey
    ]
  )
  useLayoutEffect(() => {
    onConversationControlsChange?.(composerOverridden ? null : conversationControlsSnapshot)
  }, [composerOverridden, conversationControlsSnapshot, onConversationControlsChange])
  useLayoutEffect(() => {
    if (!onConversationControlsChange) return
    return () => onConversationControlsChange(null)
  }, [onConversationControlsChange])
  const hasEffectiveSubmittedModels = effectiveSubmittedModels.length > 0
  const isMentionedModelSelectorLocked = lockedMentionedModels.length > 1
  const missingAssistantMessage = hasMissingPersistedAssistant ? selectAssistantMessage : undefined
  const missingModelMessage =
    assistant && isModelMissing && !hasEffectiveSubmittedModels && !isMentionedModelSelectorLocked
      ? t('code.model_required')
      : undefined
  const missingSelectedModelMessage =
    useMentionedModelSelector && !isMentionedModelSelectorLocked && mentionedModelSelectorValue.length === 0
      ? t('code.model_required')
      : undefined
  const quotaExhaustion = useCherryCloudQuotaExhaustion(effectiveSubmittedModel)
  const quotaBlocksSend = !!quotaExhaustion && quotaExhaustion.reason !== 'unknown'
  const isModelUnavailable = !missingAssistantMessage && !runtimeModelPending && !hasEffectiveSubmittedModels

  useEffect(() => {
    if (isPending) {
      setSendingScopeKeys((prev) =>
        prev.includes(draftCacheScopeKey) ? prev.filter((key) => key !== draftCacheScopeKey) : prev
      )
    }
  }, [draftCacheScopeKey, isPending])

  const loading = isPending || isSending || awaitingApproval
  const clearContextDisabled =
    loading ||
    Boolean(editingMessageForCurrentTopic) ||
    isSavingEdit ||
    isStartingNewContext ||
    chatWrite?.canStartNewContext === false
  // Steer: while a turn is streaming (but not paused for tool approval) a new message is sent as a
  // follow-up rather than blocked — the main process persists it and yields/chains a continuation.
  const canSteer = isPending && !awaitingApproval
  const assistantName = displayAssistant?.name ?? (isAssistantLoading ? t('common.loading') : selectAssistantMessage)
  // forkAndResend uses inherited models or the runtime default, regardless of the current selector.
  const { canAddImageFile, supportedExts, acceptsFile } = useComposerFileCapabilities({
    models: isEditingUserMessage ? lockedMentionedModels : effectiveSubmittedModels,
    fallbackModel: isEditingUserMessage ? (resolvedInheritedModel ?? inheritedModel ?? runtimeModel) : runtimeModel
  })

  // Single owner of the topic draft cache. Runs after ComposerSurface's effects have synced the
  // editor to the current text, so getDraft() serializes the live tokens consistently. Every
  // persistable change is observed through text, files, knowledge bases, model selection, or the editor token revision.
  // The revision covers token-only edits whose serialized text stays unchanged.
  const activeDraftScopeKeyRef = useRef(draftCacheScopeKey)
  const composerMountedRef = useRef(true)
  const persistedOnceRef = useRef(false)
  useEffect(() => {
    if (activeDraftScopeKeyRef.current !== draftCacheScopeKey) return
    if (isInputHistoryActive || !isKnowledgeBaseDraftHydrated || !isMentionedModelDraftHydrated) return
    if (!persistedOnceRef.current) {
      persistedOnceRef.current = true
      return
    }
    if (skipDraftCacheWriteForHistoryPreviewRef.current) {
      skipDraftCacheWriteForHistoryPreviewRef.current = false
      return
    }
    if (editingMessage || activeEditingSessionRef.current) {
      syncKnowledgeBaseIds()
      return
    }
    syncKnowledgeBaseIds()
    const draft = actionsRef.current.getDraft()
    writeChatDraftCache(draftCacheScopeKey, {
      text: draft.text,
      tokens: draft.tokens,
      files,
      knowledgeBaseIds: knowledgeBaseIdsRef.current,
      ...mentionedModelDraftRef.current
    })
  }, [
    actionsRef,
    draftCacheScopeKey,
    draftTokenRevision,
    editingMessage,
    files,
    isInputHistoryActive,
    isKnowledgeBaseDraftHydrated,
    isMentionedModelDraftHydrated,
    knowledgeBaseIdsRef,
    mentionedModelMultiSelectMode,
    mentionedModels,
    syncKnowledgeBaseIds,
    text
  ])

  const readMountedDraftPresenceRef = useLatest(() => {
    const savedDraft = savedDraftBeforeEditingRef.current
    return (
      hasChatDraftContent({
        text,
        tokens: surfaceGetDraftRef.current().tokens,
        files,
        knowledgeBaseIds: knowledgeBaseIdsRef.current,
        ...mentionedModelDraftRef.current
      }) ||
      Boolean(
        savedDraft &&
        hasChatDraftContent({
          ...savedDraft,
          tokens: savedDraft.draftTokens,
          mentionedModelIds: savedDraft.mentionedModels.map((model) => model.id),
          modelMultiSelectMode: savedDraft.mentionedModelMultiSelectMode
        })
      )
    )
  })
  useEffect(
    () => registerChatDraftPresence(draftCacheScopeKey, () => readMountedDraftPresenceRef.current()),
    [draftCacheScopeKey, readMountedDraftPresenceRef]
  )

  const mergePersistedKnowledgeBaseIds = useCallback(
    (visibleIds: readonly string[]): string[] => {
      const selectableIds = new Set(selectableKnowledgeBases.map((base) => base.id))
      const unresolvedIds = knowledgeBaseIdsRef.current.filter((id) => !selectableIds.has(id))
      return [...new Set([...unresolvedIds, ...visibleIds])]
    },
    [knowledgeBaseIdsRef, selectableKnowledgeBases]
  )

  useLayoutEffect(() => {
    if (activeDraftScopeKeyRef.current !== draftCacheScopeKey || isInputHistoryActive) return
    liveKnowledgeBaseIdsRef.current = isKnowledgeBaseDraftHydrated
      ? mergePersistedKnowledgeBaseIds(selectedKnowledgeBasesInScope.map((base) => base.id))
      : [...knowledgeBaseIdsRef.current]
  }, [
    draftCacheScopeKey,
    isInputHistoryActive,
    isKnowledgeBaseDraftHydrated,
    knowledgeBaseIdsRef,
    mergePersistedKnowledgeBaseIds,
    selectedKnowledgeBasesInScope
  ])
  const persistFinalDraft = useEffectEvent((targetScopeKey: string) => {
    const activeEditSession = activeEditingSessionRef.current
    const savedDraft = savedDraftBeforeEditingRef.current
    if (activeEditSession && activeEditSession.topicId === targetScopeKey) {
      const liveDraft = isInputHistoryActive
        ? (peekDraftBeforeHistory() ?? surfaceGetDraftRef.current())
        : surfaceGetDraftRef.current()
      const liveTools = isInputHistoryActive ? inputHistoryToolsRef.current : null
      const liveFiles = liveTools?.files ?? filesRef.current
      const liveKbIds = liveTools ? [...liveTools.knowledgeBaseIds] : [...liveKnowledgeBaseIdsRef.current]
      messageEditingSessionService.updateDraft(targetScopeKey, activeEditSession.editingSessionId, {
        draft: {
          text: liveDraft.text,
          draftTokens: [...liveDraft.tokens],
          files: [...liveFiles],
          knowledgeBaseIds: liveKbIds,
          reasoningDraft: reasoningDraftRef.current,
          originalFilePartsByTokenId: new Map(editingOriginalFilePartsByTokenIdRef.current)
        },
        savedDraftBeforeEditing: savedDraft
      })
      if (!savedDraft) return
      writeChatDraftCache(targetScopeKey, {
        text: savedDraft.text,
        tokens: savedDraft.draftTokens,
        files: savedDraft.files,
        knowledgeBaseIds: savedDraft.knowledgeBaseIds,
        mentionedModelIds: savedDraft.mentionedModels.map((model) => model.id),
        modelMultiSelectMode: savedDraft.mentionedModelMultiSelectMode
      })
      return
    }
    if (isInputHistoryActive) {
      const preHistoryDraft = peekDraftBeforeHistory()
      if (!preHistoryDraft) return
      const preHistoryTools = inputHistoryToolsRef.current
      writeChatDraftCache(targetScopeKey, {
        text: preHistoryDraft.text,
        tokens: preHistoryDraft.tokens,
        files: preHistoryTools?.files ?? filesRef.current,
        knowledgeBaseIds: preHistoryTools
          ? [...preHistoryTools.knowledgeBaseIds]
          : [...liveKnowledgeBaseIdsRef.current],
        mentionedModelIds: preHistoryTools
          ? preHistoryTools.mentionedModels.map((model) => model.id)
          : mentionedModelDraftRef.current.mentionedModelIds,
        modelMultiSelectMode: mentionedModelDraftRef.current.modelMultiSelectMode
      })
      return
    }
    if (editingMessage && !savedDraft) return
    const draft = savedDraft ? { text: savedDraft.text, tokens: savedDraft.draftTokens } : surfaceGetDraftRef.current()
    writeChatDraftCache(targetScopeKey, {
      text: draft.text,
      tokens: draft.tokens,
      files: savedDraft?.files ?? filesRef.current,
      knowledgeBaseIds: savedDraft?.knowledgeBaseIds ?? knowledgeBaseIdsRef.current,
      mentionedModelIds:
        savedDraft?.mentionedModels.map((model) => model.id) ?? mentionedModelDraftRef.current.mentionedModelIds,
      modelMultiSelectMode:
        savedDraft?.mentionedModelMultiSelectMode ?? mentionedModelDraftRef.current.modelMultiSelectMode
    })
  })
  useEffect(() => {
    composerMountedRef.current = true
    return () => {
      composerMountedRef.current = false
      persistFinalDraft(activeDraftScopeKeyRef.current)
    }
  }, [])

  const applyDraftScopeSwitch = useEffectEvent((nextScopeKey: string) => {
    const prevScopeKey = activeDraftScopeKeyRef.current
    if (prevScopeKey === nextScopeKey) return

    persistFinalDraft(prevScopeKey)
    activeDraftScopeKeyRef.current = nextScopeKey
    persistedOnceRef.current = false

    releaseFollowupEditRef.current()
    resetHistoryIndex()
    inputHistoryToolsRef.current = null
    skipDraftCacheWriteForHistoryPreviewRef.current = false
    savedDraftBeforeEditingRef.current = null
    activeEditingSessionRef.current = null
    editSaveInFlightSessionIdRef.current = null
    editingOriginalFilePartsByTokenIdRef.current = new Map()
    restoredEditingSessionIdRef.current = null
    reasoningHydratedSessionIdRef.current = null
    setSavingEditingSessionId(null)
    setIsExpanded(false)
    setFastMode(false)

    const nextDraft = readChatDraftCache(nextScopeKey)
    mentionedModelDraftRef.current = {
      mentionedModelIds: [...nextDraft.mentionedModelIds],
      modelMultiSelectMode: nextDraft.modelMultiSelectMode
    }
    const nextShouldHydrate =
      Boolean(useMentionedModelSelector) && (nextDraft.mentionedModelIds.length > 0 || nextDraft.modelMultiSelectMode)
    setIsMentionedModelDraftHydrated(!nextShouldHydrate)

    const nextEditSession = topicId ? messageEditingSessionService.getSession<MessageListItem>(topicId) : undefined
    const nextEditDraft = nextEditSession?.draft
    if (nextEditSession && nextEditDraft) {
      savedDraftBeforeEditingRef.current = nextEditSession.savedDraftBeforeEditing ?? null
      activeEditingSessionRef.current = {
        topicId: nextEditSession.snapshot.message.topicId,
        editingSessionId: nextEditSession.snapshot.editingSessionId
      }
      restoredEditingSessionIdRef.current = nextEditSession.snapshot.editingSessionId
      reasoningHydratedSessionIdRef.current = nextEditSession.snapshot.editingSessionId
      editingOriginalFilePartsByTokenIdRef.current = new Map(nextEditDraft.originalFilePartsByTokenId)
      setReasoningDraft(nextEditDraft.reasoningDraft)
      liveKnowledgeBaseIdsRef.current = [...nextEditDraft.knowledgeBaseIds]
      resetKnowledgeBaseDraftScope(nextEditDraft.knowledgeBaseIds)
      setFiles([...nextEditDraft.files])
      actionsRef.current.replaceDraft(
        { text: nextEditDraft.text, tokens: nextEditDraft.draftTokens },
        { emitUpdate: false, resetHistory: true }
      )
      setText(nextEditDraft.text)
      setDraftTokens(nextEditDraft.draftTokens.length ? [...nextEditDraft.draftTokens] : undefined)
      setDraftTokenRevision(0)
      return
    }

    setReasoningDraft('')
    liveKnowledgeBaseIdsRef.current = [...nextDraft.knowledgeBaseIds]
    resetKnowledgeBaseDraftScope(nextDraft.knowledgeBaseIds)
    setFiles(nextDraft.files)
    actionsRef.current.replaceDraft(
      { text: nextDraft.text, tokens: nextDraft.tokens },
      { emitUpdate: false, resetHistory: true }
    )
    setText(nextDraft.text)
    setDraftTokens(nextDraft.tokens.length ? [...nextDraft.tokens] : undefined)
    setDraftTokenRevision(0)
  })

  useLayoutEffect(() => {
    if (activeDraftScopeKeyRef.current === draftCacheScopeKey) return
    applyDraftScopeSwitch(draftCacheScopeKey)
  }, [draftCacheScopeKey])

  const restoreSavedDraft = useCallback(() => {
    const savedDraft = savedDraftBeforeEditingRef.current
    savedDraftBeforeEditingRef.current = null
    activeEditingSessionRef.current = null

    if (!savedDraft) return

    releaseFollowupEditRef.current()
    exitInputHistoryPreview()
    actionsRef.current.replaceDraft({ text: savedDraft.text, tokens: savedDraft.draftTokens })
    setText(savedDraft.text)
    setDraftTokens(savedDraft.draftTokens)
    setFiles(savedDraft.files)
    const restoredSelectorModels =
      savedDraft.mentionedModelSelectionWasPending && savedDraft.mentionedModelSelectorValue.length === 0
        ? runtimeModelRef.current
          ? [runtimeModelRef.current]
          : []
        : savedDraft.mentionedModelSelectorValue
    restoreMentionedModelSelection(
      restoredSelectorModels,
      savedDraft.mentionedModels,
      savedDraft.mentionedModelMultiSelectMode
    )
    resetKnowledgeBaseDraftScope(savedDraft.knowledgeBaseIds)
    setSelectedKnowledgeBases(savedDraft.selectedKnowledgeBases)
  }, [
    actionsRef,
    exitInputHistoryPreview,
    resetKnowledgeBaseDraftScope,
    restoreMentionedModelSelection,
    runtimeModelRef,
    setFiles,
    setSelectedKnowledgeBases
  ])

  const handleCancelEditing = useCallback(() => {
    restoreSavedDraft()
    cancelEditing()
  }, [cancelEditing, restoreSavedDraft])
  const editingMessageId = editingMessageForCurrentTopic?.message.id
  const handleLocateEditingMessage = useCallback(() => {
    if (!editingMessageId) return
    void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE + ':' + editingMessageId, true)
  }, [editingMessageId])

  const restoreStoredEditableMessageDraft = useEffectEvent(
    (storedDraft: StoredMessageEditDraft, editingSessionId: number) => {
      releaseFollowupEditRef.current()
      editingOriginalFilePartsByTokenIdRef.current = new Map(storedDraft.originalFilePartsByTokenId)
      reasoningHydratedSessionIdRef.current = editingSessionId
      setReasoningDraft(storedDraft.reasoningDraft)
      actionsRef.current.replaceDraft({ text: storedDraft.text, tokens: storedDraft.draftTokens })
      setText(storedDraft.text)
      setDraftTokens(storedDraft.draftTokens)
      setFiles([...storedDraft.files])
      resetKnowledgeBaseDraftScope(storedDraft.knowledgeBaseIds)
      restoreKnowledgeBaseSelection(storedDraft.knowledgeBaseIds)
    }
  )

  const restoreEditableMessageDraft = useEffectEvent((nextEditingMessage: NonNullable<typeof editingMessage>) => {
    releaseFollowupEditRef.current()
    const editableDraft = createEditableMessageDraft(nextEditingMessage.parts, nextEditingMessage.message.id)
    const originalFilePartsByTokenId = new Map<string, ComposerFilePart>()
    const originalFileParts = nextEditingMessage.parts.filter(
      (part): part is ComposerFilePart => part.type === 'file' && !!part.url
    )
    originalFileParts.forEach((part, index) => {
      const file = editableDraft.files[index]
      if (file) originalFilePartsByTokenId.set(chatComposerTokenId.file(file), part)
    })
    editingOriginalFilePartsByTokenIdRef.current = originalFilePartsByTokenId
    actionsRef.current.replaceDraft({ text: editableDraft.text, tokens: editableDraft.draftTokens })
    setText(editableDraft.text)
    setDraftTokens(editableDraft.draftTokens)
    setFiles(editableDraft.files)
    const editableKnowledgeBases = getEditableKnowledgeBases(editableDraft.draftTokens, selectableKnowledgeBases)
    resetKnowledgeBaseDraftScope(editableKnowledgeBases.map((base) => base.id))
    setSelectedKnowledgeBases(editableKnowledgeBases)
  })

  useLayoutEffect(() => {
    if (!topicId) {
      if (staleEditingMessage) syncTopic(undefined)
      return
    }
    if (editingMessage?.message.topicId === topicId) return
    if (staleEditingMessage || messageEditingSessionService.getSession(topicId)) {
      syncTopic(topicId)
    }
  }, [editingMessage?.message.topicId, staleEditingMessage, syncTopic, topicId])

  useLayoutEffect(() => {
    if (!editingMessageForCurrentTopic) {
      if (restoredEditingSessionIdRef.current !== null && savedDraftBeforeEditingRef.current) {
        restoreSavedDraft()
      }
      activeEditingSessionRef.current = null
      restoredEditingSessionIdRef.current = null
      editingOriginalFilePartsByTokenIdRef.current = new Map()
      return
    }
    if (restoredEditingSessionIdRef.current === editingMessageForCurrentTopic.editingSessionId) return
    restoredEditingSessionIdRef.current = editingMessageForCurrentTopic.editingSessionId
    activeEditingSessionRef.current = {
      topicId: editingMessageForCurrentTopic.message.topicId,
      editingSessionId: editingMessageForCurrentTopic.editingSessionId
    }

    const storedSession = topicId ? messageEditingSessionService.getSession<MessageListItem>(topicId) : undefined
    const storedDraft =
      storedSession?.snapshot.editingSessionId === editingMessageForCurrentTopic.editingSessionId
        ? storedSession.draft
        : undefined
    if (storedDraft) {
      savedDraftBeforeEditingRef.current = storedSession?.savedDraftBeforeEditing ?? null
      exitInputHistoryPreview()
      restoreStoredEditableMessageDraft(storedDraft, editingMessageForCurrentTopic.editingSessionId)
      return
    }

    if (savedDraftBeforeEditingRef.current?.text === undefined) {
      const historyPreview = exitInputHistoryPreview()
      const currentDraft = historyPreview.draft ?? actionsRef.current.getDraft()
      const currentTools = historyPreview.tools
      savedDraftBeforeEditingRef.current = {
        text: currentDraft.text,
        draftTokens: currentDraft.tokens,
        files: currentTools?.files ?? filesRef.current,
        mentionedModels: currentTools?.mentionedModels ?? mentionedModelsRef.current,
        mentionedModelSelectorValue: mentionedModelSelectorValueRef.current,
        mentionedModelMultiSelectMode: mentionedModelMultiSelectModeRef.current,
        mentionedModelSelectionWasPending: runtimeModelPending && mentionedModelSelectorValueRef.current.length === 0,
        selectedKnowledgeBases: currentTools?.selectedKnowledgeBases ?? selectedKnowledgeBasesRef.current,
        knowledgeBaseIds: currentTools
          ? [...currentTools.knowledgeBaseIds]
          : isKnowledgeBaseDraftHydrated
            ? mergePersistedKnowledgeBaseIds(selectedKnowledgeBasesInScope.map((base) => base.id))
            : [...knowledgeBaseIdsRef.current]
      }
    } else {
      exitInputHistoryPreview()
    }

    restoreEditableMessageDraft(editingMessageForCurrentTopic)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `useEffectEvent` reads latest selectable knowledge bases; this effect is keyed by editingSessionId.
  }, [
    actionsRef,
    editingMessageForCurrentTopic,
    exitInputHistoryPreview,
    filesRef,
    knowledgeBaseIdsRef,
    mentionedModelsRef,
    restoreSavedDraft,
    selectedKnowledgeBasesRef,
    topicId
  ])

  const placeholderText = t('chat.input.placeholder')

  const tokens = useMemo(
    () => [
      ...files.map(fileToComposerToken),
      ...selectedKnowledgeBasesInScope.map((base) => knowledgeBaseToComposerToken(base, knowledgeBaseRetrievalLabel))
    ],
    [files, knowledgeBaseRetrievalLabel, selectedKnowledgeBasesInScope]
  )

  // Editor→state reconciliation owned by the tools: attachmentTool prunes+dedupes files,
  // knowledgeBaseTool prunes+re-adds knowledge bases (against the injected selectableKnowledgeBases).
  const reconcileTokens = useComposerTokenReconcile({ scope, assistant: displayAssistant, model: runtimeModel })
  const handleTokensChange = useCallback(
    (nextDraftTokens: readonly ComposerSerializedToken[]) => {
      reconcileTokens(nextDraftTokens)
      setDraftTokenRevision((revision) => revision + 1)
    },
    [reconcileTokens]
  )

  const { getItems: getNoteReferenceItems, onExit: closeNoteReferences } = useNoteReferenceMentionItems({
    files,
    setFiles
  })
  const additionalReferenceItems = useMemo(
    () => ({
      getItems: getNoteReferenceItems,
      onExit: closeNoteReferences,
      title: t('chat.input.note_reference.title')
    }),
    [closeNoteReferences, getNoteReferenceItems, t]
  )
  const { sources: entityReferenceSources, hasPendingReference } = useEntityReferenceMentionSource({
    entityType: 'topic',
    excludeId: topicId,
    additionalItems: additionalReferenceItems
  })

  const onPause = useCallback(() => {
    chatWrite?.pause()
  }, [chatWrite])

  const handleAssistantChange = useCallback(
    async (nextId: string | null) => {
      if (!nextId || nextId === selectedAssistantId) return
      if (onDraftAssistantChange) {
        await onDraftAssistantChange(nextId)
        return
      }
      if (topicId) {
        await updateTopic(topicId, { assistantId: nextId })
      }
    },
    [onDraftAssistantChange, selectedAssistantId, topicId, updateTopic]
  )

  const createEmptyTopic = useCallback(
    (payload?: AddNewTopicPayload) => {
      if (isAssistantLoading || hasMissingPersistedAssistant) return
      void onCreateEmptyTopic?.(payload ?? (selectedAssistantId ? { assistantId: selectedAssistantId } : undefined))
    },
    [hasMissingPersistedAssistant, isAssistantLoading, onCreateEmptyTopic, selectedAssistantId]
  )

  const addNewTopic = useCallback(
    (payload?: AddNewTopicPayload) => {
      if (onCreateEmptyTopic) {
        createEmptyTopic(payload)
        return
      }
      void onNewTopic?.(payload)
    },
    [createEmptyTopic, onCreateEmptyTopic, onNewTopic]
  )

  const handleNewTopicShortcut = useCallback(() => {
    addNewTopic()
  }, [addNewTopic])
  const hasNewTopicAction = Boolean(onCreateEmptyTopic || onNewTopic)
  const newTopicDisabled = Boolean(onCreateEmptyTopic) && (isAssistantLoading || hasMissingPersistedAssistant)
  const handleStartNewContext = useCallback(async () => {
    if (!chatWrite || clearContextDisabled) return

    const targetScopeKey = draftCacheScopeKey
    setStartingNewContextScopeKeys((prev) => (prev.includes(targetScopeKey) ? prev : [...prev, targetScopeKey]))
    try {
      await chatWrite.startNewContext()
      if (activeDraftScopeKeyRef.current === targetScopeKey) {
        actionsRef.current.focus('end')
      }
    } catch (error) {
      logger.warn('Failed to update context boundary', { error })
      toast.error(t('message.error.operation_unavailable'))
    } finally {
      setStartingNewContextScopeKeys((prev) => prev.filter((key) => key !== targetScopeKey))
    }
  }, [actionsRef, chatWrite, clearContextDisabled, draftCacheScopeKey, t])

  const rootPanelLeadingItems = useMemo<QuickPanelListItem[]>(() => {
    const items: QuickPanelListItem[] = []
    if (screenshotEnabled) {
      const label = t('settings.shortcuts.screenshot_capture')
      items.push({
        id: 'composer:screenshot',
        label,
        icon: <ScanLine size={16} />,
        filterText: label,
        searchAliases: getQuickPanelSearchAliases(t, 'settings.shortcuts.screenshot_capture', [
          'screenshot',
          'capture'
        ]),
        action: startScreenshot
      })
    }

    if (hasNewTopicAction) {
      const label = t('chat.conversation.new')
      items.push({
        id: CHAT_NEW_CONVERSATION_TOOL_ID,
        label,
        icon: <NewConversationIcon size={16} />,
        disabled: newTopicDisabled,
        filterText: label,
        searchAliases: getQuickPanelSearchAliases(t, 'chat.conversation.new', ['new chat']),
        action: () => {
          addNewTopic()
        }
      })
    }

    return items
  }, [addNewTopic, hasNewTopicAction, newTopicDisabled, screenshotEnabled, startScreenshot, t])
  const mcpToolbarActive = isMcpToolbarActive({ scope: TopicType.Chat, assistant })
  const toolbarCustomTools = useMemo<ComposerToolbarCustomTool[]>(
    () => [
      ...(screenshotEnabled
        ? [
            {
              id: 'composer:screenshot',
              label: t('settings.shortcuts.screenshot_capture'),
              icon: <ScanLine size={18} />,
              requiresPanel: false,
              availableWithoutModel: true,
              onSelect: startScreenshot
            }
          ]
        : []),
      ...(hasNewTopicAction
        ? [
            {
              id: CHAT_NEW_CONVERSATION_TOOL_ID,
              label: t('chat.conversation.new'),
              icon: <NewConversationIcon size={18} aria-hidden />,
              disabled: newTopicDisabled,
              customizePlacement: 'leading' as const,
              requiresPanel: false,
              onSelect: () => addNewTopic()
            }
          ]
        : []),
      ...(chatWrite
        ? [
            {
              id: CHAT_CLEAR_CONTEXT_TOOL_ID,
              label: t('chat.input.new.context'),
              icon: <Eraser size={18} aria-hidden />,
              disabled: clearContextDisabled,
              customizePlacement: 'leading' as const,
              requiresPanel: false,
              availableWithoutModel: true,
              onSelect: () => void handleStartNewContext()
            }
          ]
        : []),
      {
        id: ComposerPanelSymbol.McpStatus,
        label: 'MCP',
        icon: <McpLogo width={18} height={18} aria-hidden />,
        active: mcpToolbarActive,
        onSelect: openChatMcpStatusPanel
      }
    ],
    [
      addNewTopic,
      chatWrite,
      clearContextDisabled,
      handleStartNewContext,
      hasNewTopicAction,
      mcpToolbarActive,
      newTopicDisabled,
      screenshotEnabled,
      startScreenshot,
      t
    ]
  )

  const rootPanelAdditionalItems = useMemo<QuickPanelListItem[]>(() => {
    const items: QuickPanelListItem[] = []
    if (!chatWrite || pinnedToolIds.includes(CHAT_CLEAR_CONTEXT_TOOL_ID)) return items

    const label = t('chat.input.new.context')
    items.push({
      id: CHAT_CLEAR_CONTEXT_TOOL_ID,
      label,
      icon: <Eraser size={16} />,
      disabled: clearContextDisabled,
      filterText: label,
      searchAliases: getQuickPanelSearchAliases(t, 'chat.input.new.context', ['clear context']),
      action: () => void handleStartNewContext()
    })
    return items
  }, [chatWrite, clearContextDisabled, handleStartNewContext, pinnedToolIds, t])
  useEffect(
    () => toolsRegistry.registerLaunchers('composer-toolbar-settings', [], [customizeFooterAction]),
    [customizeFooterAction, toolsRegistry]
  )

  const handleSurfaceActionsChange = useCallback(
    (actions: ComposerSurfaceActions) => {
      surfaceGetDraftRef.current = actions.getDraft
      Object.assign(actionsRef.current, actions)
    },
    [actionsRef]
  )

  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.FOCUS_CHAT_COMPOSER, (payload) => {
      const topicId = typeof payload === 'object' && payload ? (payload as { topicId?: string }).topicId : undefined
      if (topicId !== streamScopeKey) return
      actionsRef.current.focus('end')
    })
  }, [actionsRef, layerActive, streamScopeKey])

  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.ADD_CHAT_COMPOSER_IMAGE_REFERENCE, async (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return
      const reference = payload as { topicId?: unknown; url?: unknown; name?: unknown }
      if (
        reference.topicId !== streamScopeKey ||
        typeof reference.url !== 'string' ||
        !supportsImageInputRef.current ||
        (!reference.url.startsWith('file://') && !reference.url.startsWith('data:image/'))
      ) {
        return
      }
      const targetDraftScopeKey = draftCacheScopeKey

      try {
        const blob = await getImageBlobFromSource(reference.url)
        const extension = mime.getExtension(blob.type)
        if (!extension || !imageExts.includes(`.${extension}`)) {
          throw new Error(`Unsupported image type: ${blob.type}`)
        }
        const baseName =
          typeof reference.name === 'string'
            ? removeSpecialCharactersForFileName(removeFileExtension(reference.name))
            : ''
        const name = baseName || 'image'
        const origin_name = `${name}.${extension}`
        const attachment: ComposerAttachment = {
          fileTokenSourceId: createComposerFileTokenSourceId(),
          blob,
          name,
          origin_name,
          size: blob.size,
          ext: `.${extension}`,
          type: 'image'
        }
        if (activeDraftScopeKeyRef.current === targetDraftScopeKey) {
          setFiles((files) => [...files, attachment])
        } else {
          const cachedDraft = readChatDraftCache(targetDraftScopeKey)
          const fileToken = fileToComposerToken(attachment)
          const serializedFileToken: ComposerSerializedToken = {
            ...fileToken,
            index: cachedDraft.tokens.length,
            textOffset: cachedDraft.text.length
          }
          writeChatDraftCache(targetDraftScopeKey, {
            ...cachedDraft,
            files: [...cachedDraft.files, attachment],
            tokens: [...cachedDraft.tokens, serializedFileToken]
          })
        }
      } catch (error) {
        logger.error('Failed to add generated image as a composer reference', error as Error)
        toast.error(t('common.error'))
      }
    })
  }, [draftCacheScopeKey, layerActive, setFiles, streamScopeKey, supportsImageInputRef, t])

  useEffect(() => {
    Object.assign(actionsRef.current, { addNewTopic })
  }, [actionsRef, addNewTopic])

  useComposerQuoteInsertion(actionsRef, topicId, !editingMessageForCurrentTopic)
  useComposerPrefill(actionsRef, {
    topicId: streamScopeKey,
    enabled: !editingMessageForCurrentTopic,
    replaceDraft: (nextText) => {
      releaseFollowupEditRef.current()
      actionsRef.current.replaceDraft({ text: nextText, tokens: [] })
      handleTextChange(nextText)
      setFiles([])
      setDraftTokens(undefined)
    }
  })

  const isActiveTab = useIsActiveTab()
  useCommandHandler('topic.create', handleNewTopicShortcut, { enabled: isActiveTab })
  useCommandHandler('chat.context.toggle_new', () => void handleStartNewContext(), {
    enabled: isActiveTab && Boolean(chatWrite) && !clearContextDisabled
  })

  const validateAttachments = useCallback(
    (attachments?: readonly { ext: string; size: number }[]) => {
      const rejected = attachments?.find((file) => !acceptsFile(file))
      if (!rejected) return true
      const video = videoExts.includes(rejected.ext.toLowerCase())
      toast.error(t(video ? 'chat.input.file_not_supported' : 'chat.input.unsupported_audio_file'))
      return false
    },
    [acceptsFile, t]
  )

  const buildQueuedPayload = useCallback(
    (draft: ComposerSerializedDraft): ComposerQueuedMessagePayload | null => {
      const payload = buildComposerQueuedPayload(draft, {
        files,
        fileTokenId: chatComposerTokenId.file,
        // Allow attachment-only sends (matches v1 Inputbar + the send-enabled condition above).
        requireText: false,
        extra: () => ({
          mentionedModels: submittedMentionedModels.length
            ? submittedMentionedModels.map((currentModel) => currentModel.id)
            : undefined,
          reasoningEffortSelection: assistantId ? reasoningEffort : 'default',
          reasoningEffort:
            assistantId && speedControlModel
              ? resolveSupportedReasoningEffort(speedControlModel, reasoningEffort, unavailableReasoningEfforts)
              : assistantId
                ? reasoningEffort
                : 'default',
          serviceTier:
            assistantId && speedControlModel
              ? resolveSupportedServiceTier(speedControlModel, serviceTier)
              : assistantId
                ? serviceTier
                : 'standard',
          ...(fastMode && speedControlModel?.supportsFastMode === true ? { fastMode: true } : {}),
          chatTarget: chatTargetProp ?? composerStateStore?.getSnapshot().chatTarget
        })
      })
      if (!payload) return null
      if (!validateAttachments(payload.attachments)) return null

      const tokenIds = getComposerTokenIds(draft.tokens)
      const knowledgeBaseIds = selectedKnowledgeBasesInScope
        .filter((base) => tokenIds.has(chatComposerTokenId.knowledge(base)))
        .map((base) => base.id)
      return {
        ...payload,
        userMessageParts: withKnowledgeScopePart(payload.userMessageParts, knowledgeBaseIds)
      }
    },
    [
      validateAttachments,
      assistantId,
      chatTargetProp,
      composerStateStore,
      fastMode,
      files,
      reasoningEffort,
      serviceTier,
      selectedKnowledgeBasesInScope,
      speedControlModel,
      unavailableReasoningEfforts,
      submittedMentionedModels
    ]
  )

  const canSubmitPayload = useCallback(
    (payload: ComposerQueuedMessagePayload) => {
      if (payload.mentionedModels?.length && areModelsLoading) return false
      const payloadModels = payload.mentionedModels?.length
        ? queueModels.filter((model) => payload.mentionedModels?.includes(model.id))
        : runtimeModel
          ? [resolveCurrentModelRecord(runtimeModel, queueModels)]
          : EMPTY_MODELS
      return !payloadModels.some(isNonChatModel)
    },
    [areModelsLoading, queueModels, runtimeModel]
  )

  const sendQueuedPayload = useCallback(
    async (payload: ComposerQueuedMessagePayload, scopeKeyOverride?: string) => {
      if (!canSubmitPayload(payload)) return false

      const targetScopeKey = scopeKeyOverride ?? draftCacheScopeKeyRef.current
      setSendingScopeKeys((prev) => (prev.includes(targetScopeKey) ? prev : [...prev, targetScopeKey]))

      try {
        const attachments = payload.attachments ?? []
        const fileParts = await buildFilePartsForAttachments(attachments)
        const sent = await onSend(payload.text, {
          mentionedModels: payload.mentionedModels,
          userMessageParts: [...payload.userMessageParts, ...fileParts],
          reasoningEffort: payload.reasoningEffort,
          serviceTier: payload.serviceTier,
          ...(payload.fastMode ? { fastMode: true } : {}),
          chatTarget: payload.chatTarget
        })
        if (sent === false) return false
        saveHistory(getComposerHistoryText(payload.userMessageParts))
        return true
      } catch (error) {
        logger.warn('send failed', { error })
        toast.errorFromException(error ?? new Error(t('chat.input.send_failed')))
        return false
      } finally {
        setSendingScopeKeys((prev) => prev.filter((key) => key !== targetScopeKey))
      }
    },
    [canSubmitPayload, draftCacheScopeKeyRef, onSend, saveHistory, t]
  )

  const clearPersistedDraftRevision = useCallback((targetScopeKey: string, submittedDraft: ComposerSerializedDraft) => {
    const cachedDraft = readChatDraftCache(targetScopeKey)
    let submittedTokenCursor = 0
    for (const token of cachedDraft.tokens) {
      if (submittedDraft.tokens[submittedTokenCursor]?.id === token.id) submittedTokenCursor += 1
    }
    // A diverged cache belongs to a newer draft revision, so the accepted send must leave it intact.
    if (cachedDraft.text !== submittedDraft.text || submittedTokenCursor !== submittedDraft.tokens.length) return

    const submittedTokenCounts = new Map<string, number>()
    for (const token of submittedDraft.tokens) {
      submittedTokenCounts.set(token.id, (submittedTokenCounts.get(token.id) ?? 0) + 1)
    }
    const tokens = cachedDraft.tokens.filter((token) => {
      const remaining = submittedTokenCounts.get(token.id) ?? 0
      if (remaining === 0) return true
      submittedTokenCounts.set(token.id, remaining - 1)
      return false
    })
    const submittedFileTokenIds = new Set(
      submittedDraft.tokens.filter((token) => token.kind === 'file').map((token) => token.id)
    )
    writeChatDraftCache(targetScopeKey, {
      ...cachedDraft,
      text: '',
      tokens,
      files: cachedDraft.files.filter((file) => !submittedFileTokenIds.has(chatComposerTokenId.file(file)))
    })
  }, [])

  const clearCurrentDraft = useCallback(() => {
    consumeFollowupEditRef.current()
    actionsRef.current.replaceDraft({ text: '', tokens: [] }, { emitUpdate: false })
    setText('')
    setDraftTokens(undefined)
    setFiles([])
    // Knowledge base selection belongs to the conversation scope, not the individual draft.
    // Clearing the composer must also drop the input-history nav state: a
    // recalled draft that gets sent/queued without further edits would otherwise
    // leave useInputHistory pointing at that history entry, so the next
    // ArrowDown would restore the already-sent draft and ArrowUp would resume
    // from a stale index.
    resetHistoryIndex()
    inputHistoryToolsRef.current = null
  }, [actionsRef, resetHistoryIndex, setFiles, setText])

  const isActiveQueueScope = useCallback(
    (targetScopeKey: string) => composerMountedRef.current && activeDraftScopeKeyRef.current === targetScopeKey,
    []
  )

  // Queue mode: while a turn streams, follow-ups go here instead of sending; the head auto-drains
  // (normal send) when the topic goes idle, and the dock steers/edits/removes individual items.
  const {
    items: queuedFollowups,
    enqueue: enqueueFollowup,
    sendId: sendFollowup,
    removeId: removeFollowup,
    reorder: reorderFollowups,
    editItem: editFollowup,
    releaseEdit,
    consumeEdit,
    retainEdit: retainFollowupEdit,
    getActiveEditLease: getActiveFollowupEditLease,
    settleRetainedEdit: settleRetainedFollowupEdit,
    paused: followupPaused,
    setPaused: setFollowupPaused
  } = useFollowupQueue({ scopeKey: streamScopeKey, isScopeActive: isActiveQueueScope })
  releaseFollowupEditRef.current = releaseEdit
  consumeFollowupEditRef.current = consumeEdit

  const settleFailedRetainedEdit = useCallback(
    (lease: FollowupEditLease | null) => {
      if (!lease) return
      settleRetainedFollowupEdit(lease, isActiveQueueScope(lease.scopeKey) ? 'restore' : 'release')
    },
    [isActiveQueueScope, settleRetainedFollowupEdit]
  )

  const queuedFollowupModelsDataEnabled = queuedFollowups.some(
    (item) => (item.payload.mentionedModels?.length ?? 0) > 0
  )
  const isQueuedFollowupSteerDisabled = useCallback(
    (item: FollowupQueueItem) => (isPending || awaitingApproval) && item.payload.chatTarget?.mode === 'reserved-branch',
    [awaitingApproval, isPending]
  )
  const { models: allModels } = useModels({ enabled: true }, { fetchEnabled: queuedFollowupModelsDataEnabled })

  // After editItem hands over the queued item, atomic replacement preserves unmanaged tokens
  // even when the restored text is unchanged.
  const restoreFollowupDraft = useCallback(
    (item: FollowupQueueItem) => {
      resetHistoryIndex()
      inputHistoryToolsRef.current = null
      skipDraftCacheWriteForHistoryPreviewRef.current = false
      actionsRef.current.replaceDraft(item.draft)
      setText(item.draft.text)
      setDraftTokens(item.draft.tokens.length ? [...item.draft.tokens] : undefined)
      setFiles(item.payload.attachments ?? [])
      restoreKnowledgeBaseSelection(getKnowledgeBaseIdsFromParts(item.payload.userMessageParts) ?? [])
      const queuedModels = (item.payload.mentionedModels ?? [])
        .map((modelId) => allModels.find((candidate) => candidate.id === modelId))
        .filter((candidate): candidate is Model => candidate !== undefined)
      if (queuedModels.length > 0) {
        changeMentionedModelMultiSelectMode(queuedModels.length > 1)
        selectMentionedModels(queuedModels)
      } else {
        restoreMentionedModelSelector()
      }
      const queuedReasoningSelection =
        item.payload.reasoningEffortSelection ?? item.payload.reasoningEffort ?? 'default'
      if (queuedReasoningSelection !== reasoningEffort) handleReasoningEffortChange(queuedReasoningSelection)
      handleServiceTierChange(item.payload.serviceTier ?? 'standard')
      setFastMode(item.payload.fastMode === true)
    },
    [
      actionsRef,
      allModels,
      changeMentionedModelMultiSelectMode,
      handleReasoningEffortChange,
      handleServiceTierChange,
      reasoningEffort,
      resetHistoryIndex,
      restoreKnowledgeBaseSelection,
      restoreMentionedModelSelector,
      selectMentionedModels,
      setFiles,
      setText
    ]
  )

  const buildEditedMessageParts = useCallback(
    async (draft: ComposerSerializedDraft, validateRetained: boolean) => {
      const normalizedDraft = trimComposerDraftBoundaryBlankLines(draft)
      const tokenIds = getComposerTokenIds(normalizedDraft.tokens)
      const payloadFiles = files.filter((file) => tokenIds.has(chatComposerTokenId.file(file)))
      if (hasUnsyncedComposerAttachments(files, payloadFiles)) return null

      const originalFilePartsByTokenId = editingOriginalFilePartsByTokenIdRef.current

      const newFiles = payloadFiles.filter((file) => !originalFilePartsByTokenId.has(chatComposerTokenId.file(file)))
      if (!validateAttachments(validateRetained ? payloadFiles : newFiles)) return null
      const [textPart] = createComposerUserMessageParts(normalizedDraft)
      const newFileParts = await buildFilePartsForAttachments(newFiles)
      const rebuiltFileParts = new Map<string, CherryMessagePart>()

      newFileParts.forEach((part, index) => {
        const file = newFiles[index]
        if (file) rebuiltFileParts.set(chatComposerTokenId.file(file), part)
      })

      const messageParts = [
        textPart,
        ...payloadFiles.flatMap((file) => {
          const tokenId = chatComposerTokenId.file(file)
          const originalFilePart = originalFilePartsByTokenId.get(tokenId)
          const filePart = originalFilePart
            ? withComposerFilePartMeta(originalFilePart, file)
            : rebuiltFileParts.get(tokenId)
          return filePart ? [filePart] : []
        })
      ]
      const knowledgeBaseIds = selectedKnowledgeBasesInScope
        .filter((base) => tokenIds.has(chatComposerTokenId.knowledge(base)))
        .map((base) => base.id)
      return { draft: normalizedDraft, parts: withKnowledgeScopePart(messageParts, knowledgeBaseIds) }
    },
    [files, selectedKnowledgeBasesInScope, validateAttachments]
  )

  /** `resend` = fork the user message and regenerate; otherwise save the edit in place. */
  const commitEditedMessage = useCallback(
    async (draft: ComposerSerializedDraft, resend: boolean) => {
      if (!editingMessageForCurrentTopic) return
      const editingSessionId = editingMessageForCurrentTopic.editingSessionId
      const editTopicId = editingMessageForCurrentTopic.message.topicId
      if (editSaveInFlightSessionIdRef.current === editingSessionId) return

      const isAssistantReply = editingMessageForCurrentTopic.message.role === 'assistant'
      if (resend && !isAssistantReply && hasNonChatModel) return
      if (!chatWrite) {
        toast.error(t('message.error.operation_unavailable'))
        return
      }

      if (isAssistantReply && !canEditAssistantMessageParts(editingMessageForCurrentTopic.parts)) {
        toast.error(t('message.error.operation_unavailable'))
        return
      }

      if (editTopicId && !messageEditingSessionService.beginSave(editTopicId, editingSessionId)) return
      editSaveInFlightSessionIdRef.current = editingSessionId
      setSavingEditingSessionId(editingSessionId)
      try {
        const edited = await buildEditedMessageParts(draft, resend && !isAssistantReply)
        if (!edited) return

        // Compare and persist the raw text: trimming would rewrite Markdown
        // indentation (code blocks, lists). Trimming only guards emptiness.
        const reasoningValue = reasoningDraft
        const reasoningChanged = !!editingReasoning && reasoningValue !== editingReasoning.text
        if (isAssistantReply && reasoningChanged && !reasoningValue.trim()) {
          toast.error(t('message.reasoning.empty'))
          return
        }
        const baseParts =
          reasoningChanged && editingReasoning
            ? replaceReasoningPartText(editingMessageForCurrentTopic.parts, editingReasoning.index, reasoningValue)
            : editingMessageForCurrentTopic.parts
        const savedParts = isAssistantReply
          ? replaceEditedMessageParts(baseParts, editingMessageForCurrentTopic.message.id, edited.draft, edited.parts)
          : edited.parts
        if (isAssistantReply || !resend) {
          await chatWrite.editMessage(editingMessageForCurrentTopic.message.id, savedParts)
        } else {
          const editedTurnOptions = isMentionedModelSelectorLocked
            ? undefined
            : {
                reasoningEffort:
                  assistantId && speedControlModel
                    ? resolveSupportedReasoningEffort(speedControlModel, reasoningEffort, unavailableReasoningEfforts)
                    : assistantId
                      ? reasoningEffort
                      : 'default',
                serviceTier:
                  assistantId && speedControlModel
                    ? resolveSupportedServiceTier(speedControlModel, serviceTier)
                    : assistantId
                      ? serviceTier
                      : 'standard',
                fastMode: fastMode && speedControlModel?.supportsFastMode === true
              }
          await chatWrite.forkAndResend(editingMessageForCurrentTopic.message.id, savedParts, editedTurnOptions)
        }
        if (reasoningChanged) toast.success(t('message.reasoning.saved'))
        if (editingMessageForCurrentTopicRef.current?.editingSessionId === editingSessionId) {
          restoreSavedDraft()
          stopEditing()
        } else if (editTopicId) {
          messageEditingSessionService.clearSession(editTopicId, editingSessionId)
        }
      } catch (error) {
        logger.warn('edited message save failed', { error, role: editingMessageForCurrentTopic.message.role })
        toast.error(t('message.error.operation_unavailable'))
      } finally {
        if (editTopicId) {
          messageEditingSessionService.finishSave(editTopicId, editingSessionId)
        }
        if (editSaveInFlightSessionIdRef.current === editingSessionId) {
          editSaveInFlightSessionIdRef.current = null
          setSavingEditingSessionId((currentSessionId) =>
            currentSessionId === editingSessionId ? null : currentSessionId
          )
        }
      }
    },
    [
      assistantId,
      buildEditedMessageParts,
      chatWrite,
      editingMessageForCurrentTopic,
      editingMessageForCurrentTopicRef,
      editingReasoning,
      fastMode,
      hasNonChatModel,
      isMentionedModelSelectorLocked,
      reasoningDraft,
      reasoningEffort,
      serviceTier,
      restoreSavedDraft,
      speedControlModel,
      unavailableReasoningEfforts,
      stopEditing,
      t
    ]
  )

  const handleSaveEditedMessage = useCallback(
    (draft: ComposerSerializedDraft) => commitEditedMessage(draft, false),
    [commitEditedMessage]
  )

  const handleSendDraft = useCallback(
    async (draft: ComposerSerializedDraft) => {
      const sendScopeKey = draftCacheScopeKey
      if (inFlightDirectSendScopeKeysRef.current.has(sendScopeKey)) return

      if (staleEditingMessage) {
        restoreSavedDraft()
        syncTopic(topicId)
        return
      }

      if (isValidationBlockingSend) return
      if (hasNonChatModel && editingMessageForCurrentTopic?.message.role !== 'assistant') return

      if (editingMessageForCurrentTopic) {
        if (quotaBlocksSend && editingMessageForCurrentTopic.message.role !== 'assistant') return
        await commitEditedMessage(draft, true)
        return
      }

      if (missingAssistantMessage) {
        toast.error(selectAssistantMessage)
        return
      }

      if (!hasEffectiveSubmittedModels) {
        toast.error(t('code.model_required'))
        return
      }

      if (missingSelectedModelMessage) {
        toast.error(missingSelectedModelMessage)
        return
      }

      if (sendDisabled) return
      if (runtimeModelPending) return
      // While streaming, only block if we can't steer (e.g. paused for tool approval).
      if (loading && !canSteer) return

      const payload = buildQueuedPayload(draft)
      if (!payload) return

      // Busy (streaming, not awaiting approval) → queue the follow-up instead of sending now. The
      // dock lets the user steer/edit/remove it; the head auto-drains when the turn goes idle.
      if (canSteer) {
        const retainedEdit = retainFollowupEdit()
        const queued = await enqueueFollowup(draft, payload, { retainedEdit })
        if (queued) {
          const ownsSubmittedDraft =
            isActiveQueueScope(sendScopeKey) &&
            !getActiveFollowupEditLease() &&
            isSameComposerSerializedDraft(actionsRef.current.getDraft(), draft)
          if (ownsSubmittedDraft) {
            clearCurrentDraft()
          }
          if (ownsSubmittedDraft || !isActiveQueueScope(sendScopeKey)) {
            clearPersistedDraftRevision(sendScopeKey, draft)
          }
        } else {
          settleFailedRetainedEdit(retainedEdit)
        }
        return
      }

      const retainedEdit = retainFollowupEdit()
      let sent = false
      inFlightDirectSendScopeKeysRef.current.add(sendScopeKey)
      setDirectSendingScopeKeys((prev) => (prev.includes(sendScopeKey) ? prev : [...prev, sendScopeKey]))
      try {
        if (selectedModelForMissingAssistantDefault) {
          await handleModelSelect(selectedModelForMissingAssistantDefault)
        }

        sent = await sendQueuedPayload(payload, sendScopeKey)
        if (sent) {
          if (retainedEdit) settleRetainedFollowupEdit(retainedEdit, 'consume')
          const ownsSubmittedDraft =
            isActiveQueueScope(sendScopeKey) &&
            !getActiveFollowupEditLease() &&
            isSameComposerSerializedDraft(actionsRef.current.getDraft(), draft)
          if (ownsSubmittedDraft) {
            clearCurrentDraft()
          }
          if (ownsSubmittedDraft || !isActiveQueueScope(sendScopeKey)) {
            clearPersistedDraftRevision(sendScopeKey, draft)
          }
        }
      } finally {
        if (!sent) settleFailedRetainedEdit(retainedEdit)
        inFlightDirectSendScopeKeysRef.current.delete(sendScopeKey)
        setDirectSendingScopeKeys((prev) => prev.filter((key) => key !== sendScopeKey))
      }
    },
    [
      actionsRef,
      buildQueuedPayload,
      canSteer,
      clearCurrentDraft,
      clearPersistedDraftRevision,
      commitEditedMessage,
      draftCacheScopeKey,
      editingMessageForCurrentTopic,
      enqueueFollowup,
      getActiveFollowupEditLease,
      handleModelSelect,
      hasNonChatModel,
      isActiveQueueScope,
      loading,
      missingAssistantMessage,
      missingSelectedModelMessage,
      hasEffectiveSubmittedModels,
      quotaBlocksSend,
      runtimeModelPending,
      selectedModelForMissingAssistantDefault,
      sendDisabled,
      selectAssistantMessage,
      sendQueuedPayload,
      settleFailedRetainedEdit,
      settleRetainedFollowupEdit,
      retainFollowupEdit,
      staleEditingMessage,
      syncTopic,
      restoreSavedDraft,
      t,
      isValidationBlockingSend,
      topicId
    ]
  )

  const renderPersistentToolShortcuts = useCallback(
    ({
      inputAdapter,
      unifiedPanelControl
    }: {
      inputAdapter?: ComposerInputAdapter
      unifiedPanelControl?: ComposerUnifiedPanelControl
    }) => (
      <ComposerToolbarShortcuts
        scope={TopicType.Chat}
        pinnedIds={pinnedToolIds}
        onPinnedIdsChange={setPinnedToolIds}
        onResetPinnedIds={resetPinnedToolIds}
        isDefault={pinnedToolsAtDefault}
        customTools={toolbarCustomTools}
        customizeOpen={customizeToolbarOpen}
        onCustomizeOpenChange={setCustomizeToolbarOpen}
        isModelUnavailable={isModelUnavailable}
        inputAdapter={inputAdapter}
        unifiedPanelControl={unifiedPanelControl}
      />
    ),
    [
      customizeToolbarOpen,
      isModelUnavailable,
      pinnedToolIds,
      pinnedToolsAtDefault,
      resetPinnedToolIds,
      setCustomizeToolbarOpen,
      setPinnedToolIds,
      toolbarCustomTools
    ]
  )

  const speedControlConfig = useMemo(
    () =>
      speedControlModel
        ? {
            model: speedControlModel,
            reasoningEffort,
            unavailableReasoningEfforts,
            reasoningSummary: assistant?.settings.reasoning_summary,
            serviceTier,
            fastMode,
            onReasoningEffortChange: handleReasoningEffortChange,
            onReasoningSummaryChange: handleReasoningSummaryChange,
            onServiceTierChange: handleServiceTierChange,
            onFastModeChange: setFastMode
          }
        : undefined,
    [
      assistant?.settings.reasoning_summary,
      fastMode,
      handleReasoningEffortChange,
      handleReasoningSummaryChange,
      handleServiceTierChange,
      reasoningEffort,
      serviceTier,
      speedControlModel,
      unavailableReasoningEfforts
    ]
  )

  const sendAccessory: ComposerSurfaceProps['sendAccessory'] = useCallback(
    (inputAdapter) => (
      <>
        <ChatModelControl
          model={runtimeModel}
          modelPending={runtimeModelPending}
          providers={providers}
          mentionedModels={mentionedModels}
          mentionedModelSelectorValue={mentionedModelSelectorValue}
          lockedMentionedModels={lockedMentionedModels}
          mentionedModelMultiSelectMode={mentionedModelMultiSelectMode}
          useMentionedModelSelector={useMentionedModelSelector}
          selectModelLabel={runtimeModelPending ? t('common.loading') : t('button.select_model')}
          side="top"
          align="end"
          compact
          speedControl={speedControlConfig}
          onModelSelect={handleModelSelect}
          onMentionedModelsSelect={handleMentionedModelsSelect}
          onMentionedModelMultiSelectModeChange={handleMentionedModelMultiSelectModeChange}
          onMentionedModelSelectorRestore={handleMentionedModelSelectorRestore}
        />
        <ChatComposerContextUsage usage={contextUsage} />
        <ComposerDictationButton inputAdapter={inputAdapter} />
      </>
    ),
    [
      contextUsage,
      handleMentionedModelMultiSelectModeChange,
      handleMentionedModelSelectorRestore,
      handleMentionedModelsSelect,
      handleModelSelect,
      lockedMentionedModels,
      mentionedModelMultiSelectMode,
      mentionedModelSelectorValue,
      mentionedModels,
      providers,
      runtimeModel,
      runtimeModelPending,
      speedControlConfig,
      t,
      useMentionedModelSelector
    ]
  )

  if (isMultiSelectMode) return null

  const controlSlots = renderControls({
    assistantId: selectedAssistantId,
    assistantName,
    assistantEmoji: displayAssistant?.emoji,
    assistantAvatarSrc: displayAssistant?.avatarSrc,
    model: runtimeModel,
    modelPending: runtimeModelPending,
    providers,
    mentionedModels,
    mentionedModelSelectorValue,
    lockedMentionedModels,
    mentionedModelMultiSelectMode,
    useMentionedModelSelector,
    shouldAutoSelectCreatedAssistant: Boolean(onDraftAssistantChange),
    selectModelLabel: runtimeModelPending ? t('common.loading') : t('button.select_model'),
    topBarPortalAvailable,
    topBarPortalIconOnly,
    renderPersistentToolShortcuts,
    onAssistantChange: handleAssistantChange,
    onModelSelect: handleModelSelect,
    onMentionedModelsSelect: handleMentionedModelsSelect,
    onMentionedModelMultiSelectModeChange: handleMentionedModelMultiSelectModeChange,
    onMentionedModelSelectorRestore: handleMentionedModelSelectorRestore
  })

  const followupsDock =
    queuedFollowups.length > 0 ? (
      <QueuedFollowupsDock
        items={queuedFollowups}
        paused={followupPaused}
        onTogglePause={() => setFollowupPaused(!followupPaused)}
        onSteer={(id) => {
          if (areModelsLoading) return
          const item = queuedFollowups.find((entry) => entry.id === id)
          if (item && !canSubmitPayload(item.payload)) {
            setFollowupPaused(true)
            return
          }
          return sendFollowup(id)
        }}
        onEdit={(id) => {
          if (inFlightDirectSendScopeKeysRef.current.has(draftCacheScopeKey)) return
          void editFollowup(id, {
            editingMessage: Boolean(editingMessageForCurrentTopic),
            getDraft: () => actionsRef.current.getDraft(),
            buildPayload: buildQueuedPayload,
            hasFiles: files.length > 0,
            restore: restoreFollowupDraft
          })
        }}
        onRemove={removeFollowup}
        onReorder={reorderFollowups}
        isSteerDisabled={isQueuedFollowupSteerDisabled}
      />
    ) : undefined

  const codexSignInNotice = codexSignInRequired ? (
    <div
      role="status"
      className="mx-2 mb-1.5 flex items-center gap-2 rounded-xl border border-border bg-background p-1.5 pl-3">
      <span className="flex-1 text-xs">
        {t('error.chat.provider_sign_in_required', { provider: codexProvider.name })}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => openSettingsTab(`/settings/provider?id=${OPENAI_CODEX_PROVIDER_ID}`)}>
        {t('code.open_provider_settings')}
      </Button>
    </div>
  ) : null

  const isSaveDisabled =
    (text.trim().length === 0 && files.length === 0) ||
    (loading && !canSteer) ||
    isSavingEdit ||
    isDirectSending ||
    sendDisabled ||
    searching ||
    runtimeModelPending ||
    hasPendingReference ||
    !!missingAssistantMessage ||
    !!missingModelMessage ||
    !!missingSelectedModelMessage

  return (
    <ComposerToolDerivedStateProvider
      couldAddImageFile={canAddImageFile}
      extensions={supportedExts}
      selectableKnowledgeBases={selectableKnowledgeBases}>
      <ComposerToolRuntimeHost
        scope={scope}
        assistant={displayAssistant}
        model={effectiveSubmittedModel ?? runtimeModel}
      />
      <ComposerPinnedToolsProvider value={pinnedToolIds}>
        <ComposerSurface
          focusOnTabActivation
          markdownLivePreview={renderInputMessageAsMarkdown}
          topContent={
            validationPending ? (
              <Alert type="info" showIcon message={t('common.loading')} />
            ) : nonChatReason ? (
              <Alert type="warning" showIcon message={nonChatReason} />
            ) : undefined
          }
          voiceTarget={{ targetId: `composer:chat:${streamScopeKey}`, sourceEntityId: streamScopeKey }}
          text={text}
          onTextChange={handleTextChange}
          tokens={tokens}
          draftTokens={draftTokens}
          managedTokenKinds={
            isKnowledgeBaseDraftHydrated ? CHAT_MANAGED_TOKEN_KINDS : CHAT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE
          }
          onTokensChange={handleTokensChange}
          suggestionSources={entityReferenceSources}
          resolveKnowledgeBaseMarker={resolveKnowledgeBaseMarker}
          placeholder={searching ? t('chat.input.translating') : placeholderText}
          sendMessageShortcut={sendMessageShortcut}
          sendDisabled={
            isSaveDisabled ||
            (quotaBlocksSend && !editingMessageForCurrentTopic) ||
            isValidationBlockingSend ||
            (hasNonChatModel && editingMessageForCurrentTopic?.message.role !== 'assistant')
          }
          sendBlockedReason={
            (editingMessageForCurrentTopic?.message.role !== 'assistant' ? nonChatReason : undefined) ??
            (isValidationBlockingSend || isSavingEdit || isDirectSending || sendDisabled || hasPendingReference
              ? t('common.loading')
              : (missingAssistantMessage ?? missingModelMessage ?? missingSelectedModelMessage))
          }
          isLoading={loading}
          onSendDraft={handleSendDraft}
          editingState={
            editingMessageForCurrentTopic
              ? {
                  saveDisabled: isSaveDisabled,
                  messageId: editingMessageForCurrentTopic.message.id,
                  highlightKey: editingMessageForCurrentTopic.editingSessionId,
                  onLocate: handleLocateEditingMessage,
                  onCancel: handleCancelEditing,
                  reasoning: editingReasoning
                    ? {
                        value: reasoningDraft,
                        onChange: setReasoningDraft,
                        disabled: isSavingEdit,
                        label: t('chat.input.editing_part.reasoning'),
                        actionLabel: t('message.reasoning.edit'),
                        title: t('message.reasoning.edit_title'),
                        placeholder: t('message.reasoning.edit_placeholder'),
                        hint: t('message.reasoning.edit_hint')
                      }
                    : undefined,
                  // Assistant edits already save in place on send; only user edits need a save-only path.
                  onSave:
                    editingMessageForCurrentTopic.message.role === 'assistant' ? undefined : handleSaveEditedMessage
                }
              : undefined
          }
          onPause={onPause}
          queueContent={
            <>
              <ChatComposerNotices
                quotaExhaustion={quotaExhaustion}
                providerQuotaExhaustedProp={providerQuotaExhaustedProp}
                suggestSubscriptionModelProp={suggestSubscriptionModelProp}
                loading={loading}
                effectiveSubmittedModels={effectiveSubmittedModels}
                effectiveSubmittedModel={effectiveSubmittedModel}
                isMentionedModelSelectorLocked={isMentionedModelSelectorLocked}
                onSelectSubscriptionModel={selectSubscriptionModel}
              />
              {followupsDock}
              {codexSignInNotice}
            </>
          }
          supportedExts={supportedExts}
          setFiles={setFiles}
          previewInputFile={previewInputFile}
          filesCount={files.length}
          isExpanded={isExpanded}
          onExpandedChange={setIsExpanded}
          quickPanelEnabled={config.enableQuickPanel ?? true}
          enableDragDrop={config.enableDragDrop ?? true}
          enableSpellCheck={enableSpellCheck}
          editable={!searching && !isDirectSending && !isSavingEdit}
          fontSize={fontSize}
          narrowMode={forceNarrowLayout || narrowMode}
          railGutterPx={railGutterPx}
          sidePaddingPx={sidePaddingPx}
          onFocus={() => setSearching(false)}
          onActionsChange={handleSurfaceActionsChange}
          isInputHistoryActive={isInputHistoryActive}
          onInputHistoryNavigate={handleInputHistoryNavigate}
          getToolLaunchers={() => getLaunchers()}
          toolLaunchersVersion={toolLaunchersVersion}
          rootPanelLeadingItems={rootPanelLeadingItems}
          rootPanelAdditionalItems={rootPanelAdditionalItems}
          onToolLauncherSelect={(launcher, options) => dispatchLauncher(launcher, options)}
          deferQuickPanel={deferQuickPanel}
          sendAccessory={sendAccessory}
          compactWhenSingleLine={compactWhenSingleLine}
          {...controlSlots}
        />
      </ComposerPinnedToolsProvider>
    </ComposerToolDerivedStateProvider>
  )
}

const ChatComposer = (props: ChatComposerProps) => {
  return (
    <ChatComposerRoot
      {...props}
      placement="docked"
      renderControls={props.externalContextControls ? renderChatInputControls : renderChatToolbarControls}
    />
  )
}

export const ChatHomeComposer = (props: ChatComposerProps) => {
  return (
    <ChatComposerRoot
      {...props}
      placement="home"
      useMentionedModelSelector
      forceNarrowLayout
      renderControls={props.externalContextControls ? renderChatHomeInputControls : renderChatHomeControls}
    />
  )
}

export const ChatPlacementComposer = (props: ChatPlacementComposerProps) => {
  const { placement, ...composerProps } = props

  if (placement === 'home') {
    return (
      <ChatComposerRoot
        {...composerProps}
        placement={placement}
        useMentionedModelSelector
        forceNarrowLayout
        deferQuickPanel
        renderControls={composerProps.externalContextControls ? renderChatHomeInputControls : renderChatHomeControls}
      />
    )
  }

  return (
    <ChatComposerRoot
      {...composerProps}
      placement={placement}
      useMentionedModelSelector
      deferQuickPanel
      renderControls={composerProps.externalContextControls ? renderChatInputControls : renderChatToolbarControls}
    />
  )
}

export default ChatComposer
