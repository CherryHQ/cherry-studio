import type { TFunction } from 'i18next'
import { Ellipsis, Eraser, ScanLine } from 'lucide-react'
import mime from 'mime'
import React, {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, NormalTooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ContextUsageMeter, ContextUsageSummary } from '@renderer/components/chat/contextUsage'
import { MessageEditingProvider, useMessageEditing } from '@renderer/components/chat/editing/MessageEditingContext'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { replaceReasoningPartText } from '@renderer/components/chat/messages/blocks/reasoningEditing'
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
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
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
import { getProviderDisplayName } from '@renderer/utils/naming'
import { getUnavailableReasoningEfforts } from '@renderer/utils/reasoning'
import {
  aiStreamAdmissionReasons,
  type ComposerChatTarget,
  type ComposerQueuedMessagePayload
} from '@shared/ai/transport'
import { DataApiError } from '@shared/data/api/errors'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { resolveGatewayChatRoute } from '@shared/data/presets/gatewayChatRouting'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  type Model,
  parseUniqueModelId,
  type ReasoningSummary,
  type ServiceTierSelection,
  type UniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { getKnowledgeBaseIdsFromParts, withKnowledgeScopePart } from '@shared/data/types/uiParts'
import { aiStreamAdmissionReason } from '@shared/ipc/errors/ai'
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
import { type ComposerDraftToken, type ComposerSerializedDraft, type ComposerSerializedToken } from '../tokens'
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
  getChatDraftCacheKey,
  hasChatDraftContent,
  readChatDraftCache,
  restoreChatDraft,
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
import { filesForDraft } from './shared/composerTokens'
import { type ComposerToolbarCustomTool, ComposerToolbarShortcuts } from './shared/ComposerToolbarShortcuts'
import { useComposerDraftBinding, useComposerDraftSnapshot } from './shared/useComposerDraftBinding'
import { useComposerFileCapabilities } from './shared/useComposerFileCapabilities'
import { useComposerKnowledgeBaseScope } from './shared/useComposerKnowledgeBaseScope'
import { useComposerPrefill } from './shared/useComposerPrefill'
import { useComposerToolbarPinnedTools } from './shared/useComposerToolbarPinnedTools'
import { useEntityReferenceMentionSource } from './shared/useEntityReferenceMentionSource'
import { useScreenshotChat } from './shared/useScreenshotChat'
import { useTemporaryDraft } from './shared/useTemporaryDraft'

const logger = loggerService.withContext('ChatComposer')
const CHAT_MANAGED_TOKEN_KINDS = ['file', 'knowledge'] as const satisfies readonly ComposerDraftToken['kind'][]
const CHAT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE = [
  'file'
] as const satisfies readonly ComposerDraftToken['kind'][]
const CHAT_NEW_CONVERSATION_TOOL_ID = 'composer:new-conversation'
const CHAT_CLEAR_CONTEXT_TOOL_ID = 'composer:clear-context'
const EMPTY_MODELS: Model[] = []
const EMPTY_PROVIDERS: readonly Provider[] = []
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

interface InputHistoryToolSnapshot {
  files: ComposerAttachment[]
  mentionedModels: Model[]
  selectedKnowledgeBases: KnowledgeBase[]
}

type ComposerFilePart = Extract<CherryMessagePart, { type: 'file' }>

type ComposerSurfaceProps = React.ComponentProps<typeof ComposerSurface>

