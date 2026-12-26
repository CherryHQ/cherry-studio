import type { Context, ReactNode } from 'react'
import { createContext, use, useCallback, useMemo, useRef, useSyncExternalStore } from 'react'

import { useLatest } from '@renderer/hooks/useLatest'
import { useStableStringArray } from '@renderer/hooks/useStableStringArray'
import {
  buildCitationPartsRegistry,
  type CitationPartsRegistry,
  EMPTY_CITATION_PARTS_REGISTRY,
  getPriorCitationParts
} from '@renderer/utils/message/citations'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

import { PartsProvider } from './blocks/MessagePartsContext'
import { SubagentStatusProvider } from './blocks/SubagentStatusContext'
import {
  defaultMessageRenderConfig,
  type MessageListActions,
  type MessageListItem,
  type MessageListMeta,
  type MessageListProviderValue,
  type MessageListSelectionState,
  type MessageListState,
  type MessageRenderConfig,
  type MessageTurnDiffStore,
  type MessageTurnDiffSummary
} from './types'

/**
 * Context layering for the message list (PR 2 split):
 *
 * - `MessageListDataContext`  — slow-moving list metadata (topic, sizing,
 *   navigation flags). Does NOT carry the messages array; that lives in
 *   `MessageListMessagesContext` below so a streaming chunk does not invalidate
 *   subscribers that only care about, say, `estimateSize`.
 * - `MessageListMessagesContext` — the messages array itself. Streaming chunks
 *   land here.
 * - `MessageListUiStaticContext` — preference-driven static config (menuConfig,
 *   translationLanguages). Changes when the user flips a
 *   setting.
 * - `MessageListUiSelectorsContext` — per-message getter functions
 *   (getMessageUiState, getMessageSiblings,
 *   isMessageTranslating, getFileView, isToolAutoApproved, getTranslationLanguageLabel). Reference
 *   changes when the underlying selectors are rebuilt (rare in practice).
 * - `MessageListActivityContext` — stable keyed activity store and legacy getter.
 *   Message frames subscribe only to their own message id.
 *
 * Existing consumers continue to use the merged `useMessageListUi()` /
 * `useMessageListData()` for back-compat; high-frequency consumers
 * (MessageGroup, MessageFrame) should switch to the narrow split hooks to
 * shed unnecessary re-renders.
 */

type MessageListDataValue = Pick<
  MessageListState,
  | 'topic'
  | 'beforeList'
  | 'afterMessages'
  | 'messageHead'
  | 'messageTail'
  | 'messageFooters'
  | 'activeTurnStatus'
  | 'isInitialLoading'
  | 'isMessagesStale'
  | 'hasOlder'
  | 'messageNavigation'
  | 'estimateSize'
  | 'overscan'
  | 'loadOlderDelayMs'
  | 'loadingResetDelayMs'
  | 'listKey'
  | 'streamingLayers'
>

type MessageListMessagesValue = MessageListItem[]

type MessageListUiStaticValue = Pick<
  MessageListState,
  'menuConfig' | 'translationLanguages' | 'translationLanguagesStatus'
>

type MessageListUiSelectorsValue = Pick<
  MessageListState,
  | 'getMessageUiState'
  | 'getMessageSiblings'
  | 'isMessageTranslating'
  | 'getFileView'
  | 'isToolAutoApproved'
  | 'getTranslationLanguageLabel'
>

type MessageListActivityValue = Pick<MessageListState, 'getMessageActivityState' | 'messageActivityStore'>

type MessageListUiValue = MessageListUiStaticValue &
  MessageListUiSelectorsValue &
  Pick<MessageListActivityValue, 'getMessageActivityState'>
type MessageListDataLegacyValue = MessageListDataValue & { messages: MessageListItem[] }

const MessageListTopicIdContext = createContext<string | undefined>(undefined)
const MessageListToolFlowActiveContext = createContext<((toolCallId: string) => boolean) | undefined>(undefined)
const MessageListDataContext = createContext<MessageListDataValue | null>(null)
const MessageListMessagesContext = createContext<MessageListMessagesValue | null>(null)
type MessageFileActions = Pick<
  MessageListActions,
  'resolvePath' | 'openArtifactFile' | 'openPath' | 'isDirectory' | 'notifyError' | 'notifySuccess'
>
const MessageFileActionsContext = createContext<MessageFileActions | undefined>(undefined)
type MarkdownActions = MessageFileActions &
  Pick<
    MessageListActions,
    'openExternalUrl' | 'copyRichContent' | 'exportTableAsExcel' | 'saveCodeBlock' | 'navigateToRoute'
  >
const MarkdownActionsContext = createContext<MarkdownActions | undefined>(undefined)
const actionKeys = {
  tool: [
    'addGeneratedImageToComposer',
    'copyText',
    'isAgentToolFlowActive',
    'isDirectory',
    'navigateToRoute',
    'notifyError',
    'notifySuccess',
    'openAgentToolFlow',
    'openArtifactFile',
    'openDiagnosticReport',
    'openDiffReview',
    'openExternalUrl',
    'openMcpApp',
    'openFile',
    'previewFile',
    'previewInputFile',
    'openPath',
    'resolvePath',
    'sendMessage',
    'subscribeToolProgress'
  ],
  frame: [
    'bindMessageRuntime',
    'canEditMessage',
    'editMessage',
    'editUnsentMessage',
    'messagePermissions',
    'navigateToRoute',
    'openFile',
    'previewFile',
    'previewInputFile',
    'resendUnsentMessage',
    'selectMessage',
    'startEditing',
    'startNewContext',
    'openUserProfile',
    'toggleAuthorProfile'
  ],
  group: [
    'bindMessageGroupRuntime',
    'setActiveBranch',
    'updateMessageUiState',
    'openBrowserUrl',
    'deleteMessageGroupWithConfirm',
    'getMessageDeleteAvailability',
    'notifyError',
    'notifyInfo',
    'regenerateMessage',
    'regenerateMessageUsingModel',
    'updateRenderConfig'
  ],
  menu: [
    'abortMessageTranslation',
    'canDeleteMessage',
    'canEditMessage',
    'copyBranchToNewTopic',
    'copyImage',
    'copyRichContent',
    'copyText',
    'deleteMessage',
    'editLabel',
    'editMessage',
    'exportMessageAsMarkdown',
    'exportToJoplin',
    'exportToNotes',
    'exportToNotion',
    'exportToObsidian',
    'exportToSiyuan',
    'exportToWord',
    'exportToYuque',
    'forkSession',
    'getMessageDeleteAvailability',
    'messagePermissions',
    'notifyError',
    'notifySuccess',
    'notifyWarning',
    'regenerateMessage',
    'removeMessageTranslation',
    'renderRegenerateModelPicker',
    'requestTranslationLanguages',
    'retryTranslationLanguages',
    'saveImage',
    'saveTextFile',
    'saveToKnowledge',
    'setActiveBranch',
    'startMessageBranch',
    'toggleMultiSelectMode',
    'translateMessage'
  ]
} as const satisfies Record<string, readonly (keyof MessageListActions)[]>

const ToolActionsContext = createContext<MessageListActions | null>(null)
const FrameActionsContext = createContext<MessageListActions | null>(null)
const GroupActionsContext = createContext<MessageListActions | null>(null)
const MenuActionsContext = createContext<MessageListActions | null>(null)
const actionContexts = {
  tool: ToolActionsContext,
  frame: FrameActionsContext,
  group: GroupActionsContext,
  menu: MenuActionsContext
}

type ActionScope = keyof typeof actionKeys
type ScopedActions<S extends ActionScope> = Pick<MessageListActions, (typeof actionKeys)[S][number]>