function ChatComposerContextUsage({ usage: propUsage }: { usage?: ChatContextUsageSource | null }) {
  const usage = useChatContextUsage(propUsage)
  const { t } = useTranslation()
  const { model } = useModelById(usage?.modelId)
  const [contextUsageFormat] = usePreference('chat.input.context_usage_format')
  const maxTokens = model?.contextWindow
  // Usage can briefly disappear between the live reply and history; keep room for the meter.
  const renderSlot = (children?: React.ReactNode) => (
    <span data-composer-context-usage="" className="mx-1.25 inline-grid size-5 shrink-0 place-items-center">
      {children}
    </span>
  )
  if (!usage || !model || typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    return renderSlot()
  }

  if (usage.contextTokens === 'pending') {
    const hint = t('chat.input.context_usage_pending')
    return renderSlot(
      <NormalTooltip side="top" content={hint}>
        <span
          role="status"
          tabIndex={0}
          aria-label={hint}
          className="inline-grid size-5 place-items-center rounded-full text-muted-foreground">
          <Ellipsis className="size-4" aria-hidden />
        </span>
      </NormalTooltip>
    )
  }

  const percentage = (usage.contextTokens / maxTokens) * 100
  const label = t('agent.right_pane.info.context_usage')

  return renderSlot(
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
      <ContextUsageMeter label={label} percentage={percentage} />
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
  const initialState = useMemo(
    () => ({
      files: readChatDraftCache(draftCacheScopeKey).files,
      mentionedModels: [] as Model[],
      selectedKnowledgeBases: [] as KnowledgeBase[],
      isExpanded: false,
      couldAddImageFile: false,
      extensions: [] as string[]
    }),
    [draftCacheScopeKey]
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
  draftCacheScopeKey: string
  actionsRef: React.RefObject<ProviderActionHandlers>
  renderControls: ChatComposerControlsRenderer
  forceNarrowLayout?: boolean
  deferQuickPanel?: boolean
}

type ChatReasoningOverride = {
  assistantId: string
  value: ReasoningEffortOption
  version: number
}

type ChatServiceTierOverride = {
  assistantId: string
  value: ServiceTierSelection
  version: number
}

interface ChatComposerActionsDeps {
  acceptsFile?: (file: { ext: string; size: number }) => boolean
  actionsRef: React.RefObject<ProviderActionHandlers>
  activeDraftScopeKeyRef: React.RefObject<string>
  allModels?: readonly Model[]
  areModelsLoading: boolean
  assistant?: ReturnType<typeof useAssistant>['assistant']
  assistantId?: string
  beginTemporarySubmission: ReturnType<typeof useTemporaryDraft>['beginTemporarySubmission']
  canSteer: boolean
  cancelEditing: ReturnType<typeof useMessageEditing>['cancelEditing']
  changeMentionedModelMultiSelectMode?: (enabled: boolean) => void
  chatTargetProp?: ComposerChatTarget
  chatWrite: ReturnType<typeof useChatWrite>
  clearContextDisabled: boolean
  composerMountedRef: React.RefObject<boolean>
  composerStateStore: ReturnType<typeof useChatComposerStateStore>
  disabledProvider?: Provider
  disabledProviderReason?: string
  draftBinding?: ReturnType<typeof useComposerDraftBinding<ReturnType<typeof getChatDraftCacheKey>>>
  draftCacheKey: ReturnType<typeof getChatDraftCacheKey>
  draftCacheScopeKey: string
  draftCacheScopeKeyRef: React.RefObject<string>
  editSaveInFlightSessionIdRef: React.RefObject<number | null>
  editingMessage: ReturnType<typeof useMessageEditing>['editingMessage']
  editingMessageForCurrentTopic: ReturnType<typeof useMessageEditing>['editingMessage']
  editingMessageForCurrentTopicRef: React.RefObject<ReturnType<typeof useMessageEditing>['editingMessage']>
  editingMessageId?: string
  editingOriginalFilePartsByTokenIdRef: React.RefObject<Map<string, ComposerFilePart>>
  editingReasoning?: { index: number; text: string }
  enqueueFollowup?: ReturnType<typeof useFollowupQueue>['enqueue']
  fastMode: boolean
  files: ComposerAttachment[]
  filesRef: React.RefObject<ComposerAttachment[]>
  getActiveFollowupEditLease?: ReturnType<typeof useFollowupQueue>['getActiveEditLease']
  hasEffectiveSubmittedModels: boolean
  hasMissingPersistedAssistant: boolean
  hasNonChatModel: boolean
  inFlightDirectSendScopeKeysRef: React.RefObject<Set<string>>
  inputHistoryToolsRef: React.RefObject<InputHistoryToolSnapshot | null>
  isAssistantLoading: boolean
  isInputHistoryActive: boolean
  isMentionedModelDraftHydrated: boolean
  isMentionedModelSelectorLocked: boolean
  isValidationBlockingSend: boolean
  knowledgeBaseIdsRef?: React.RefObject<string[]>
  loading: boolean
  mentionedModelMultiSelectModeRef?: React.RefObject<boolean>
  mentionedModelSelectorValueRef?: React.RefObject<Model[]>
  mentionedModelsRef: React.RefObject<Model[]>
  missingAssistantMessage?: string
  missingSelectedModelMessage?: string
  navigateHistory?: ReturnType<typeof useInputHistory>['navigateHistory']
  onCreateEmptyTopic?: ChatComposerProps['onCreateEmptyTopic']
  onDraftAssistantChange?: ChatComposerProps['onDraftAssistantChange']
  onNewTopic?: ChatComposerProps['onNewTopic']
  onSend: ChatComposerProps['onSend']
  openAIChatAudio?: boolean
  providers: readonly Provider[]
  queuedEditId?: string
  queuedEditRef: ReturnType<typeof useTemporaryDraft>['queuedEditRef']
  queueModels: readonly Model[]
  quotaBlocksSend: boolean
  reasoningDraft: string
  reasoningEffort: ReasoningEffortOption
  reasoningMutationVersionRef: React.RefObject<number>
  reasoningOverride: ChatReasoningOverride | null
  reconcileTokens?: (tokens: readonly ComposerSerializedToken[]) => void
  releaseEdit?: ReturnType<typeof useFollowupQueue>['releaseEdit']
  resetHistoryIndex?: ReturnType<typeof useInputHistory>['resetHistoryIndex']
  resetKnowledgeBaseDraftScope?: (ids: string[]) => void
  resolveDraftModels?: (hasDraftInput: boolean) => Model[]
  restoreKnowledgeBaseSelection?: (ids: string[]) => void
  restoreMentionedModelSelector?: () => void
  retainFollowupEdit?: ReturnType<typeof useFollowupQueue>['retainEdit']
  runtimeModel?: Model
  runtimeModelPending: boolean
  saveHistory?: ReturnType<typeof useInputHistory>['saveHistory']
  selectAssistantMessage: string
  selectMentionedModels?: (models: Model[]) => void
  selectedAssistantId: string | null
  selectedKnowledgeBasesInScope: KnowledgeBase[]
  selectedKnowledgeBasesRef: React.RefObject<KnowledgeBase[]>
  selectedModelForMissingAssistantDefault?: Model
  sendDisabled: boolean
  serviceTier: ServiceTierSelection
  serviceTierMutationVersionRef: React.RefObject<number>
  setDirectSendingScopeKeys: Dispatch<SetStateAction<string[]>>
  setFastMode: Dispatch<SetStateAction<boolean>>
  setFiles: ReturnType<typeof useComposerToolDispatch>['setFiles']
  setIsMentionedModelDraftHydrated: Dispatch<SetStateAction<boolean>>
  setMentionedModels: ReturnType<typeof useComposerToolDispatch>['setMentionedModels']
  setModel: ReturnType<typeof useAssistant>['setModel']
  setQueuedEdit: ReturnType<typeof useTemporaryDraft>['setQueuedEdit']
  setReasoningOverride: Dispatch<SetStateAction<ChatReasoningOverride | null>>
  setSavingEditingSessionId: Dispatch<SetStateAction<number | null>>
  setSelectedKnowledgeBases: ReturnType<typeof useComposerToolDispatch>['setSelectedKnowledgeBases']
  setSendingScopeKeys: Dispatch<SetStateAction<string[]>>
  setServiceTierOverride: Dispatch<SetStateAction<ChatServiceTierOverride | null>>
  setStartingNewContextScopeKeys: Dispatch<SetStateAction<string[]>>
  setTemporaryDraft: ReturnType<typeof useTemporaryDraft>['setTemporaryDraft']
  settleRetainedFollowupEdit?: ReturnType<typeof useFollowupQueue>['settleRetainedEdit']
  speedControlModel?: Model
  staleEditingMessage: boolean
  stopEditing: ReturnType<typeof useMessageEditing>['stopEditing']
  submittedMentionedModels: Model[]
  syncKnowledgeBaseIds?: (tokens: readonly ComposerSerializedToken[]) => void
  t: TFunction
  temporaryDraft: ReturnType<typeof useTemporaryDraft>['temporaryDraft']
  topicId?: string
  unavailableReasoningEfforts: ReturnType<typeof getUnavailableReasoningEfforts>
  updateAssistantSettings: ReturnType<typeof useAssistant>['updateAssistantSettings']
  updateTopic: ReturnType<typeof useTopicMutations>['updateTopic']
  useMentionedModelSelector?: boolean
  mentionedModelDraftRef: React.RefObject<{
    mentionedModelIds: UniqueModelId[]
    modelMultiSelectMode: boolean
  }>
}

function createChatComposerActions(depsRef: { current: ChatComposerActionsDeps }) {
  const releaseFollowupEdit = () => {
    const { releaseEdit, setQueuedEdit } = depsRef.current
    setQueuedEdit(null)
    releaseEdit?.()
  }

  const applyHistoryDraft = (historyDraft: ComposerSerializedDraft, options: { source: 'history' | 'draft' }) => {
    const {
      actionsRef,
      editingMessage,
      filesRef,
      inputHistoryToolsRef,
      mentionedModelsRef,
      queuedEditId,
      selectedKnowledgeBasesRef,
      setFiles,
      setMentionedModels,
      setSelectedKnowledgeBases,
      setTemporaryDraft
    } = depsRef.current
    const temporaryTarget = Boolean(editingMessage || queuedEditId)
    if (options.source === 'draft' && !temporaryTarget) return
    actionsRef.current.replaceDraft(historyDraft)
    setTemporaryDraft(historyDraft)

    if (options.source === 'history') {
      if (temporaryTarget)
        inputHistoryToolsRef.current ??= {
          files: filesRef.current,
          mentionedModels: mentionedModelsRef.current,
          selectedKnowledgeBases: selectedKnowledgeBasesRef.current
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
  }

  const handleInputHistoryNavigate = (direction: InputHistoryDirection) => {
    const { navigateHistory, temporaryDraft } = depsRef.current
    return navigateHistory?.(direction, temporaryDraft) ?? false
  }

  const handleModelSelect = (nextModel: Model | undefined) => {
    const {
      assistant,
      reasoningEffort,
      reasoningMutationVersionRef,
      reasoningOverride,
      setModel,
      setReasoningOverride
    } = depsRef.current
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
  }

  const projectDraft = (nextDraft: ChatComposerDraftCache, options?: { scopeChanged?: boolean }) => {
    const {
      actionsRef,
      editingMessage,
      mentionedModelDraftRef,
      queuedEditId,
      resetKnowledgeBaseDraftScope,
      restoreKnowledgeBaseSelection,
      restoreMentionedModelSelector,
      setFiles,
      setIsMentionedModelDraftHydrated,
      setTemporaryDraft,
      useMentionedModelSelector
    } = depsRef.current
    resetKnowledgeBaseDraftScope?.(nextDraft.knowledgeBaseIds)
    restoreKnowledgeBaseSelection?.(nextDraft.knowledgeBaseIds)
    const selection = mentionedModelDraftRef.current
    const changed =
      selection.modelMultiSelectMode !== nextDraft.modelMultiSelectMode ||
      selection.mentionedModelIds.length !== nextDraft.mentionedModelIds.length ||
      selection.mentionedModelIds.some((id, index) => nextDraft.mentionedModelIds[index] !== id)
    mentionedModelDraftRef.current = {
      mentionedModelIds: nextDraft.mentionedModelIds,
      modelMultiSelectMode: nextDraft.modelMultiSelectMode
    }
    if (useMentionedModelSelector && (changed || options?.scopeChanged || queuedEditId || editingMessage)) {
      if (nextDraft.mentionedModelIds.length || nextDraft.modelMultiSelectMode) setIsMentionedModelDraftHydrated(false)
      else restoreMentionedModelSelector?.()
    }
    setFiles(nextDraft.files)
    actionsRef.current.replaceDraft(
      { text: nextDraft.text, tokens: nextDraft.tokens },
      { emitUpdate: false, resetHistory: true }
    )
    setTemporaryDraft(null)
  }

  const exitInputHistoryPreview = () => {
    const { inputHistoryToolsRef, resetHistoryIndex } = depsRef.current
    resetHistoryIndex?.()
    inputHistoryToolsRef.current = null
  }

  const storeModelSelection = (models: Model[], multi: boolean) => {
    const {
      actionsRef,
      draftBinding,
      draftCacheScopeKey,
      editingMessage,
      filesRef,
      isInputHistoryActive,
      mentionedModelDraftRef,
      queuedEditId,
      setTemporaryDraft
    } = depsRef.current
    if (editingMessage || queuedEditId || !draftBinding?.isCurrent()) return
    const selection = { mentionedModelIds: models.map((model) => model.id), modelMultiSelectMode: multi }
    mentionedModelDraftRef.current = selection
    const current = readChatDraftCache(draftCacheScopeKey)
    const selected = isInputHistoryActive
      ? { ...current, ...actionsRef.current.getDraft(), files: filesRef.current, knowledgeBaseIds: [] }
      : current
    if (isInputHistoryActive) {
      exitInputHistoryPreview()
      setTemporaryDraft(null)
    }
    draftBinding.acknowledge(writeChatDraftCache(draftCacheScopeKey, { ...selected, ...selection }))
  }

  const handleMentionedModelsSelect = (nextModels: Model[]) => {
    const { mentionedModelMultiSelectModeRef, selectMentionedModels } = depsRef.current
    storeModelSelection(nextModels, mentionedModelMultiSelectModeRef?.current ?? false)
    selectMentionedModels?.(nextModels)
  }

  // Go through the composer's own picker path so the visible model selection follows the switch.
  const selectSubscriptionModel = (nextModel: Model | undefined) => {
    const { changeMentionedModelMultiSelectMode, mentionedModelMultiSelectModeRef, useMentionedModelSelector } =
      depsRef.current
    if (!nextModel) return
    if (!useMentionedModelSelector) return void handleModelSelect(nextModel)
    // Multi-select only mentions models per turn; leave it so the switch reaches the assistant model.
    if (mentionedModelMultiSelectModeRef?.current) changeMentionedModelMultiSelectMode?.(false)
    handleMentionedModelsSelect([nextModel])
  }

  const handleMentionedModelMultiSelectModeChange = (enabled: boolean) => {
    const { changeMentionedModelMultiSelectMode, isInputHistoryActive, mentionedModelSelectorValueRef } =
      depsRef.current
    const currentSelection = mentionedModelSelectorValueRef?.current ?? []
    if (!isInputHistoryActive) storeModelSelection(enabled ? currentSelection : currentSelection.slice(0, 1), enabled)
    changeMentionedModelMultiSelectMode?.(enabled)
  }

  const handleMentionedModelSelectorRestore = () => {
    storeModelSelection([], false)
    depsRef.current.restoreMentionedModelSelector?.()
  }

  const handleReasoningEffortChange = (option: ReasoningEffortOption) => {
    const { reasoningMutationVersionRef, selectedAssistantId, setReasoningOverride, updateAssistantSettings } =
      depsRef.current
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
  }

  const handleReasoningSummaryChange = (summary: ReasoningSummary) => {
    void depsRef.current.updateAssistantSettings({ reasoning_summary: summary }).catch((error) => {
      logger.warn('Failed to persist reasoning summary', { error })
    })
  }

  const handleServiceTierChange = (tier: ServiceTierSelection) => {
    const { selectedAssistantId, serviceTierMutationVersionRef, setServiceTierOverride, updateAssistantSettings } =
      depsRef.current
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
  }

  const publishDraft = (draft: ComposerSerializedDraft) => {
    const {
      activeDraftScopeKeyRef,
      draftBinding,
      draftCacheScopeKey,
      editingMessage,
      filesRef,
      isMentionedModelDraftHydrated,
      knowledgeBaseIdsRef,
      mentionedModelDraftRef,
      mentionedModelMultiSelectModeRef,
      queuedEditId,
      resolveDraftModels,
      syncKnowledgeBaseIds,
      useMentionedModelSelector
    } = depsRef.current
    if (
      editingMessage ||
      queuedEditId ||
      !draftBinding?.isCurrent() ||
      activeDraftScopeKeyRef.current !== draftCacheScopeKey
    )
      return
    syncKnowledgeBaseIds?.(draft.tokens)
    const nextFiles = filesForDraft(filesRef.current, draft.tokens)
    if (useMentionedModelSelector && isMentionedModelDraftHydrated) {
      const nextHasDraftInput = draft.text.trim().length > 0 || nextFiles.length > 0 || draft.tokens.length > 0
      mentionedModelDraftRef.current = {
        mentionedModelIds: (resolveDraftModels?.(nextHasDraftInput) ?? []).map((model) => model.id),
        modelMultiSelectMode: mentionedModelMultiSelectModeRef?.current ?? false
      }
    }
    draftBinding.acknowledge(
      writeChatDraftCache(draftCacheScopeKey, {
        text: draft.text,
        tokens: draft.tokens,
        files: nextFiles,
        knowledgeBaseIds: knowledgeBaseIdsRef?.current ?? [],
        ...mentionedModelDraftRef.current
      })
    )
  }

  const handleDocumentChange = (draft: ComposerSerializedDraft) => {
    const {
      draftBinding,
      editingMessage,
      inputHistoryToolsRef,
      isInputHistoryActive,
      queuedEditId,
      resetHistoryIndex,
      setTemporaryDraft
    } = depsRef.current
    if (isInputHistoryActive && !editingMessage && !queuedEditId && !draftBinding?.isCurrent()) {
      setTemporaryDraft(draft)
      return
    }
    resetHistoryIndex?.()
    inputHistoryToolsRef.current = null
    if (editingMessage || queuedEditId) setTemporaryDraft(draft)
    else {
      setTemporaryDraft(null)
      publishDraft(draft)
    }
  }

  const restoreSavedDraft = () => {
    const { draftCacheScopeKey } = depsRef.current
    releaseFollowupEdit()
    exitInputHistoryPreview()
    projectDraft(readChatDraftCache(draftCacheScopeKey))
  }

  const handleCancelEditing = () => {
    restoreSavedDraft()
    depsRef.current.cancelEditing()
  }

  const handleLocateEditingMessage = () => {
    const { editingMessageId } = depsRef.current
    if (!editingMessageId) return
    void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE + ':' + editingMessageId, true)
  }

  const handleTokensChange = (nextDraftTokens: readonly ComposerSerializedToken[]) => {
    const { editingMessage, queuedEditId, reconcileTokens, setTemporaryDraft } = depsRef.current
    reconcileTokens?.(nextDraftTokens)
    if (editingMessage || queuedEditId)
      setTemporaryDraft((current) => current && { ...current, tokens: [...nextDraftTokens] })
  }

  const onPause = () => {
    depsRef.current.chatWrite?.pause()
  }

  const handleAssistantChange = async (nextId: string | null) => {
    const { onDraftAssistantChange, selectedAssistantId, topicId, updateTopic } = depsRef.current
    if (!nextId || nextId === selectedAssistantId) return
    if (onDraftAssistantChange) {
      await onDraftAssistantChange(nextId)
      return
    }
    if (topicId) {
      await updateTopic(topicId, { assistantId: nextId })
    }
  }

  const createEmptyTopic = (payload?: AddNewTopicPayload) => {
    const { hasMissingPersistedAssistant, isAssistantLoading, onCreateEmptyTopic, selectedAssistantId } =
      depsRef.current
    if (isAssistantLoading || hasMissingPersistedAssistant) return
    void onCreateEmptyTopic?.(payload ?? (selectedAssistantId ? { assistantId: selectedAssistantId } : undefined))
  }

  const addNewTopic = (payload?: AddNewTopicPayload) => {
    const { onCreateEmptyTopic, onNewTopic } = depsRef.current
    if (onCreateEmptyTopic) {
      createEmptyTopic(payload)
      return
    }
    void onNewTopic?.(payload)
  }

  const handleNewTopicShortcut = () => {
    addNewTopic()
  }

  const handleStartNewContext = async () => {
    const {
      actionsRef,
      activeDraftScopeKeyRef,
      chatWrite,
      clearContextDisabled,
      draftCacheScopeKey,
      setStartingNewContextScopeKeys,
      t
    } = depsRef.current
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
  }

  const handleSurfaceActionsChange = (actions: ComposerSurfaceActions) => {
    Object.assign(depsRef.current.actionsRef.current, actions)
  }

  const validateAttachments = (attachments?: readonly { ext: string; size: number }[]) => {
    const { acceptsFile, openAIChatAudio, t } = depsRef.current
    const rejected = attachments?.find((file) => acceptsFile && !acceptsFile(file))
    if (!rejected) return true
    const video = videoExts.includes(rejected.ext.toLowerCase())
    toast.error(t(video || openAIChatAudio ? 'chat.input.file_not_supported' : 'chat.input.unsupported_audio_file'))
    return false
  }

  const buildQueuedPayload = (draft: ComposerSerializedDraft): ComposerQueuedMessagePayload | null => {
    const {
      assistantId,
      chatTargetProp,
      composerStateStore,
      fastMode,
      files,
      reasoningEffort,
      selectedKnowledgeBasesInScope,
      serviceTier,
      speedControlModel,
      submittedMentionedModels,
      unavailableReasoningEfforts
    } = depsRef.current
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
  }

  const getBlockedDisabledProviderForPayload = (
    payload: ComposerQueuedMessagePayload,
    deps: Pick<ChatComposerActionsDeps, 'providers' | 'queueModels' | 'runtimeModel'> = depsRef.current
  ) => {
    const { providers, queueModels, runtimeModel } = deps
    if (payload.mentionedModels?.length) {
      for (const modelId of payload.mentionedModels) {
        const provider = providers.find((candidate) => candidate.id === parseUniqueModelId(modelId).providerId)
        if (provider?.isEnabled === false) return provider
      }
    }
    const payloadModels = payload.mentionedModels?.length
      ? queueModels.filter((model) => payload.mentionedModels?.includes(model.id))
      : runtimeModel
        ? [resolveCurrentModelRecord(runtimeModel, queueModels)]
        : EMPTY_MODELS
    return payloadModels
      .map((candidate) => providers.find((provider) => provider.id === candidate.providerId))
      .find((provider) => provider?.isEnabled === false)
  }

  const canSubmitPayload = (
    payload: ComposerQueuedMessagePayload,
    deps: Pick<
      ChatComposerActionsDeps,
      'areModelsLoading' | 'providers' | 'queueModels' | 'runtimeModel'
    > = depsRef.current
  ) => {
    const { areModelsLoading, queueModels, runtimeModel } = deps
    if (payload.mentionedModels?.length && areModelsLoading) return false
    if (getBlockedDisabledProviderForPayload(payload, deps)) return false
    const payloadModels = payload.mentionedModels?.length
      ? queueModels.filter((model) => payload.mentionedModels?.includes(model.id))
      : runtimeModel
        ? [resolveCurrentModelRecord(runtimeModel, queueModels)]
        : EMPTY_MODELS
    return !payloadModels.some(isNonChatModel)
  }

  const sendQueuedPayload = async (
    payload: ComposerQueuedMessagePayload,
    scopeKeyOverride?: string,
    sendDeps: Pick<
      ChatComposerActionsDeps,
      | 'areModelsLoading'
      | 'draftCacheScopeKeyRef'
      | 'onSend'
      | 'providers'
      | 'queueModels'
      | 'runtimeModel'
      | 'saveHistory'
      | 'setSendingScopeKeys'
      | 't'
    > = depsRef.current
  ) => {
    if (!canSubmitPayload(payload, sendDeps)) return false
    const { draftCacheScopeKeyRef, onSend, saveHistory, setSendingScopeKeys, t } = sendDeps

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
      saveHistory?.(getComposerHistoryText(payload.userMessageParts))
      return true
    } catch (error) {
      logger.warn('send failed', { error })
      toast.errorFromException(error ?? new Error(t('chat.input.send_failed')))
      return false
    } finally {
      setSendingScopeKeys((prev) => prev.filter((key) => key !== targetScopeKey))
    }
  }

  const isActiveQueueScope = (targetScopeKey: string) => {
    const { activeDraftScopeKeyRef, composerMountedRef } = depsRef.current
    return composerMountedRef.current && activeDraftScopeKeyRef.current === targetScopeKey
  }

  const settleFailedRetainedEdit = (
    lease: FollowupEditLease | null,
    settleFn = depsRef.current.settleRetainedFollowupEdit
  ) => {
    const { queuedEditRef } = depsRef.current
    if (!lease) return
    settleFn?.(lease, queuedEditRef.current?.itemId === lease.id ? 'restore' : 'release')
  }

  // After editItem hands over the queued item, atomic replacement preserves unmanaged tokens
  // even when the restored text is unchanged.
  const restoreFollowupDraft = (item: FollowupQueueItem) => {
    const {
      actionsRef,
      allModels = EMPTY_MODELS,
      changeMentionedModelMultiSelectMode,
      editingMessageForCurrentTopic,
      inputHistoryToolsRef,
      reasoningEffort,
      resetHistoryIndex,
      restoreKnowledgeBaseSelection,
      restoreMentionedModelSelector,
      selectMentionedModels,
      setFastMode,
      setFiles,
      setQueuedEdit,
      setTemporaryDraft
    } = depsRef.current
    if (!editingMessageForCurrentTopic) setQueuedEdit({ itemId: item.id, status: 'editing' })
    resetHistoryIndex?.()
    inputHistoryToolsRef.current = null
    actionsRef.current.replaceDraft(item.draft)
    setTemporaryDraft(item.draft)
    setFiles(item.payload.attachments ?? [])
    restoreKnowledgeBaseSelection?.(getKnowledgeBaseIdsFromParts(item.payload.userMessageParts) ?? [])
    const queuedModels = (item.payload.mentionedModels ?? [])
      .map((modelId) => allModels.find((candidate) => candidate.id === modelId))
      .filter((candidate): candidate is Model => candidate !== undefined)
    if (queuedModels.length > 0) {
      changeMentionedModelMultiSelectMode?.(queuedModels.length > 1)
      selectMentionedModels?.(queuedModels)
    } else {
      restoreMentionedModelSelector?.()
    }
    const queuedReasoningSelection = item.payload.reasoningEffortSelection ?? item.payload.reasoningEffort ?? 'default'
    if (queuedReasoningSelection !== reasoningEffort) handleReasoningEffortChange(queuedReasoningSelection)
    handleServiceTierChange(item.payload.serviceTier ?? 'standard')
    setFastMode(item.payload.fastMode === true)
  }

  const buildEditedMessageParts = async (draft: ComposerSerializedDraft, validateRetained: boolean) => {
    const { editingOriginalFilePartsByTokenIdRef, files, selectedKnowledgeBasesInScope } = depsRef.current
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
  }

  /** `resend` = fork the user message and regenerate; otherwise save the edit in place. */
  const commitEditedMessage = async (draft: ComposerSerializedDraft, resend: boolean) => {
    const {
      assistantId,
      chatWrite,
      disabledProvider,
      editSaveInFlightSessionIdRef,
      editingMessageForCurrentTopic,
      editingMessageForCurrentTopicRef,
      editingReasoning,
      fastMode,
      hasNonChatModel,
      isMentionedModelSelectorLocked,
      reasoningDraft,
      reasoningEffort,
      serviceTier,
      setSavingEditingSessionId,
      speedControlModel,
      stopEditing,
      t,
      unavailableReasoningEfforts
    } = depsRef.current
    if (!editingMessageForCurrentTopic) return
    const editingSessionId = editingMessageForCurrentTopic.editingSessionId
    if (editSaveInFlightSessionIdRef.current === editingSessionId) return

    const isAssistantReply = editingMessageForCurrentTopic.message.role === 'assistant'
    if (resend && !isAssistantReply && (hasNonChatModel || disabledProvider)) return
    if (!chatWrite) {
      toast.error(t('message.error.operation_unavailable'))
      return
    }

    if (isAssistantReply && !canEditAssistantMessageParts(editingMessageForCurrentTopic.parts)) {
      toast.error(t('message.error.operation_unavailable'))
      return
    }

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
      }
    } catch (error) {
      logger.warn('edited message save failed', { error, role: editingMessageForCurrentTopic.message.role })
      const isDisabledProviderError =
        aiStreamAdmissionReason(error) === aiStreamAdmissionReasons.PROVIDER_DISABLED ||
        (error instanceof DataApiError && error.message.includes(aiStreamAdmissionReasons.PROVIDER_DISABLED))
      toast.error(t(isDisabledProviderError ? 'error.provider_disabled' : 'message.error.operation_unavailable'))
    } finally {
      if (editSaveInFlightSessionIdRef.current === editingSessionId) {
        editSaveInFlightSessionIdRef.current = null
        setSavingEditingSessionId((currentSessionId) =>
          currentSessionId === editingSessionId ? null : currentSessionId
        )
      }
    }
  }

  const handleSaveEditedMessage = (draft: ComposerSerializedDraft) => commitEditedMessage(draft, false)

  const handleSendDraft = async (draft: ComposerSerializedDraft) => {
    const originatingDeps = depsRef.current
    const {
      beginTemporarySubmission,
      canSteer,
      disabledProviderReason,
      draftBinding,
      draftCacheKey,
      draftCacheScopeKey,
      editingMessageForCurrentTopic,
      enqueueFollowup,
      getActiveFollowupEditLease,
      hasEffectiveSubmittedModels,
      hasNonChatModel,
      inFlightDirectSendScopeKeysRef,
      isInputHistoryActive,
      isValidationBlockingSend,
      loading,
      missingAssistantMessage,
      missingSelectedModelMessage,
      queuedEditId,
      quotaBlocksSend,
      retainFollowupEdit,
      runtimeModelPending,
      selectAssistantMessage,
      selectedModelForMissingAssistantDefault,
      sendDisabled,
      setDirectSendingScopeKeys,
      setQueuedEdit,
      settleRetainedFollowupEdit,
      staleEditingMessage,
      stopEditing,
      t
    } = originatingDeps
    const sendScopeKey = draftCacheScopeKey
    if (inFlightDirectSendScopeKeysRef.current.has(sendScopeKey)) return

    if (staleEditingMessage) {
      restoreSavedDraft()
      stopEditing()
      return
    }

    if (isValidationBlockingSend) return
    if (hasNonChatModel && editingMessageForCurrentTopic?.message.role !== 'assistant') return
    if (disabledProviderReason && editingMessageForCurrentTopic?.message.role !== 'assistant') {
      toast.error(disabledProviderReason)
      return
    }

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

    const ordinary = !queuedEditId && !isInputHistoryActive
    if (ordinary && !draftBinding?.isCurrent()) return
    const payload = buildQueuedPayload(draft)
    if (!payload) return

    const settleTemporary = ordinary ? undefined : beginTemporarySubmission()
    if (!ordinary && !settleTemporary) return
    const retainedEdit = retainFollowupEdit?.() ?? null
    const settle = ordinary && !retainedEdit ? composerDraftService.beginChatSubmission(draftCacheKey) : undefined
    let sent = false
    try {
      if (canSteer) {
        sent = Boolean(await enqueueFollowup?.(draft, payload, { retainedEdit }))
      } else {
        inFlightDirectSendScopeKeysRef.current.add(sendScopeKey)
        setDirectSendingScopeKeys((prev) => (prev.includes(sendScopeKey) ? prev : [...prev, sendScopeKey]))
        if (selectedModelForMissingAssistantDefault) {
          await handleModelSelect(selectedModelForMissingAssistantDefault)
          // Reject the delayed submission if the topic switched or unmounted while persisting the model.
          if (!isActiveQueueScope(sendScopeKey)) return
        }
        sent = await sendQueuedPayload(payload, sendScopeKey, originatingDeps)
        if (sent && retainedEdit) settleRetainedFollowupEdit?.(retainedEdit, 'consume')
      }
    } finally {
      settle?.(sent)
      if (!sent) {
        settleTemporary?.(false)
        settleFailedRetainedEdit(retainedEdit, settleRetainedFollowupEdit)
      } else if (settleTemporary) {
        composerDraftService.afterComposition(draftCacheKey, () => {
          if (!isActiveQueueScope(sendScopeKey) || !settleTemporary(!getActiveFollowupEditLease?.())) return
          setQueuedEdit(null)
          exitInputHistoryPreview()
          projectDraft(readChatDraftCache(sendScopeKey))
        })
      }
      if (!canSteer) {
        inFlightDirectSendScopeKeysRef.current.delete(sendScopeKey)
        setDirectSendingScopeKeys((prev) => prev.filter((key) => key !== sendScopeKey))
      }
    }
  }

  return {
    releaseFollowupEdit,
    applyHistoryDraft,
    handleInputHistoryNavigate,
    handleModelSelect,
    projectDraft,
    exitInputHistoryPreview,
    handleMentionedModelsSelect,
    selectSubscriptionModel,
    handleMentionedModelMultiSelectModeChange,
    handleMentionedModelSelectorRestore,
    handleReasoningEffortChange,
    handleReasoningSummaryChange,
    handleServiceTierChange,
    handleDocumentChange,
    restoreSavedDraft,
    handleCancelEditing,
    handleLocateEditingMessage,
    handleTokensChange,
    onPause,
    handleAssistantChange,
    addNewTopic,
    handleNewTopicShortcut,
    handleStartNewContext,
    handleSurfaceActionsChange,
    buildQueuedPayload,
    getBlockedDisabledProviderForPayload,
    canSubmitPayload,
    isActiveQueueScope,
    restoreFollowupDraft,
    handleSaveEditedMessage,
    handleSendDraft
  }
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
  const { editingMessage, cancelEditing, stopEditing } = useMessageEditing()
  const editingMessageForCurrentTopic = topicId && editingMessage?.message.topicId === topicId ? editingMessage : null
  const staleEditingMessage = editingMessage && !editingMessageForCurrentTopic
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
  const [reasoningDraft, setReasoningDraft] = useState('')
  useEffect(() => {
    setReasoningDraft(editingReasoning?.text ?? '')
  }, [editingMessageForCurrentTopic?.editingSessionId, editingReasoning?.index, editingReasoning?.text])
  const { isPending } = useTopicStreamStatus(streamScopeKey)
  const [sendingScopeKeys, setSendingScopeKeys] = useState<string[]>([])
  const [directSendingScopeKeys, setDirectSendingScopeKeys] = useState<string[]>([])
  const inFlightDirectSendScopeKeysRef = useRef(new Set<string>())
  const draftCacheScopeKeyRef = useLatest(draftCacheScopeKey)
  const [startingNewContextScopeKeys, setStartingNewContextScopeKeys] = useState<string[]>([])
  const isSending = sendingScopeKeys.includes(draftCacheScopeKey)
  const isDirectSending = directSendingScopeKeys.includes(draftCacheScopeKey)
  const isStartingNewContext = startingNewContextScopeKeys.includes(draftCacheScopeKey)
  const [savingEditingSessionId, setSavingEditingSessionId] = useState<number | null>(null)
  const draftCacheKey = getChatDraftCacheKey(draftCacheScopeKey)
  const revision = useComposerDraftSnapshot(draftCacheKey)
  const ordinaryDraft = useMemo(() => restoreChatDraft(revision), [revision])
  const {
    temporaryDraft,
    setTemporaryDraft,
    queuedEdit,
    queuedEditRef,
    setQueuedEdit,
    shouldReleaseQueuedEdit,
    beginTemporarySubmission
  } = useTemporaryDraft()
  const queuedEditId = queuedEdit?.itemId
  const { text, tokens: draftTokens } = temporaryDraft ?? ordinaryDraft
  const mentionedModelDraftRef = useRef({
    mentionedModelIds: [...ordinaryDraft.mentionedModelIds],
    modelMultiSelectMode: ordinaryDraft.modelMultiSelectMode
  })
  const shouldHydrateMentionedModelDraft =
    Boolean(useMentionedModelSelector) &&
    (ordinaryDraft.mentionedModelIds.length > 0 || ordinaryDraft.modelMultiSelectMode)
  const [isMentionedModelDraftHydrated, setIsMentionedModelDraftHydrated] = useState(!shouldHydrateMentionedModelDraft)
  const { models: draftModels, isLoading: isDraftModelsLoading } = useModels(
    { enabled: true },
    { fetchEnabled: shouldHydrateMentionedModelDraft && ordinaryDraft.mentionedModelIds.length > 0 }
  )
  const quickPanel = useOptionalQuickPanelSession()
  const rootPanelVisible = Boolean(quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.Root)
  const knowledgeBasePanelVisible = Boolean(
    quickPanel?.isVisible && quickPanel.symbol === ComposerPanelSymbol.KnowledgeBase
  )
  const knowledgeBasesDataEnabled =
    selectedKnowledgeBases.length > 0 ||
    ordinaryDraft.knowledgeBaseIds.length > 0 ||
    getComposerTokenIds(draftTokens, 'knowledge').size > 0 ||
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
  const editSaveInFlightSessionIdRef = useRef<number | null>(null)
  const editingOriginalFilePartsByTokenIdRef = useRef(new Map<string, ComposerFilePart>())
  const restoredEditingSessionIdRef = useRef<number | null>(null)
  const activeDraftScopeKeyRef = useRef(draftCacheScopeKey)
  const composerMountedRef = useRef(true)
  const selectAssistantMessage = t('button.select_assistant')
  const displayAssistant = assistant
  const hasMissingPersistedAssistant = !!assistantId && !isAssistantLoading && !assistant
  const runtimeModel = assistant || !assistantId ? model : undefined
  const runtimeModelPending = isAssistantLoading || isModelPending
  const selectedAssistantId = assistant?.id ?? null
  const canonicalReasoningEffort = assistant?.settings.reasoning_effort ?? 'default'
  const [reasoningOverride, setReasoningOverride] = useState<ChatReasoningOverride | null>(null)
  const reasoningMutationVersionRef = useRef(0)
  const reasoningEffort =
    reasoningOverride?.assistantId === selectedAssistantId ? reasoningOverride.value : canonicalReasoningEffort
  const canonicalServiceTier = assistant?.settings.service_tier ?? 'standard'
  const [serviceTierOverride, setServiceTierOverride] = useState<ChatServiceTierOverride | null>(null)
  const serviceTierMutationVersionRef = useRef(0)
  const serviceTier =
    serviceTierOverride?.assistantId === selectedAssistantId ? serviceTierOverride.value : canonicalServiceTier
  const [fastMode, setFastMode] = useState(false)
  const editingMessageId = editingMessageForCurrentTopic?.message.id

  const [chatDepsRef] = useState<{ current: ChatComposerActionsDeps }>(() => ({
    current: {
      actionsRef,
      activeDraftScopeKeyRef,
      areModelsLoading: false,
      assistant,
      assistantId,
      beginTemporarySubmission,
      canSteer: false,
      cancelEditing,
      chatTargetProp,
      chatWrite,
      clearContextDisabled: true,
      composerMountedRef,
      composerStateStore,
      disabledProvider: undefined,
      disabledProviderReason: undefined,
      draftCacheKey,
      draftCacheScopeKey,
      draftCacheScopeKeyRef,
      editSaveInFlightSessionIdRef,
      editingMessage,
      editingMessageForCurrentTopic,
      editingMessageForCurrentTopicRef,
      editingMessageId,
      editingOriginalFilePartsByTokenIdRef,
      editingReasoning,
      fastMode,
      files,
      filesRef,
      hasEffectiveSubmittedModels: false,
      hasMissingPersistedAssistant,
      hasNonChatModel: false,
      inFlightDirectSendScopeKeysRef,
      inputHistoryToolsRef,
      isAssistantLoading,
      isInputHistoryActive: false,
      isMentionedModelDraftHydrated,
      isMentionedModelSelectorLocked: false,
      isValidationBlockingSend: false,
      loading: false,
      mentionedModelDraftRef,
      mentionedModelsRef,
      onCreateEmptyTopic,
      onDraftAssistantChange,
      onNewTopic,
      onSend,
      openAIChatAudio: false,
      providers: EMPTY_PROVIDERS,
      queuedEditId,
      queuedEditRef,
      queueModels: EMPTY_MODELS,
      quotaBlocksSend: false,
      reasoningDraft,
      reasoningEffort,
      reasoningMutationVersionRef,
      reasoningOverride,
      runtimeModel,
      runtimeModelPending,
      selectAssistantMessage,
      selectedAssistantId,
      selectedKnowledgeBasesInScope: [],
      selectedKnowledgeBasesRef,
      sendDisabled,
      serviceTier,
      serviceTierMutationVersionRef,
      setDirectSendingScopeKeys,
      setFastMode,
      setFiles,
      setIsMentionedModelDraftHydrated,
      setMentionedModels,
      setModel,
      setQueuedEdit,
      setReasoningOverride,
      setSavingEditingSessionId,
      setSelectedKnowledgeBases,
      setSendingScopeKeys,
      setServiceTierOverride,
      setStartingNewContextScopeKeys,
      setTemporaryDraft,
      staleEditingMessage: Boolean(staleEditingMessage),
      stopEditing,
      submittedMentionedModels: EMPTY_MODELS,
      t,
      temporaryDraft,
      topicId,
      unavailableReasoningEfforts: [],
      updateAssistantSettings,
      updateTopic,
      useMentionedModelSelector
    }
  }))
  const [chatActions] = useState(() => createChatComposerActions(chatDepsRef))

  const { isInputHistoryActive, navigateHistory, resetHistoryIndex, saveHistory } = useInputHistory({
    applyDraft: chatActions.applyHistoryDraft
  })
  const isSavingEdit = savingEditingSessionId === editingMessageForCurrentTopic?.editingSessionId
  const { screenshotEnabled, startScreenshot } = useScreenshotChat({
    scopeKey: streamScopeKey,
    editingId: editingMessageForCurrentTopic?.editingSessionId,
    active: layerActive,
    actionsRef,
    setFiles,
    isBlocked: () => isSavingEdit || inFlightDirectSendScopeKeysRef.current.has(draftCacheScopeKeyRef.current)
  })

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

  const {
    draftModels: draftSelection,
    resolveDraftModels,
    mentionedModelSelectorValue,
    mentionedModelMultiSelectMode,
    mentionedModelMultiSelectModeRef,
    handleMentionedModelsSelect: selectMentionedModels,
    handleMentionedModelMultiSelectModeChange: changeMentionedModelMultiSelectMode,
    handleMentionedModelSelectorRestore: restoreMentionedModelSelector,
    restoreMentionedModelDraft
  } = useChatMentionedModels({
    enabled: useMentionedModelSelector,
    hasDraftInput: text.trim().length > 0 || files.length > 0 || Boolean(draftTokens?.length),
    runtimeModel,
    runtimeModelPending,
    topicLastModel: lastUsedModel,
    topicLastModelPending: lastUsedModelPending || (!!lastUsedModelId && isLastUsedModelLoading),
    selectedAssistantId,
    topicId: scopeKey,
    mentionedModels,
    setMentionedModels,
    preserveExplicitSelectionOnRuntimeChange: !assistant && !assistantId,
    onModelSelect: chatActions.handleModelSelect
  })
  const mentionedModelSelectorValueRef = useLatest(mentionedModelSelectorValue)

  useEffect(() => {
    if (isMentionedModelDraftHydrated || !useMentionedModelSelector) return
    if (runtimeModelPending || (ordinaryDraft.mentionedModelIds.length > 0 && isDraftModelsLoading)) return

    const modelById = new Map(draftModels.map((model) => [model.id, model]))
    const restoredModels = ordinaryDraft.mentionedModelIds.flatMap((modelId) => {
      const restoredModel = modelById.get(modelId)
      return restoredModel ? [restoredModel] : []
    })
    if (ordinaryDraft.mentionedModelIds.length > 0 && restoredModels.length === 0) {
      restoreMentionedModelSelector()
    } else if (ordinaryDraft.mentionedModelIds.length > 0 || ordinaryDraft.modelMultiSelectMode) {
      restoreMentionedModelDraft(restoredModels, ordinaryDraft.modelMultiSelectMode)
    }
    setIsMentionedModelDraftHydrated(true)
  }, [
    draftModels,
    ordinaryDraft.mentionedModelIds,
    ordinaryDraft.modelMultiSelectMode,
    isDraftModelsLoading,
    isMentionedModelDraftHydrated,
    restoreMentionedModelDraft,
    restoreMentionedModelSelector,
    runtimeModelPending,
    useMentionedModelSelector
  ])

  const ordinaryDraftActive = !editingMessage && !isInputHistoryActive && !queuedEditId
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
    initialKnowledgeBaseIds: ordinaryDraftActive ? ordinaryDraft.knowledgeBaseIds : []
  })

  useEffect(() => {
    composerMountedRef.current = true
    return () => {
      composerMountedRef.current = false
    }
  }, [])

  const draftBinding = useComposerDraftBinding(
    draftCacheKey,
    revision,
    ordinaryDraftActive,
    temporaryDraft !== null,
    () => {
      chatActions.projectDraft(readChatDraftCache(draftCacheScopeKey))
    }
  )

  useEffect(() => {
    if (!useMentionedModelSelector || !isMentionedModelDraftHydrated) return
    const nextIds = draftSelection.map((model) => model.id)
    const prev = mentionedModelDraftRef.current
    const changed =
      prev.modelMultiSelectMode !== mentionedModelMultiSelectMode ||
      prev.mentionedModelIds.length !== nextIds.length ||
      prev.mentionedModelIds.some((id, index) => nextIds[index] !== id)
    mentionedModelDraftRef.current = {
      mentionedModelIds: nextIds,
      modelMultiSelectMode: mentionedModelMultiSelectMode
    }
    if (
      !changed ||
      !ordinaryDraftActive ||
      !draftBinding.isCurrent() ||
      activeDraftScopeKeyRef.current !== draftCacheScopeKey
    )
      return
    const current = readChatDraftCache(draftCacheScopeKey)
    draftBinding.acknowledge(
      writeChatDraftCache(draftCacheScopeKey, {
        ...current,
        mentionedModelIds: nextIds,
        modelMultiSelectMode: mentionedModelMultiSelectMode
      })
    )
  }, [
    draftBinding,
    draftCacheScopeKey,
    draftSelection,
    isMentionedModelDraftHydrated,
    mentionedModelMultiSelectMode,
    ordinaryDraftActive,
    useMentionedModelSelector
  ])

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
      runtimeModel || mentionedModels.length > 0 || mentionedModelSelectorValue.length > 0 || originalModels.length > 0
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
  const tRef = useLatest(t)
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
  const disabledProvider = !validationPending
    ? currentSubmittedModels
        .map((candidate) => providers.find((provider) => provider.id === candidate.providerId))
        .find((provider) => provider?.isEnabled === false)
    : undefined
  const hasInheritedEditTargets = isEditingUserMessage && resendModelIds.length > 0
  const disabledProviderReason = disabledProvider
    ? t(hasInheritedEditTargets ? 'error.chat.provider_disabled_locked' : 'error.chat.provider_disabled', {
        provider: getProviderDisplayName(disabledProvider)
      })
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

  const conversationControlsSnapshot = useMemo<ChatConversationControlsSnapshot>(
    () => ({
      scopeKey,
      supportsImageInput,
      mentionedModels,
      mentionedModelSelectorValue,
      lockedMentionedModels,
      submittedMentionedModels,
      mentionedModelMultiSelectMode,
      onModelSelect: chatActions.handleModelSelect,
      onMentionedModelsSelect: chatActions.handleMentionedModelsSelect,
      onMentionedModelMultiSelectModeChange: chatActions.handleMentionedModelMultiSelectModeChange,
      onMentionedModelSelectorRestore: chatActions.handleMentionedModelSelectorRestore
    }),
    [
      chatActions,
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

  const isTurnActive = isPending || awaitingApproval
  const loading = isTurnActive || isSending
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
  const { canAddImageFile, supportedExts, acceptsFile, openAIChatAudio } = useComposerFileCapabilities({
    models: isEditingUserMessage ? lockedMentionedModels : effectiveSubmittedModels,
    fallbackModel: isEditingUserMessage ? (resolvedInheritedModel ?? inheritedModel ?? runtimeModel) : runtimeModel
  })

  const hasTemporaryEdit = Boolean(
    (editingMessage || queuedEditId) &&
    hasChatDraftContent({
      text,
      tokens: draftTokens,
      files,
      knowledgeBaseIds: selectedKnowledgeBases.map((base) => base.id),
      mentionedModelIds: [],
      modelMultiSelectMode: false
    })
  )
  useEffect(() => {
    return hasTemporaryEdit ? composerDraftService.protectEdit(draftCacheKey) : undefined
  }, [draftCacheKey, hasTemporaryEdit])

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

  const hasNewTopicAction = Boolean(onCreateEmptyTopic || onNewTopic)
  const newTopicDisabled = Boolean(onCreateEmptyTopic) && (isAssistantLoading || hasMissingPersistedAssistant)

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
          chatActions.addNewTopic()
        }
      })
    }

    return items
  }, [chatActions, hasNewTopicAction, newTopicDisabled, screenshotEnabled, startScreenshot, t])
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
              onSelect: () => chatActions.addNewTopic()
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
              onSelect: () => void chatActions.handleStartNewContext()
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
      chatActions,
      chatWrite,
      clearContextDisabled,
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
      action: () => void chatActions.handleStartNewContext()
    })
    return items
  }, [chatActions, chatWrite, clearContextDisabled, pinnedToolIds, t])
  useEffect(
    () => toolsRegistry.registerLaunchers('composer-toolbar-settings', [], [customizeFooterAction]),
    [customizeFooterAction, toolsRegistry]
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
    retainEdit: retainFollowupEdit,
    getActiveEditLease: getActiveFollowupEditLease,
    settleRetainedEdit: settleRetainedFollowupEdit,
    paused: followupPaused,
    setPaused: setFollowupPaused
  } = useFollowupQueue({ scopeKey: streamScopeKey, isScopeActive: chatActions.isActiveQueueScope })

  const queuedFollowupModelsDataEnabled = queuedFollowups.some(
    (item) => (item.payload.mentionedModels?.length ?? 0) > 0
  )
  const isQueuedFollowupSteerDisabled = useCallback(
    (item: FollowupQueueItem) => (isPending || awaitingApproval) && item.payload.chatTarget?.mode === 'reserved-branch',
    [awaitingApproval, isPending]
  )
  const { models: allModels } = useModels({ enabled: true }, { fetchEnabled: queuedFollowupModelsDataEnabled })

  useLayoutEffect(() => {
    chatDepsRef.current = {
      acceptsFile,
      actionsRef,
      activeDraftScopeKeyRef,
      allModels,
      areModelsLoading,
      assistant,
      assistantId,
      beginTemporarySubmission,
      canSteer,
      cancelEditing,
      changeMentionedModelMultiSelectMode,
      chatTargetProp,
      chatWrite,
      clearContextDisabled,
      composerMountedRef,
      composerStateStore,
      disabledProvider,
      disabledProviderReason,
      draftBinding,
      draftCacheKey,
      draftCacheScopeKey,
      draftCacheScopeKeyRef,
      editSaveInFlightSessionIdRef,
      editingMessage,
      editingMessageForCurrentTopic,
      editingMessageForCurrentTopicRef,
      editingMessageId,
      editingOriginalFilePartsByTokenIdRef,
      editingReasoning,
      enqueueFollowup,
      fastMode,
      files,
      filesRef,
      getActiveFollowupEditLease,
      hasEffectiveSubmittedModels,
      hasMissingPersistedAssistant,
      hasNonChatModel,
      inFlightDirectSendScopeKeysRef,
      inputHistoryToolsRef,
      isAssistantLoading,
      isInputHistoryActive,
      isMentionedModelDraftHydrated,
      isMentionedModelSelectorLocked,
      isValidationBlockingSend,
      knowledgeBaseIdsRef,
      loading,
      mentionedModelDraftRef,
      mentionedModelMultiSelectModeRef,
      mentionedModelSelectorValueRef,
      mentionedModelsRef,
      missingAssistantMessage,
      missingSelectedModelMessage,
      navigateHistory,
      onCreateEmptyTopic,
      onDraftAssistantChange,
      onNewTopic,
      onSend,
      openAIChatAudio,
      providers,
      queuedEditId,
      queuedEditRef,
      queueModels,
      quotaBlocksSend,
      reasoningDraft,
      reasoningEffort,
      reasoningMutationVersionRef,
      reasoningOverride,
      reconcileTokens,
      releaseEdit,
      resetHistoryIndex,
      resetKnowledgeBaseDraftScope,
      resolveDraftModels,
      restoreKnowledgeBaseSelection,
      restoreMentionedModelSelector,
      retainFollowupEdit,
      runtimeModel,
      runtimeModelPending,
      saveHistory,
      selectAssistantMessage,
      selectMentionedModels,
      selectedAssistantId,
      selectedKnowledgeBasesInScope,
      selectedKnowledgeBasesRef,
      selectedModelForMissingAssistantDefault,
      sendDisabled,
      serviceTier,
      serviceTierMutationVersionRef,
      setDirectSendingScopeKeys,
      setFastMode,
      setFiles,
      setIsMentionedModelDraftHydrated,
      setMentionedModels,
      setModel,
      setQueuedEdit,
      setReasoningOverride,
      setSavingEditingSessionId,
      setSelectedKnowledgeBases,
      setSendingScopeKeys,
      setServiceTierOverride,
      setStartingNewContextScopeKeys,
      setTemporaryDraft,
      settleRetainedFollowupEdit,
      speedControlModel,
      staleEditingMessage: Boolean(staleEditingMessage),
      stopEditing,
      submittedMentionedModels,
      syncKnowledgeBaseIds,
      t,
      temporaryDraft,
      topicId,
      unavailableReasoningEfforts,
      updateAssistantSettings,
      updateTopic,
      useMentionedModelSelector
    }
  }, [
    acceptsFile,
    actionsRef,
    allModels,
    areModelsLoading,
    assistant,
    assistantId,
    beginTemporarySubmission,
    canSteer,
    cancelEditing,
    changeMentionedModelMultiSelectMode,
    chatDepsRef,
    chatTargetProp,
    chatWrite,
    clearContextDisabled,
    composerStateStore,
    disabledProvider,
    disabledProviderReason,
    draftBinding,
    draftCacheKey,
    draftCacheScopeKey,
    draftCacheScopeKeyRef,
    editingMessage,
    editingMessageForCurrentTopic,
    editingMessageForCurrentTopicRef,
    editingMessageId,
    editingReasoning,
    enqueueFollowup,
    fastMode,
    files,
    filesRef,
    getActiveFollowupEditLease,
    hasEffectiveSubmittedModels,
    hasMissingPersistedAssistant,
    hasNonChatModel,
    isAssistantLoading,
    isInputHistoryActive,
    isMentionedModelDraftHydrated,
    isMentionedModelSelectorLocked,
    isValidationBlockingSend,
    knowledgeBaseIdsRef,
    loading,
    mentionedModelMultiSelectModeRef,
    mentionedModelSelectorValueRef,
    mentionedModelsRef,
    missingAssistantMessage,
    missingSelectedModelMessage,
    navigateHistory,
    onCreateEmptyTopic,
    onDraftAssistantChange,
    onNewTopic,
    onSend,
    openAIChatAudio,
    providers,
    queuedEditId,
    queuedEditRef,
    queueModels,
    quotaBlocksSend,
    reasoningDraft,
    reasoningEffort,
    reasoningOverride,
    reconcileTokens,
    releaseEdit,
    resetHistoryIndex,
    resetKnowledgeBaseDraftScope,
    resolveDraftModels,
    restoreKnowledgeBaseSelection,
    restoreMentionedModelSelector,
    retainFollowupEdit,
    runtimeModel,
    runtimeModelPending,
    saveHistory,
    selectAssistantMessage,
    selectMentionedModels,
    selectedAssistantId,
    selectedKnowledgeBasesInScope,
    selectedKnowledgeBasesRef,
    selectedModelForMissingAssistantDefault,
    sendDisabled,
    serviceTier,
    setFiles,
    setMentionedModels,
    setModel,
    setQueuedEdit,
    setSelectedKnowledgeBases,
    setTemporaryDraft,
    settleRetainedFollowupEdit,
    speedControlModel,
    staleEditingMessage,
    stopEditing,
    submittedMentionedModels,
    syncKnowledgeBaseIds,
    t,
    temporaryDraft,
    topicId,
    unavailableReasoningEfforts,
    updateAssistantSettings,
    updateTopic,
    useMentionedModelSelector
  ])

  const applyDraftScopeSwitch = useEffectEvent((nextScopeKey: string) => {
    const prevScopeKey = activeDraftScopeKeyRef.current
    if (prevScopeKey === nextScopeKey) return

    activeDraftScopeKeyRef.current = nextScopeKey

    chatActions.releaseFollowupEdit()
    resetHistoryIndex()
    inputHistoryToolsRef.current = null
    editSaveInFlightSessionIdRef.current = null
    editingOriginalFilePartsByTokenIdRef.current = new Map()
    restoredEditingSessionIdRef.current = null
    setSavingEditingSessionId(null)
    setIsExpanded(false)
    setFastMode(false)

    chatActions.projectDraft(readChatDraftCache(nextScopeKey), { scopeChanged: true })
  })

  useLayoutEffect(() => {
    if (activeDraftScopeKeyRef.current === draftCacheScopeKey) return
    applyDraftScopeSwitch(draftCacheScopeKey)
  }, [draftCacheScopeKey])

  const restoreEditableMessageDraft = useEffectEvent((nextEditingMessage: NonNullable<typeof editingMessage>) => {
    chatActions.releaseFollowupEdit()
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
    setTemporaryDraft({ text: editableDraft.text, tokens: editableDraft.draftTokens })
    setFiles(editableDraft.files)
    setSelectedKnowledgeBases(getEditableKnowledgeBases(editableDraft.draftTokens, selectableKnowledgeBases))
  })

  useLayoutEffect(() => {
    if (!editingMessageForCurrentTopic) {
      restoredEditingSessionIdRef.current = null
      editingOriginalFilePartsByTokenIdRef.current = new Map()
      return
    }
    if (restoredEditingSessionIdRef.current === editingMessageForCurrentTopic.editingSessionId) return
    restoredEditingSessionIdRef.current = editingMessageForCurrentTopic.editingSessionId

    chatActions.exitInputHistoryPreview()
    restoreEditableMessageDraft(editingMessageForCurrentTopic)
  }, [chatActions, editingMessageForCurrentTopic])

  useEffect(() => {
    if (!staleEditingMessage) return
    chatActions.restoreSavedDraft()
    stopEditing()
  }, [chatActions, staleEditingMessage, stopEditing])

  useEffect(() => {
    if (!layerActive) return
    return EventEmitter.on(EVENT_NAMES.FOCUS_CHAT_COMPOSER, (payload) => {
      const topicId = typeof payload === 'object' && payload ? (payload as { topicId?: string }).topicId : undefined
      if (topicId !== streamScopeKey) return
      actionsRef.current.focus('end')
    })
  }, [actionsRef, layerActive, streamScopeKey])

  const imageEditTarget = isInputHistoryActive
    ? 'history'
    : (editingMessageForCurrentTopic?.editingSessionId ?? queuedEditId)
  useLayoutEffect(() => {
    if (!layerActive) return
    let active = true
    const unsubscribe = EventEmitter.on(EVENT_NAMES.ADD_CHAT_COMPOSER_IMAGE_REFERENCE, async (payload: unknown) => {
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
        composerDraftService.afterComposition(draftCacheKey, () => {
          // Temporary edits expire with their editor. Ordinary images still follow their originating topic.
          if (imageEditTarget != null) {
            if (active) setFiles((files) => [...files, attachment])
            return
          }
          const current = readChatDraftCache(draftCacheScopeKey)
          const token = {
            ...fileToComposerToken(attachment),
            index: current.tokens.length,
            textOffset: current.text.length
          }
          const nextDraft = {
            ...current,
            files: [...current.files, attachment],
            tokens: [...current.tokens, token]
          }
          const stored = composerDraftService.appendChatImage(draftCacheKey, nextDraft, attachment.fileTokenSourceId)
          if (active && composerMountedRef.current && activeDraftScopeKeyRef.current === draftCacheScopeKey) {
            draftBinding.acknowledge(stored)
            setFiles(nextDraft.files)
            actionsRef.current.replaceDraft(
              { text: nextDraft.text, tokens: nextDraft.tokens },
              { emitUpdate: false, resetHistory: false }
            )
          }
        })
      } catch (error) {
        logger.error('Failed to add generated image as a composer reference', error as Error)
        toast.error(tRef.current('common.error'))
      }
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [
    actionsRef,
    draftBinding,
    draftCacheKey,
    draftCacheScopeKey,
    imageEditTarget,
    layerActive,
    setFiles,
    streamScopeKey,
    supportsImageInputRef,
    tRef
  ])

  useEffect(() => {
    Object.assign(actionsRef.current, { addNewTopic: chatActions.addNewTopic })
  }, [actionsRef, chatActions])

  useComposerQuoteInsertion(actionsRef, topicId, !editingMessageForCurrentTopic)
  useComposerPrefill(actionsRef, {
    revision: temporaryDraft ?? revision,
    hiddenDraft: queuedEditId ? ordinaryDraft : undefined,
    topicId: streamScopeKey,
    enabled: !editingMessageForCurrentTopic,
    replaceDraft: (nextText) => {
      if (queuedEditId && composerDraftService.read(draftCacheKey) !== revision) return
      chatActions.releaseFollowupEdit()
      chatActions.exitInputHistoryPreview()
      const nextDraft = {
        ...readChatDraftCache(draftCacheScopeKey),
        text: nextText,
        tokens: [],
        files: [],
        knowledgeBaseIds: []
      }
      draftBinding.acknowledge(writeChatDraftCache(draftCacheScopeKey, nextDraft))
      chatActions.projectDraft(nextDraft)
    }
  })

  const isActiveTab = useIsActiveTab()
  useCommandHandler('topic.create', chatActions.handleNewTopicShortcut, { enabled: isActiveTab })
  useCommandHandler('chat.context.toggle_new', () => void chatActions.handleStartNewContext(), {
    enabled: isActiveTab && Boolean(chatWrite) && !clearContextDisabled
  })

  useEffect(() => {
    if (!shouldReleaseQueuedEdit(queuedFollowups)) return
    setQueuedEdit(null)
    chatActions.exitInputHistoryPreview()
    chatActions.projectDraft(readChatDraftCache(draftCacheScopeKey))
  }, [chatActions, draftCacheScopeKey, queuedFollowups, setQueuedEdit, shouldReleaseQueuedEdit])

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
            onReasoningEffortChange: chatActions.handleReasoningEffortChange,
            onReasoningSummaryChange: chatActions.handleReasoningSummaryChange,
            onServiceTierChange: chatActions.handleServiceTierChange,
            onFastModeChange: setFastMode
          }
        : undefined,
    [
      assistant?.settings.reasoning_summary,
      chatActions,
      fastMode,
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
          onModelSelect={chatActions.handleModelSelect}
          onMentionedModelsSelect={chatActions.handleMentionedModelsSelect}
          onMentionedModelMultiSelectModeChange={chatActions.handleMentionedModelMultiSelectModeChange}
          onMentionedModelSelectorRestore={chatActions.handleMentionedModelSelectorRestore}
        />
        <ChatComposerContextUsage usage={contextUsage} />
        <ComposerDictationButton inputAdapter={inputAdapter} />
      </>
    ),
    [
      chatActions,
      contextUsage,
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
    onAssistantChange: chatActions.handleAssistantChange,
    onModelSelect: chatActions.handleModelSelect,
    onMentionedModelsSelect: chatActions.handleMentionedModelsSelect,
    onMentionedModelMultiSelectModeChange: chatActions.handleMentionedModelMultiSelectModeChange,
    onMentionedModelSelectorRestore: chatActions.handleMentionedModelSelectorRestore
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
          if (item && !chatActions.canSubmitPayload(item.payload)) {
            const blockedProvider = chatActions.getBlockedDisabledProviderForPayload(item.payload)
            if (blockedProvider) {
              toast.error(t('error.chat.provider_disabled', { provider: getProviderDisplayName(blockedProvider) }))
            }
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
            buildPayload: chatActions.buildQueuedPayload,
            hasFiles: files.length > 0,
            restore: chatActions.restoreFollowupDraft
          })
        }}
        onRemove={removeFollowup}
        onReorder={reorderFollowups}
        isSteerDisabled={isQueuedFollowupSteerDisabled}
      />
    ) : undefined

  const disabledProviderNotice =
    disabledProvider && disabledProviderReason && editingMessageForCurrentTopic?.message.role !== 'assistant' ? (
      <div
        role="status"
        className="mx-2 mb-1.5 flex items-center gap-2 rounded-xl border border-border bg-background p-1.5 pl-3">
        <span className="flex-1 text-xs">{disabledProviderReason}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => openSettingsTab(`/settings/provider?id=${encodeURIComponent(disabledProvider.id)}`)}>
          {t('code.open_provider_settings')}
        </Button>
      </div>
    ) : null

  const codexSignInNotice =
    !disabledProvider && codexSignInRequired ? (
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
    queuedEdit?.status === 'submitting' ||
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
          onTextChange={(value) => chatActions.handleDocumentChange({ text: value, tokens: draftTokens })}
          onDraftChange={chatActions.handleDocumentChange}
          onCompositionChange={draftBinding.onCompositionChange}
          tokens={tokens}
          draftTokens={draftTokens}
          editingFollowup={queuedFollowups.some((item) => item.editing)}
          managedTokenKinds={
            isKnowledgeBaseDraftHydrated ? CHAT_MANAGED_TOKEN_KINDS : CHAT_MANAGED_TOKEN_KINDS_BEFORE_KNOWLEDGE_RESTORE
          }
          onTokensChange={chatActions.handleTokensChange}
          suggestionSources={entityReferenceSources}
          resolveKnowledgeBaseMarker={resolveKnowledgeBaseMarker}
          placeholder={searching ? t('chat.input.translating') : placeholderText}
          sendMessageShortcut={sendMessageShortcut}
          sendDisabled={
            isSaveDisabled ||
            (quotaBlocksSend && !editingMessageForCurrentTopic) ||
            isValidationBlockingSend ||
            ((hasNonChatModel || Boolean(disabledProvider)) &&
              editingMessageForCurrentTopic?.message.role !== 'assistant')
          }
          sendBlockedReason={
            (editingMessageForCurrentTopic?.message.role !== 'assistant'
              ? (nonChatReason ?? disabledProviderReason)
              : undefined) ??
            (isValidationBlockingSend || isSavingEdit || isDirectSending || sendDisabled || hasPendingReference
              ? t('common.loading')
              : (missingAssistantMessage ?? missingModelMessage ?? missingSelectedModelMessage))
          }
          // Submission can resolve before the stream status arrives; only an active turn is pausable.
          isLoading={isTurnActive}
          onSendDraft={chatActions.handleSendDraft}
          editingState={
            editingMessageForCurrentTopic
              ? {
                  saveDisabled: isSaveDisabled,
                  messageId: editingMessageForCurrentTopic.message.id,
                  highlightKey: editingMessageForCurrentTopic.editingSessionId,
                  onLocate: chatActions.handleLocateEditingMessage,
                  onCancel: chatActions.handleCancelEditing,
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
                    editingMessageForCurrentTopic.message.role === 'assistant'
                      ? undefined
                      : chatActions.handleSaveEditedMessage
                }
              : undefined
          }
          onPause={chatActions.onPause}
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
                onSelectSubscriptionModel={chatActions.selectSubscriptionModel}
              />
              {followupsDock}
              {disabledProviderNotice}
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
          onActionsChange={chatActions.handleSurfaceActionsChange}
          isInputHistoryActive={isInputHistoryActive}
          onInputHistoryNavigate={chatActions.handleInputHistoryNavigate}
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