function useScopedActions(actions: MessageListActions, scope: ActionScope) {
  const keys = actionKeys[scope]
  const previous = useRef<MessageListActions | null>(null)
  const cached = previous.current
  if (cached && keys.every((key) => cached[key] === actions[key])) return cached
  const selected = Object.fromEntries(keys.map((key) => [key, actions[key]]))
  previous.current = selected
  return selected
}

function ActionScopes({
  actions: source,
  topicId,
  children
}: {
  actions: MessageListActions
  topicId: string
  children: ReactNode
}) {
  // Selection and settings setters may change independently of the capabilities they expose.
  const owner = useMemo(() => ({ topicId }), [topicId])
  const latest = useLatest({ owner, source })
  const commands = useMemo(() => {
    const current = () => (latest.current.owner === owner ? latest.current.source : undefined)
    return {
      toggleMultiSelectMode: (enabled) => current()?.toggleMultiSelectMode?.(enabled),
      selectMessage: (id, selected) => current()?.selectMessage?.(id, selected),
      updateRenderConfig: (updates) => current()?.updateRenderConfig?.(updates)
    } satisfies MessageListActions
  }, [latest, owner])
  const actions = {
    ...source,
    toggleMultiSelectMode: source.toggleMultiSelectMode && commands.toggleMultiSelectMode,
    selectMessage: source.selectMessage && commands.selectMessage,
    updateRenderConfig: source.updateRenderConfig && commands.updateRenderConfig
  }
  const tool = useScopedActions(actions, 'tool')
  const menu = useScopedActions(actions, 'menu')
  const frame = useScopedActions(actions, 'frame')
  const group = useScopedActions(actions, 'group')
  return (
    <ToolActionsContext value={tool}>
      <MenuActionsContext value={menu}>
        <FrameActionsContext value={frame}>
          <GroupActionsContext value={group}>{children}</GroupActionsContext>
        </FrameActionsContext>
      </MenuActionsContext>
    </ToolActionsContext>
  )
}

const MessageListActionsContext = createContext<MessageListActions | null>(null)
const MessageListMetaContext = createContext<MessageListMeta | null>(null)
const MessageListRenderConfigContext = createContext<MessageRenderConfig | null>(null)
const MessageListSelectionContext = createContext<MessageListSelectionState | undefined | null>(null)
const MessageListUiStaticContext = createContext<MessageListUiStaticValue | null>(null)
const MessageListUiSelectorsContext = createContext<MessageListUiSelectorsValue | null>(null)
const MessageListActivityContext = createContext<MessageListActivityValue | null>(null)
const MessageListEditingContext = createContext<string | null>(null)
const MessageListCitationRegistryContext = createContext<CitationPartsRegistry | null>(null)
const MessageListTurnDiffStoreContext = createContext<MessageTurnDiffStore | undefined>(undefined)

const noopTurnDiffSubscribe = () => () => {}
const emptyTurnDiffSnapshot = () => undefined

/**
 * Cross-turn citation registry. Keyed on the stable id order and the history
 * parts layer (never the streaming overlay), so a streaming chunk does not
 * rebuild it; `previous` keeps the identity when nothing citable changed.
 */
function useCitationPartsRegistry(state: MessageListState, messageIds: readonly string[]): CitationPartsRegistry {
  const partsSource = state.streamingLayers?.historyPartsByMessageId ?? state.partsByMessageId
  const previousRef = useRef(EMPTY_CITATION_PARTS_REGISTRY)
  return useMemo(() => {
    const next = buildCitationPartsRegistry(messageIds, partsSource, previousRef.current)
    previousRef.current = next
    return next
  }, [messageIds, partsSource])
}

export const MessageListProvider = ({
  value,
  taskRows,
  taskTarget,
  children
}: {
  value: MessageListProviderValue
  taskRows?: MessagePartRows
  taskTarget?: ProjectionTarget
  children: ReactNode
}) => {
  const { state, actions, meta } = value
  const { resolvePath, openArtifactFile, openPath, isDirectory, notifyError, notifySuccess } = actions
  const fileActions = useMemo<MessageFileActions>(
    () => ({ resolvePath, openArtifactFile, openPath, isDirectory, notifyError, notifySuccess }),
    [resolvePath, openArtifactFile, openPath, isDirectory, notifyError, notifySuccess]
  )
  const { openExternalUrl, copyRichContent, exportTableAsExcel, saveCodeBlock, navigateToRoute } = actions
  const markdownActions = useMemo<MarkdownActions>(
    () => ({ ...fileActions, openExternalUrl, copyRichContent, exportTableAsExcel, saveCodeBlock, navigateToRoute }),
    [fileActions, openExternalUrl, copyRichContent, exportTableAsExcel, saveCodeBlock, navigateToRoute]
  )
  const defaultTarget = useMemo(() => ({ kind: 'topic' as const, topicId: state.topic.id }), [state.topic.id])
  const messageIds = useStableStringArray(useMemo(() => state.messages.map((message) => message.id), [state.messages]))
  const citationRegistry = useCitationPartsRegistry(state, messageIds)

  const data = useMemo<MessageListDataValue>(
    () => ({
      topic: state.topic,
      beforeList: state.beforeList,
      afterMessages: state.afterMessages,
      messageHead: state.messageHead,
      messageTail: state.messageTail,
      messageFooters: state.messageFooters,
      activeTurnStatus: state.activeTurnStatus,
      isInitialLoading: state.isInitialLoading,
      isMessagesStale: state.isMessagesStale,
      hasOlder: state.hasOlder,
      messageNavigation: state.messageNavigation,
      estimateSize: state.estimateSize,
      overscan: state.overscan,
      loadOlderDelayMs: state.loadOlderDelayMs,
      loadingResetDelayMs: state.loadingResetDelayMs,
      listKey: state.listKey,
      streamingLayers: state.streamingLayers
    }),
    [
      state.topic,
      state.beforeList,
      state.afterMessages,
      state.messageHead,
      state.messageTail,
      state.messageFooters,
      state.activeTurnStatus,
      state.isInitialLoading,
      state.isMessagesStale,
      state.hasOlder,
      state.messageNavigation,
      state.estimateSize,
      state.overscan,
      state.loadOlderDelayMs,
      state.loadingResetDelayMs,
      state.listKey,
      state.streamingLayers
    ]
  )

  const uiStatic = useMemo<MessageListUiStaticValue>(
    () => ({
      menuConfig: state.menuConfig,
      translationLanguages: state.translationLanguages,
      translationLanguagesStatus: state.translationLanguagesStatus
    }),
    [state.menuConfig, state.translationLanguages, state.translationLanguagesStatus]
  )

  const uiSelectors = useMemo<MessageListUiSelectorsValue>(
    () => ({
      getMessageUiState: state.getMessageUiState,
      getMessageSiblings: state.getMessageSiblings,
      isMessageTranslating: state.isMessageTranslating,
      getFileView: state.getFileView,
      isToolAutoApproved: state.isToolAutoApproved,
      getTranslationLanguageLabel: state.getTranslationLanguageLabel
    }),
    [
      state.getMessageUiState,
      state.getMessageSiblings,
      state.isMessageTranslating,
      state.getFileView,
      state.isToolAutoApproved,
      state.getTranslationLanguageLabel
    ]
  )

  const activity = useMemo<MessageListActivityValue>(
    () => ({
      getMessageActivityState: state.getMessageActivityState,
      messageActivityStore: state.messageActivityStore
    }),
    [state.getMessageActivityState, state.messageActivityStore]
  )

  return (
    <MessageListTopicIdContext value={state.topic.id}>
      <MessageListToolFlowActiveContext value={state.isAgentToolFlowActive ?? actions.isAgentToolFlowActive}>
        <MessageListDataContext value={data}>
          <MessageListMessagesContext value={state.messages}>
            <SubagentStatusProvider
              messageIds={messageIds}
              rows={taskRows ?? state.partsByMessageId}
              target={taskTarget ?? defaultTarget}>
              <PartsProvider value={state.partsByMessageId}>
                <MessageListCitationRegistryContext value={citationRegistry}>
                  <MessageListActionsContext value={actions}>
                    <MessageListMetaContext value={meta}>
                      <MessageListRenderConfigContext value={state.renderConfig}>
                        <MessageListSelectionContext value={state.selection}>
                          <MessageListUiStaticContext value={uiStatic}>
                            <MessageListUiSelectorsContext value={uiSelectors}>
                              <MessageListActivityContext value={activity}>
                                <MessageListTurnDiffStoreContext value={state.turnDiffStore}>
                                  <MessageListEditingContext value={state.editingMessageId ?? null}>
                                    <MessageFileActionsContext value={fileActions}>
                                      <MarkdownActionsContext value={markdownActions}>
                                        <ActionScopes actions={actions} topicId={state.topic.id}>
                                          {children}
                                        </ActionScopes>
                                      </MarkdownActionsContext>
                                    </MessageFileActionsContext>
                                  </MessageListEditingContext>
                                </MessageListTurnDiffStoreContext>
                              </MessageListActivityContext>
                            </MessageListUiSelectorsContext>
                          </MessageListUiStaticContext>
                        </MessageListSelectionContext>
                      </MessageListRenderConfigContext>
                    </MessageListMetaContext>
                  </MessageListActionsContext>
                </MessageListCitationRegistryContext>
              </PartsProvider>
            </SubagentStatusProvider>
          </MessageListMessagesContext>
        </MessageListDataContext>
      </MessageListToolFlowActiveContext>
    </MessageListTopicIdContext>
  )
}

const useRequiredContext = <T,>(context: Context<T | null>, name: string): T => {
  const value = use(context)
  if (value === null) {
    throw new Error(`${name} must be used within MessageListProvider`)
  }
  return value
}

export const useOptionalMarkdownActions = () => use(MarkdownActionsContext)
export const useOptionalMessageFileActions = () => use(MessageFileActionsContext)

export function useOptionalMessageListActions(): MessageListActions | undefined
export function useOptionalMessageListActions<S extends ActionScope>(scope: S): ScopedActions<S> | undefined
export function useOptionalMessageListActions(scope?: ActionScope) {
  return use(scope ? actionContexts[scope] : MessageListActionsContext) ?? undefined
}

/** Topic id of the surrounding message list; undefined in embeds without one. */
export const useOptionalMessageListTopicId = (): string | undefined => {
  return use(MessageListTopicIdContext)
}

/** Narrow active-flow selector for subagent rows; undefined outside a provider. */
export const useOptionalIsAgentToolFlowActive = (): ((toolCallId: string) => boolean) | undefined => {
  return use(MessageListToolFlowActiveContext)
}

export const useOptionalMessageListUiSelectors = (): MessageListUiSelectorsValue | undefined => {
  return use(MessageListUiSelectorsContext) ?? undefined
}

/**
 * Back-compat hook: returns the merged static + selectors UI value. Subscribes
 * to BOTH underlying contexts, so it re-renders on either update — fine for
 * low-frequency consumers (settings dropdowns, tools menubars). High-frequency
 * consumers should switch to `useMessageListUiSelectors()` or
 * `useMessageListUiStatic()`.
 */
export const useOptionalMessageListUi = (): MessageListUiValue | undefined => {
  const stat = use(MessageListUiStaticContext)
  const sel = use(MessageListUiSelectorsContext)
  const activity = use(MessageListActivityContext)
  return useMemo<MessageListUiValue | undefined>(() => {
    if (stat === null || sel === null || activity === null) return undefined
    return { ...stat, ...sel, getMessageActivityState: activity.getMessageActivityState }
  }, [activity, stat, sel])
}

export const useMessageListUiStatic = (): MessageListUiStaticValue => {
  return useRequiredContext(MessageListUiStaticContext, 'useMessageListUiStatic')
}

export const useMessageListUiSelectors = (): MessageListUiSelectorsValue => {
  return useRequiredContext(MessageListUiSelectorsContext, 'useMessageListUiSelectors')
}

const INACTIVE_MESSAGE_ACTIVITY_STATE = Object.freeze({
  isProcessing: false,
  isStreamTarget: false,
  isApprovalAnchor: false,
  isActiveTurnProcessing: false,
  isStreamLive: false
})

export const useMessageListItemActivityState = (message: MessageListItem) => {
  const activity = useRequiredContext(MessageListActivityContext, 'useMessageListItemActivityState')
  const store = activity.messageActivityStore
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(message, listener) ?? (() => {}),
    [message, store]
  )
  const getSnapshot = useCallback(
    () => store?.getSnapshot(message) ?? INACTIVE_MESSAGE_ACTIVITY_STATE,
    [message, store]
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return store ? snapshot : (activity.getMessageActivityState?.(message) ?? INACTIVE_MESSAGE_ACTIVITY_STATE)
}

/** Optional variant for components that may render outside MessageListActivityContext in tests/embeds. */
export const useOptionalMessageListItemActivityState = (message: MessageListItem) => {
  const activity = use(MessageListActivityContext)
  const store = activity?.messageActivityStore
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(message, listener) ?? (() => {}),
    [message, store]
  )
  const getSnapshot = useCallback(
    () => store?.getSnapshot(message) ?? INACTIVE_MESSAGE_ACTIVITY_STATE,
    [message, store]
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  if (!activity) return INACTIVE_MESSAGE_ACTIVITY_STATE
  return store ? snapshot : (activity.getMessageActivityState?.(message) ?? INACTIVE_MESSAGE_ACTIVITY_STATE)
}

export const useAnyMessageListItemProcessing = (messages: readonly MessageListItem[]) => {
  return useAnyProcessing(useRequiredContext(MessageListActivityContext, 'useAnyMessageListItemProcessing'), messages)
}

const NO_MESSAGES: readonly MessageListItem[] = []

/** Whether a reply in the surrounding list is still generating; false in embeds without a list. */
export const useOptionalMessageListGenerating = (): boolean => {
  return useAnyProcessing(use(MessageListActivityContext), use(MessageListMessagesContext) ?? NO_MESSAGES)
}

function useAnyProcessing(activity: MessageListActivityValue | null, messages: readonly MessageListItem[]) {
  const store = activity?.messageActivityStore
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store) return () => {}
      const unsubscribes = messages.map((message) => store.subscribe(message, listener))
      return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
    },
    [messages, store]
  )
  const getSnapshot = useCallback(
    () =>
      messages.some((message) => {
        const state = store?.getSnapshot(message) ?? activity?.getMessageActivityState?.(message)
        return state?.isProcessing ?? message.status === 'pending'
      }),
    [activity, messages, store]
  )

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Back-compat: returns the legacy combined shape ({ topic, messages, ... }).
 * Subscribes to both Data and Messages contexts. New code should use
 * `useMessageListMessages()` for the array slice and `useMessageListData()`
 * (which now excludes messages) for the metadata slice.
 */
export const useMessageListData = (): MessageListDataLegacyValue => {
  const data = useRequiredContext(MessageListDataContext, 'useMessageListData')
  const messages = useRequiredContext(MessageListMessagesContext, 'useMessageListData')
  return useMemo(() => ({ ...data, messages }), [data, messages])
}

export const useMessageListMessages = (): MessageListItem[] => {
  return useRequiredContext(MessageListMessagesContext, 'useMessageListMessages')
}

/**
 * Optional renderer for the active turn's processing status (e.g. agent api-retry). Reads the Data
 * context narrowly, so it only re-renders when list metadata changes — not on every stream chunk.
 * Returns null when unset (regular chat) or when used outside a provider.
 */
export const useMessageListActiveTurnStatus = (): ((placeholder: ReactNode) => ReactNode) | null => {
  return use(MessageListDataContext)?.activeTurnStatus ?? null
}

export function useMessageListActions(): MessageListActions
export function useMessageListActions<S extends ActionScope>(scope: S): ScopedActions<S>
export function useMessageListActions(scope?: ActionScope) {
  return useRequiredContext(scope ? actionContexts[scope] : MessageListActionsContext, 'useMessageListActions')
}

export function useMessageItemActions<S extends 'frame' | 'menu'>(
  scope: S,
  message: MessageListItem
): ScopedActions<S> {
  const actions = useRequiredContext(actionContexts[scope], 'useMessageItemActions')
  const store = actions.messagePermissions
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(message, listener) : () => {}),
    [message, store]
  )
  const getSnapshot = useCallback(() => store?.getSnapshot(message), [message, store])
  const permission = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return useMemo(() => {
    if (permission === undefined) return actions
    // Refresh the memoized menu and fork binding only when this row's permission changes.
    if (actions.forkSession) return { ...actions, forkSession: { ...actions.forkSession } }
    return { ...actions }
  }, [actions, permission])
}

export const useMessageListMeta = (): MessageListMeta => {
  return useRequiredContext(MessageListMetaContext, 'useMessageListMeta')
}

export const useOptionalMessageListMeta = (): MessageListMeta | null => use(MessageListMetaContext)

export const useMessageRenderConfig = (): MessageRenderConfig => {
  return useRequiredContext(MessageListRenderConfigContext, 'useMessageRenderConfig')
}

export const useOptionalMessageRenderConfig = (): MessageRenderConfig => {
  return use(MessageListRenderConfigContext) ?? defaultMessageRenderConfig
}

export const useMessageListSelection = (): MessageListSelectionState | undefined => {
  const value = use(MessageListSelectionContext)
  if (value === null) {
    throw new Error('useMessageListSelection must be used within MessageListProvider')
  }
  return value
}

/** Id of the message currently being edited (null when none). Non-throwing: "not editing"
 * is a valid state, so embeds that never set it simply get null. */
export const useMessageListEditingId = (): string | null => use(MessageListEditingContext)

/** Citable tool parts of every message before `messageId` in list order; empty outside a provider. */
export const useMessagePriorCitationParts = (messageId: string): readonly CherryMessagePart[] => {
  const registry = use(MessageListCitationRegistryContext) ?? EMPTY_CITATION_PARTS_REGISTRY
  return useMemo(() => getPriorCitationParts(registry, messageId), [registry, messageId])
}

export const useOptionalMessageTurnDiffStore = (): MessageTurnDiffStore | undefined =>
  use(MessageListTurnDiffStoreContext)

export const useMessageTurnDiff = (messageId?: string): MessageTurnDiffSummary | undefined => {
  const store = use(MessageListTurnDiffStoreContext)
  const subscribe = useCallback(
    (listener: () => void) => (store && messageId ? store.subscribe(messageId, listener) : noopTurnDiffSubscribe()),
    [messageId, store]
  )
  const getSnapshot = useCallback(
    () => (store && messageId ? store.getSnapshot(messageId) : emptyTurnDiffSnapshot()),
    [messageId, store]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Back-compat hook: merged static + selectors UI value. Required variant
 * (throws when missing); the optional variant is `useOptionalMessageListUi`.
 * Prefer the split hooks for high-frequency consumers.
 */
export const useMessageListUi = (): MessageListUiValue => {
  const stat = useRequiredContext(MessageListUiStaticContext, 'useMessageListUi')
  const sel = useRequiredContext(MessageListUiSelectorsContext, 'useMessageListUi')
  const activity = useRequiredContext(MessageListActivityContext, 'useMessageListUi')
  return useMemo(
    () => ({ ...stat, ...sel, getMessageActivityState: activity.getMessageActivityState }),
    [activity, stat, sel]
  )
}
