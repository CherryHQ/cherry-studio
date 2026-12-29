import { isToolUIPart } from 'ai'
import { type ReactNode, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { dataApiService } from '@data/DataApiService'
import { isHiddenPart } from '@renderer/components/chat/messages/blocks/messagePartLayouts'
import { useMessageAuthorAvatarSources } from '@renderer/components/chat/messages/hooks/useMessageAuthorAvatarSources'
import { useMessageListAdapterCapabilities } from '@renderer/components/chat/messages/hooks/useMessageListAdapterCapabilities'
import {
  pickMessageHeaderActions,
  pickMessageLeafActions,
  pickMessageLeafState
} from '@renderer/components/chat/messages/messageListProviderBuilder'
import { isAskUserQuestionToolName } from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
import { hasPartParentToolCallId } from '@renderer/components/chat/messages/tools/toolParentMetadata'
import {
  DEFAULT_MESSAGE_LIST_CONFIG,
  type MessageGroupRuntime,
  type MessageListActions,
  type MessageListItem,
  type MessageListMeta,
  type MessageListProviderValue,
  type MessageListRuntime,
  type MessageListSelectAllPagination,
  type MessageListState,
  type MessageRuntime,
  type MessageStreamingLayers,
  type MessageTurnDiffStore,
  type MessageUserProfile
} from '@renderer/components/chat/messages/types'
import { dispatchLocateMessage } from '@renderer/components/chat/messages/utils/dispatchLocateMessage'
import { bindCaptureMessageImageRuntime } from '@renderer/components/chat/messages/utils/messageImageRuntimeActions'
import { getMessageListItemModel, toMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { useProfilePaneToggle } from '@renderer/components/chat/panes/profile'
import type { DiagnosticReportConfig } from '@renderer/components/ErrorDetailModal'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { useAgentSessionCompaction } from '@renderer/hooks/agent/useAgentSessionCompaction'
import { useWorkspaceEnvironmentCatalog } from '@renderer/hooks/useWorkspaceEnvironmentCatalog'
import { ipcApi } from '@renderer/ipc'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import type { ExportMessagesToObsidian } from '@renderer/types/messageExport'
import type { Topic } from '@renderer/types/topic'
import { formatErrorMessage } from '@renderer/utils/error'
import { expandHomeRelativePath } from '@renderer/utils/filePath'
import { PartOverrides, type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { extractAgentSessionId } from '@shared/ai/agentSessionTopic'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AgentSessionHistoryActions } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { stripContextHandoffPart } from '@shared/data/types/uiParts'
import { agentSessionForkFailureReason } from '@shared/ipc/errors/ai'
import type { DoctorSubjectRef } from '@shared/types/doctor'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import type { ForkSource } from '../contributions/forkSession'
import { useForkTargets } from '../contributions/forkTargets'
import { SessionChangesContext, useChangedTurnIds } from '../diff/useSessionChanges'
import { AgentCompactionRecoveryActions } from './AgentCompactionRecoveryActions'
import { AgentErrorUpgrade } from './AgentErrorUpgrade'
import AgentSessionApiRetryStatus from './AgentSessionApiRetryStatus'
import { agentSessionForkAvailability, agentSessionForkReasonLabel } from './agentSessionFork'
import {
  consumePendingAgentSessionImageActions,
  rejectPendingAgentSessionImageActions,
  settleAgentSessionImageActionRequest
} from './agentSessionImageActionBus'
import AgentSessionLocalModelStatus from './AgentSessionLocalModelStatus'
import type { AgentTimelineRow } from './agentTimeline'
import { useAgentTimeline } from './useAgentTimeline'

const exportToObsidian: ExportMessagesToObsidian = async (title, messages) => {
  const { default: popup } = await import('@renderer/components/ObsidianExportPopup')
  return popup.show({ title, messages, processingMethod: '1' })
}

// WorkBuddy stores generated mode and clock reminders separately from the user's query.
const workBuddyReminder =
  /^(?:\s*(?:<system-reminder data-role="user-context">\s*<craft_mode>[^<]*<\/craft_mode>|<system-reminder data-role="additional-data">\s*<current_time>[^<]*<\/current_time>)\s*<\/system-reminder>)+\s*$/

// Agent recovery (#20174): user AND assistant rows are deletable so a single
// poisoned tool result can be removed and the session retried. System/setup
// rows stay protected, as do timeline marker/interrupted placeholders which
// have no durable message of their own. Main owns the final eligibility: a
// natively bound row (Pi Durable/Claude Code input binding) must stay until
// fork-from-before provides a verified clean checkpoint, so the renderer hides
// Delete unless historyActions.delete is explicitly null.
const canDeleteMessageByRole = (message: MessageListItem): boolean => {
  if (message.presentation === 'marker' || message.presentation === 'interrupted') return false
  return message.role === 'user' || message.role === 'assistant'
}

type HistoryActions = Readonly<Record<string, AgentSessionHistoryActions | undefined>>

class AgentMessagePermissions {
  constructor(private readonly topicId: string) {}

  private history?: HistoryActions
  private busy = false
  private listeners = new Map<string, Set<() => void>>()
  // Snapshot captured by the first render-time sync, so the layout-effect
  // update still notifies exactly the subscribers whose committed snapshot
  // changed even though the fields already hold the new values.
  private pendingPrevious?: { history?: HistoryActions; busy: boolean }

  get(id: string) {
    return this.history?.[id]
  }

  // Main's per-message deletion eligibility (#20174): with no history read yet
  // (tests without Main data) fall back to the role check; once Main reports,
  // only an explicit `delete: null` permits deletion.
  private isDeleteEligible(sourceId: string): boolean {
    if (!this.history) return true
    return this.history[sourceId]?.delete === null
  }

  canDelete = (message: MessageListItem): boolean => {
    if (!canDeleteMessageByRole(message)) return false
    return this.isDeleteEligible(message.sourceMessageId ?? message.id)
  }

  canEdit = (message: MessageListItem): boolean => {
    if (message.topicId !== this.topicId) return false
    if (message.role === 'user') return !message.delivery && !this.busy && this.get(message.id)?.edit === null
    return false
  }

  // Encodes every permission a menu row reads (edit, fork, delete) so a change
  // to any one of them refreshes only the affected subscribers.
  getSnapshot = (message: MessageListItem) => {
    if (message.topicId !== this.topicId) return undefined
    if (message.role === 'user') {
      const edit = !message.delivery && !this.busy && this.get(message.id)?.edit === null
      return `edit:${edit}:delete:${this.isDeleteEligible(message.id)}`
    }
    if (message.role !== 'assistant') return undefined
    // Continuation segments have no fork affordance of their own, but their
    // Delete menu reads this row's eligibility, so they must still subscribe
    // to delete changes for their durable source message.
    const fork = message.isRunBoundary === false ? 'na' : String(this.get(message.sourceMessageId ?? message.id)?.fork)
    return `fork:${fork}:delete:${this.isDeleteEligible(message.sourceMessageId ?? message.id)}`
  }

  subscribe = (message: MessageListItem, listener: () => void) => {
    const id = message.role === 'user' ? message.id : (message.sourceMessageId ?? message.id)
    const listeners = this.listeners.get(id) ?? new Set<() => void>()
    listeners.add(listener)
    this.listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.listeners.delete(id)
    }
  }

  /**
   * Render-time sync without notifying subscribers. The selection controller
   * (rendered later in the same pass) reads bulk Delete availability through
   * `canDelete`, so it must see Main's newest verdict in this pass rather
   * than one render behind the layout effect. Row subscribers are notified
   * by `update` after commit, diffed against the pre-sync snapshot.
   */
  syncHistory(history: HistoryActions | undefined, busy: boolean) {
    if (!this.pendingPrevious) this.pendingPrevious = { history: this.history, busy: this.busy }
    this.history = history
    this.busy = busy
  }

  update(history: HistoryActions | undefined, busy: boolean) {
    const previous = this.pendingPrevious?.history ?? this.history
    const wasBusy = this.pendingPrevious?.busy ?? this.busy
    this.pendingPrevious = undefined
    this.history = history
    this.busy = busy
    for (const [id, listeners] of this.listeners) {
      const before = previous?.[id]
      const after = history?.[id]
      const beforeDelete = previous ? before?.delete === null : true
      const afterDelete = history ? after?.delete === null : true
      if (
        before?.fork === after?.fork &&
        (!wasBusy && before?.edit === null) === (!busy && after?.edit === null) &&
        beforeDelete === afterDelete
      )
        continue
      for (const listener of listeners) listener()
    }
  }
}

function findTriggerUserMessageId(messages: readonly CherryUIMessage[], item: MessageListItem): string | undefined {
  const sourceId = item.sourceMessageId ?? item.id
  const sourceIndex = messages.findIndex((message) => message.id === sourceId)
  if (sourceIndex < 0) return undefined
  const sourceMessage = messages[sourceIndex]
  const parentId = sourceMessage.metadata?.parentId
  if (parentId) {
    const parent = messages.find((message) => message.id === parentId)
    if (parent?.role === 'user') return parent.id
  }
  for (let index = sourceIndex - 1; index >= 0; index -= 1) {
    const candidate = messages[index]
    if (candidate.role === 'user') return candidate.id
    if (candidate.role === 'assistant') return undefined
  }
  return undefined
}

const legacySetupHeaders = new Map([
  ['claude-code', /^\[Historical local command(?: output)?\]\r?\n/],
  ['codex', /^\[Historical (?:project instructions|environment|plugin context|app context)\]\r?\n/]
])

const agentMessageListRuntimes = new Map<string, MessageListRuntime>()

export function scrollAgentMessageListToEnd(topicId: string): void {
  agentMessageListRuntimes.get(topicId)?.scrollToBottom()
}

function isVisibleFallbackPart(part: CherryMessagePart): boolean {
  if (isHiddenPart(part)) return false
  if (part.type === 'text' || part.type === 'reasoning') return part.text.trim().length > 0
  return true
}

function isLegacyApprovedApprovalCard(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const candidate = part as {
    type?: string
    state?: string
    output?: unknown
    approval?: { id?: unknown; approved?: unknown }
  }
  const type = candidate.type
  if (type?.startsWith('tool-') !== true || isAskUserQuestionToolName(type.slice(5))) return false
  return (
    candidate.state === 'approval-responded' &&
    typeof candidate.approval?.id === 'string' &&
    candidate.approval.id.length > 0 &&
    candidate.approval.approved === true &&
    candidate.output === undefined
  )
}

function withTerminalErrorFallback(
  messages: CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  fallbackMessages: { noContent: string; interrupted: string }
): MessagePartRows {
  const replacements = new Map<string, CherryMessagePart[]>()

  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const status = message.metadata?.status
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    const resolvedParts = messageProjectionService.ownsRowParts(parts)
      ? messageProjectionService.readParts(parts)
      : parts
    const hasVisiblePart = resolvedParts.some((part) => isVisibleFallbackPart(part))
    if (message.metadata?.provenance && hasVisiblePart) continue
    if (message.metadata?.importedHistory) {
      if (status === 'error' || !hasVisiblePart) {
        replacements.set(message.id, [
          ...resolvedParts,
          { type: 'data-imported-status', data: { status: message.metadata.importedHistory.status } }
        ])
      }
      continue
    }
    const isEmptySuccess = status === 'success' && !hasVisiblePart
    const isMissingErrorPart = status === 'error' && !resolvedParts.some((part) => part.type === 'data-error')
    if (!isEmptySuccess && !isMissingErrorPart) continue

    replacements.set(message.id, [
      ...resolvedParts,
      {
        type: 'data-error',
        data: {
          name: 'AgentRuntimeError',
          message: isEmptySuccess ? fallbackMessages.noContent : fallbackMessages.interrupted,
          stack: null,
          i18nKey: isEmptySuccess ? 'turn.no_content' : 'turn.interrupted',
          errorSource: 'local'
        }
      }
    ])
  }

  return replacements.size ? new PartOverrides(partsByMessageId, replacements) : partsByMessageId
}

export function locateAgentMessageInList(topicId: string, messageId: string, highlight?: boolean): boolean {
  const runtime = agentMessageListRuntimes.get(topicId) ?? null
  dispatchLocateMessage(runtime, messageId, highlight)
  return runtime !== null
}

/** In-place navigation a routed host supplies; without it the fork-source link is hidden. */
export type NavigateToForkSource = (input: { sourceSessionId: string; returnSessionId?: string }) => Promise<void>

interface AgentMessageListParams {
  forkSource?: ForkSource
  topic: Topic
  messages: CherryUIMessage[]
  historyActions?: HistoryActions
  partsByMessageId: MessagePartRows
  streamingLayers?: MessageStreamingLayers
  assistantProfile?: MessageUserProfile
  assistantId?: string
  providerErrorSettingsPath?: string
  isLoading: boolean
  hasOlder?: boolean
  loadOlder?: () => void
  selectAllPagination?: MessageListSelectAllPagination
  openCitationsPanel?: MessageListActions['openCitationsPanel']
  isAgentToolFlowActive?: MessageListActions['isAgentToolFlowActive']
  openAgentToolFlow?: MessageListActions['openAgentToolFlow']
  openArtifactFile?: MessageListActions['openArtifactFile']
  openDiffReview?: MessageListActions['openDiffReview']
  openBrowserUrl?: MessageListActions['openBrowserUrl']
  openExternalUrl?: MessageListActions['openExternalUrl']
  previewInputFile?: MessageListActions['previewInputFile']
  openDiagnosticReport?: MessageListActions['openDiagnosticReport']
  sendMessage?: MessageListActions['sendMessage']
  diagnosticReport?: DiagnosticReportConfig
  getMessageSiblings?: MessageListState['getMessageSiblings']
  setActiveBranch?: MessageListActions['setActiveBranch']
  deleteMessage?: MessageListActions['deleteMessage']
  startEditing?: (messageId: string) => Promise<void>
  retryMessage?: (messageId: string, failedAssistantMessageId?: string) => Promise<boolean>
  activeModel?: Model
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  supportsNativeFork?: boolean
  editBusy?: boolean
  isEditing?: boolean
  respondToolApproval?: MessageListActions['respondToolApproval']
  navigateToForkSource?: NavigateToForkSource
  imageActionConsumer?: 'capture'
  scrollToBottomOnSend?: boolean
  presentation?: MessageListState['renderConfig']['presentation']
  projectionTarget?: ProjectionTarget
  messageNavigation: string
  workspacePath?: string
  messageTail?: MessageListState['messageTail']
  firstTurnActivity?: { messageId: string; content: ReactNode }
  afterMessages?: MessageListState['afterMessages']
}

/**
 * Resolve a tool-reported path to a branded absolute path, applying the session
 * workspace as the root for relative input.
 *
 * Returns `null` when no absolute path exists — the only real case being a
 * relative path with no workspace root to resolve it against. The user-facing
 * open/reveal actions turn that into an error so the shared UI can report it.
 *
 * `workspacePath` arrives as a bare `string`: main normalizes and enforces
 * absoluteness before persisting (`@main/utils/agentWorkspacePath`), but
 * `AgentWorkspacePathSchema` is only `z.string().min(1)`, so the guarantee does
 * not survive the process boundary as a type. Re-asserting it here is the cost
 * of that gap, not redundant validation — tracked in
 * https://github.com/CherryHQ/cherry-studio/issues/17431.
 */
const resolveWorkspaceFilePath = (workspacePath: string | undefined, rawPath: string): AbsoluteFilePath | null => {
  // Callers already parse inline punctuation and source locations; preserve literal decoded filenames.
  const expandedPath = expandHomeRelativePath(rawPath)
  if (!expandedPath) return null
  const isAlreadyAbsolute = AbsoluteFilePathSchema.safeParse(expandedPath).success

  const candidate =
    !workspacePath || isAlreadyAbsolute
      ? expandedPath
      : `${workspacePath.replace(/[\\/]+$/g, '')}/${expandedPath.replace(/^\.?[\\/]+/g, '')}`

  return AbsoluteFilePathSchema.safeParse(candidate).data ?? null
}

/** Resolve for an action the user explicitly asked for — an unresolvable path is an error they must see. */
const requireWorkspaceFilePath = (workspacePath: string | undefined, rawPath: string): AbsoluteFilePath => {
  const resolved = resolveWorkspaceFilePath(workspacePath, rawPath)
  if (!resolved) throw new Error(`Cannot resolve "${rawPath}" to an absolute path without a workspace root`)
  return resolved
}

export function useAgentMessageListProviderValue({
  topic,
  forkSource,
  messages,
  historyActions,
  partsByMessageId,
  streamingLayers,
  assistantProfile,
  assistantId,
  providerErrorSettingsPath,
  isLoading,
  hasOlder = false,
  loadOlder,
  selectAllPagination,
  openCitationsPanel,
  isAgentToolFlowActive,
  openAgentToolFlow,
  openArtifactFile,
  openDiffReview,
  previewInputFile,
  openBrowserUrl,
  openExternalUrl,
  openDiagnosticReport,
  diagnosticReport,
  sendMessage,
  deleteMessage,
  getMessageSiblings,
  setActiveBranch,
  startEditing,
  retryMessage,
  activeModel,
  onModelSelect,
  modelFilter,
  editBusy,
  isEditing = false,
  respondToolApproval,
  navigateToForkSource,
  imageActionConsumer,
  scrollToBottomOnSend = false,
  presentation = 'standard',
  messageNavigation,
  projectionTarget,
  workspacePath,
  messageTail,
  firstTurnActivity,
  afterMessages
}: AgentMessageListParams): MessageListProviderValue {
  const { t } = useTranslation()
  const normalInteractionsEnabled = imageActionConsumer !== 'capture'
  const sessionId = useMemo(() => extractAgentSessionId(topic.id), [topic.id])
  useWorkspaceEnvironmentCatalog(forkSource?.workspace?.type === 'user' ? forkSource.workspaceId : null)
  const forkTargets = useForkTargets(t, forkSource)
  const { part: compactPart } = useAgentSessionCompaction(sessionId)
  const runtimeControls = useSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId))
  const pendingSteerIds = normalInteractionsEnabled ? runtimeControls?.pendingSteerIds : undefined
  const resolvedAgentId = assistantId ?? topic.assistantId
  const messageItemCacheRef = useRef(
    new WeakMap<
      AgentTimelineRow,
      {
        assistantId?: string
        item: MessageListItem
        topicId: string
      }
    >()
  )
  const displayPartsByMessageId = useMemo(
    () =>
      withTerminalErrorFallback(messages, partsByMessageId, {
        noContent: t('error.turn.no_content'),
        interrupted: t('error.turn.interrupted')
      }),
    [messages, partsByMessageId, t]
  )
  const visibleMessages = useMemo(() => {
    if (hasOlder) return messages
    const firstImportedTask = messages.findIndex(
      ({ role, metadata }) => role === 'user' && metadata?.provenance && !metadata.provenance.isSetup
    )
    if (firstImportedTask <= 0) return messages
    return messages.filter((message, index) => {
      const provenance = message.metadata?.provenance
      if (index >= firstImportedTask || !provenance) return true
      if (provenance.isSetup) return false
      if (message.role !== 'system') return true
      // Older imports stored formatted setup text without a provenance marker.
      const header = legacySetupHeaders.get(provenance.source)
      if (!header) return true
      const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts
      return !parts?.length || !parts.every((part) => part.type === 'text' && header.test(part.text))
    })
  }, [hasOlder, messages, partsByMessageId])
  const timelineMessages = useMemo(() => {
    if (!compactPart || visibleMessages.some(({ id }) => id === compactPart.id)) return visibleMessages
    const { parentId, ...part } = compactPart
    const index = visibleMessages.findIndex(({ id }) => id === parentId)
    if (index < 0) return visibleMessages
    const marker: CherryUIMessage = { id: part.id, role: 'system', parts: [part], partIds: [part.id] }
    return [...visibleMessages.slice(0, index + 1), marker, ...visibleMessages.slice(index + 1)]
  }, [compactPart, visibleMessages])
  const timeline = useAgentTimeline(timelineMessages, displayPartsByMessageId, projectionTarget)
  const sourceIds = useMemo(
    () => new Map(timeline.rows.map((row) => [row.id, row.sourceMessageId ?? row.id])),
    [timeline.rows]
  )
  const sourceIdsRef = useRef(sourceIds)
  const partsByMessageIdRef = useRef(partsByMessageId)
  useLayoutEffect(() => {
    sourceIdsRef.current = sourceIds
    partsByMessageIdRef.current = partsByMessageId
  }, [partsByMessageId, sourceIds])
  const messagePermissions = useMemo(() => new AgentMessagePermissions(topic.id), [topic.id])
  // Sync during render (before the selection controller below evaluates bulk
  // Delete) so its toolbar never lags Main's verdict by a render; the layout
  // effect still performs the subscriber notification after commit.
  messagePermissions.syncHistory(historyActions, Boolean(editBusy) || Boolean(isEditing))
  useLayoutEffect(() => {
    messagePermissions.update(historyActions, Boolean(editBusy) || Boolean(isEditing))
  }, [messagePermissions, historyActions, editBusy, isEditing])
  // Timeline splits one durable assistant message into several rows
  // (`<id>:part:<partId>`). Deletion owns the durable message, so map any
  // segment back to its source before hitting the DataApi endpoint (#20174).
  // Stays undefined when the session provides no delete capability so the
  // "no delete" test and capture mode keep hiding the affordance. Both the
  // single-delete action and the bulk selection controller receive the mapped
  // callback so a continuation-row selection cannot report success without a
  // DELETE. Read the mapping through sourceIdsRef so appending a part (which
  // recreates timeline.rows/sourceIds) does not recreate this callback and
  // invalidate the shared actions object for unrelated consumers.
  const deleteAgentMessage = useMemo<MessageListActions['deleteMessage']>(() => {
    if (!deleteMessage) return undefined
    return (id, options) => deleteMessage(sourceIdsRef.current.get(id) ?? id, options)
  }, [deleteMessage])
  // Gate the role check with Main's deletion eligibility (read through the
  // permissions store) so a natively bound Pi Durable/Claude Code reply never
  // offers Delete in single or bulk flows, while this callback stays stable
  // across historyActions replacements and row menus refresh through their
  // per-message store subscription.
  const canDeleteAgentMessage = useCallback<NonNullable<MessageListActions['canDeleteMessage']>>(
    (message) => messagePermissions.canDelete(message),
    [messagePermissions]
  )
  const partialSegments = useMemo(
    () => new Set(timeline.rows.filter((row) => row.isRunBoundary === false).map((row) => row.id)),
    [timeline.rows]
  )
  const displayStreamingLayers = useMemo(() => {
    if (!streamingLayers) return undefined
    const active = new Set(streamingLayers.liveMessageIds)
    return {
      historyPartsByMessageId: timeline.parts,
      liveMessageIds: timeline.rows
        .filter(
          (row) => row.kind !== 'marker' && row.kind !== 'interrupted' && active.has(row.sourceMessageId ?? row.id)
        )
        .map((row) => row.id)
    }
  }, [streamingLayers, timeline])
  const visibleRows = useMemo(
    () =>
      timeline.rows.filter(({ message, parts }) => {
        if (!parts.length) return true
        if (
          message.role === 'system' &&
          message.metadata?.provenance?.source === 'workbuddy' &&
          parts.every((part) => part.type === 'text' && workBuddyReminder.test(part.text))
        )
          return false
        return parts.some((part) => !hasPartParentToolCallId(part) && !isLegacyApprovedApprovalCard(part))
      }),
    [timeline.rows]
  )
  const messageItems = useMemo(
    () =>
      visibleRows.map((row) => {
        const waitingForModel = row.message.role === 'user' && pendingSteerIds?.includes(row.id)
        const cached = messageItemCacheRef.current.get(row)
        if (
          cached &&
          cached.assistantId === resolvedAgentId &&
          cached.topicId === topic.id &&
          cached.item.waitingForModel === waitingForModel
        )
          return cached.item
        const item: MessageListItem = {
          ...toMessageListItem(row.message, { assistantId: resolvedAgentId, topicId: topic.id }),
          id: row.id,
          partIds: row.partIds,
          ...(row.kind !== undefined && { presentation: row.kind }),
          showHeader: row.showHeader,
          waitingForModel,
          ...(row.sourceMessageId && { parentId: null }),
          sourceMessageId: row.sourceMessageId,
          ...(row.isFilteredSlice && { isFilteredSlice: true }),
          isBeforeLatestRunInput: row.isBeforeLatestRunInput,
          isRunBoundary: row.isRunBoundary,
          ...(row.isRunBoundary === false && { stats: undefined })
        }
        if (row.message.role === 'assistant' && row.message.metadata?.provenance) item.messageSnapshot = undefined
        messageItemCacheRef.current.set(row, { assistantId: resolvedAgentId, item, topicId: topic.id })
        return item
      }),
    [resolvedAgentId, visibleRows, topic.id, pendingSteerIds]
  )

  const getDoctorSubject = useCallback(
    (message: MessageListItem): DoctorSubjectRef | undefined => {
      if (!resolvedAgentId) return undefined
      const model = message ? getMessageListItemModel(message) : undefined
      return model
        ? { kind: 'agent', agentId: resolvedAgentId, providerId: model.provider, modelId: model.id }
        : { kind: 'agent', agentId: resolvedAgentId }
    },
    [resolvedAgentId]
  )
  const {
    errorActions,
    exportActions,
    getMessageActivityState,
    messageActivityStore,
    headerCapabilities,
    leafCapabilities,
    menuConfig,
    messageUiStateCache,
    renderConfig,
    selectionController,
    updateRenderConfig
  } = useMessageListAdapterCapabilities({
    exportToObsidian,
    topicId: topic.id,
    topicName: topic.name,
    messages: messageItems,
    partsByMessageId: timeline.parts,
    streamingLayers: displayStreamingLayers,
    deleteMessage: deleteAgentMessage,
    canDeleteMessage: canDeleteAgentMessage,
    diagnosticReport,
    getDoctorSubject,
    selectAllPagination
  })
  const { navigateErrorTarget: navigateToErrorTarget } = errorActions
  const navigateErrorTarget = useCallback<NonNullable<MessageListActions['navigateErrorTarget']>>(
    (target) =>
      navigateToErrorTarget?.(
        providerErrorSettingsPath && target === '/settings/provider' ? providerErrorSettingsPath : target
      ),
    [navigateToErrorTarget, providerErrorSettingsPath]
  )
  // The conversation's current Assistant / Agent, not the snapshot each message header shows.
  const toggleAuthorProfile = useProfilePaneToggle()?.toggle

  // Raw path to main, which resolves workspace-relative input against the session's workspace: the
  // renderer must never join paths, and nothing unresolved may reach `shell.openPath`.
  const openPath = useCallback(
    (path: string) => ipcApi.request('ai.agent.session.open_path', { sessionId, path }),
    [sessionId]
  )

  // Still renderer-side: the open-target menu needs an absolute path to describe, and it is not a
  // file-opening call.
  const resolvePath = useMemo<MessageListActions['resolvePath']>(
    () => (workspacePath ? (path) => requireWorkspaceFilePath(workspacePath, path) : undefined),
    [workspacePath]
  )

  const isDirectory = useCallback<NonNullable<MessageListActions['isDirectory']>>(
    async (path) => {
      const resolvedPath = requireWorkspaceFilePath(workspacePath, path)
      const metadata = await ipcApi.request('file.get_metadata', createFilePathHandle(resolvedPath))
      return metadata?.kind === 'directory'
    },
    [workspacePath]
  )

  const abortTool = useCallback((toolId: string) => {
    return ipcApi.request('mcp.tool.abort_call', { callId: toolId })
  }, [])

  const navigateToRoute = useCallback<NonNullable<MessageListActions['navigateToRoute']>>(
    ({ path, query }) => openRoute(path, query),
    []
  )

  useEffect(() => {
    if (imageActionConsumer !== 'capture') return

    return () => rejectPendingAgentSessionImageActions(sessionId, new Error('Agent session image export was cancelled'))
  }, [imageActionConsumer, sessionId])

  const bindRuntime = useCallback(
    (runtime: MessageListRuntime) => {
      if (imageActionConsumer === 'capture') {
        const unbindCaptureRuntime = bindCaptureMessageImageRuntime({
          cancelMessage: 'Agent session image export was cancelled',
          consumePendingActions: consumePendingAgentSessionImageActions,
          rejectPendingActions: rejectPendingAgentSessionImageActions,
          runtime,
          settleActionRequest: settleAgentSessionImageActionRequest,
          targetId: sessionId
        })
        return unbindCaptureRuntime
      }

      agentMessageListRuntimes.set(topic.id, runtime)
      const unsubscribeSend = scrollToBottomOnSend
        ? EventEmitter.on(EVENT_NAMES.SEND_MESSAGE, ({ topicId }: { topicId: string }) => {
            if (topicId === topic.id) runtime.scrollToBottom()
          })
        : undefined

      return () => {
        unsubscribeSend?.()
        if (agentMessageListRuntimes.get(topic.id) === runtime) {
          agentMessageListRuntimes.delete(topic.id)
        }
      }
    },
    [imageActionConsumer, scrollToBottomOnSend, sessionId, topic.id]
  )

  const bindMessageRuntime = useCallback(
    (messageId: string, runtime: MessageRuntime) => {
      if (!normalInteractionsEnabled) return () => {}

      const unsubscribes = [EventEmitter.on(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, runtime.locateMessage)]

      return () => unsubscribes.forEach((unsub) => unsub())
    },
    [normalInteractionsEnabled]
  )

  const bindMessageGroupRuntime = useCallback(
    (messageIds: string[], runtime: MessageGroupRuntime) => {
      if (!normalInteractionsEnabled) return () => {}

      const unsubscribes = messageIds.map((messageId) =>
        EventEmitter.on(EVENT_NAMES.LOCATE_MESSAGE + ':' + messageId, () => runtime.locateMessage(messageId))
      )

      return () => unsubscribes.forEach((unsub) => unsub())
    },
    [normalInteractionsEnabled]
  )

  const locateMessage = useCallback(
    (messageId: string, highlight?: boolean) => {
      locateAgentMessageInList(topic.id, messageId, highlight)
    },
    [topic.id]
  )

  // Retry status takes precedence over local prompt processing for the live turn.
  const renderActiveTurnStatus = useCallback(
    (placeholder: ReactNode) => (
      <AgentSessionApiRetryStatus
        sessionId={sessionId}
        fallback={<AgentSessionLocalModelStatus sessionId={sessionId} fallback={placeholder} />}
      />
    ),
    [sessionId]
  )

  const { notifyError } = leafCapabilities
  const openForkSourceSession = useCallback(
    async (sourceSessionId: string) => {
      try {
        await dataApiService.get(`/agent-sessions/${sourceSessionId}`)
        await navigateToForkSource?.({ sourceSessionId, returnSessionId: sessionId ?? undefined })
      } catch (error) {
        notifyError(
          isDataApiNotFoundError(error) ? t('agent_session_fork.source_not_found') : formatErrorMessage(error)
        )
      }
    },
    [navigateToForkSource, notifyError, sessionId, t]
  )
  const forkSession = useCallback(
    async (messageId: string) => {
      if (!sessionId) return
      try {
        const result = await ipcApi.request('ai.agent.session.fork', {
          sourceSessionId: sessionId,
          messageId
        })
        openRoute('/app/agents', { sessionId: result.sessionId })
      } catch (error) {
        const reason = agentSessionForkFailureReason(error)
        if (reason) {
          notifyError(agentSessionForkReasonLabel(t, reason))
          return
        }
        throw error
      }
    },
    [sessionId, t, notifyError]
  )
  const agentRenderConfig = useMemo<MessageListState['renderConfig']>(
    () => ({
      ...renderConfig,
      presentation,
      messageStyle: presentation === 'simplified' ? 'bubble' : renderConfig.messageStyle,
      keepLiveIntermediateAssistantText: true,
      expandToolSteps: false
    }),
    [presentation, renderConfig]
  )

  const sessionChangesIndex = use(SessionChangesContext)
  const changedTurnIds = useChangedTurnIds(sessionId)
  const turnDiffStore = useMemo<MessageTurnDiffStore | undefined>(() => {
    if (!normalInteractionsEnabled || !openDiffReview || !changedTurnIds?.size || !sessionChangesIndex) {
      return undefined
    }
    const liveIds = new Set(displayStreamingLayers?.liveMessageIds ?? [])
    const turnIdByRowId = new Map<string, string>()
    for (const row of visibleRows) {
      if (row.message.role !== 'assistant' || row.kind === 'marker' || row.kind === 'interrupted') continue
      if (row.isRunBoundary === false) continue
      const status = row.message.metadata?.status
      if (status === 'pending' || liveIds.has(row.id)) continue

      const turnId = row.sourceMessageId ?? row.id
      if (changedTurnIds.has(turnId)) turnIdByRowId.set(row.id, turnId)
    }
    if (turnIdByRowId.size === 0) return undefined

    return {
      hasTurnDiff: (messageId) => turnIdByRowId.has(messageId),
      subscribe: (messageId, listener) => {
        const turnId = turnIdByRowId.get(messageId)
        return turnId ? sessionChangesIndex.subscribeKey(`turn:${turnId}`, listener) : () => {}
      },
      getSnapshot: (messageId) => {
        const turnId = turnIdByRowId.get(messageId)
        return turnId ? sessionChangesIndex.getSnapshot()?.turnById.get(turnId) : undefined
      }
    }
  }, [
    changedTurnIds,
    displayStreamingLayers?.liveMessageIds,
    normalInteractionsEnabled,
    openDiffReview,
    sessionChangesIndex,
    visibleRows
  ])

  const messageFooters = useMemo(() => {
    if (!firstTurnActivity || !normalInteractionsEnabled) return undefined
    return new Map<string, ReactNode>([[firstTurnActivity.messageId, firstTurnActivity.content]])
  }, [firstTurnActivity, normalInteractionsEnabled])

  const state = useMemo<MessageListState>(
    () => ({
      topic,
      getMessageSiblings: getMessageSiblings
        ? (id) => (partialSegments.has(id) ? null : getMessageSiblings(sourceIds.get(id) ?? id))
        : undefined,
      isAgentToolFlowActive,
      messages: messageItems,
      partsByMessageId: timeline.parts,
      streamingLayers: displayStreamingLayers,
      activeTurnStatus: normalInteractionsEnabled && presentation === 'standard' ? renderActiveTurnStatus : undefined,
      messageTail:
        normalInteractionsEnabled && messageTail
          ? {
              ...messageTail,
              messageId:
                timeline.rows.findLast(
                  (row) =>
                    row.kind !== 'marker' &&
                    row.kind !== 'interrupted' &&
                    (row.sourceMessageId ?? row.id) === messageTail.messageId
                )?.id ?? messageTail.messageId
            }
          : undefined,
      afterMessages: normalInteractionsEnabled ? afterMessages : undefined,
      messageFooters,
      turnDiffStore,
      isInitialLoading: isLoading && messageItems.length === 0,
      hasOlder,
      messageNavigation,
      ...DEFAULT_MESSAGE_LIST_CONFIG,
      listKey: topic.id,
      renderConfig: agentRenderConfig,
      menuConfig,
      selection: selectionController.selection,
      getMessageUiState: messageUiStateCache.getMessageUiState,
      messageActivityStore,
      getMessageActivityState,
      ...pickMessageLeafState(leafCapabilities)
    }),
    [
      getMessageActivityState,
      getMessageSiblings,
      isAgentToolFlowActive,
      partialSegments,
      sourceIds,
      timeline.rows,
      hasOlder,
      isLoading,
      leafCapabilities,
      menuConfig,
      messageUiStateCache.getMessageUiState,
      messageNavigation,
      messageItems,
      messageActivityStore,
      messageTail,
      afterMessages,
      messageFooters,
      turnDiffStore,
      normalInteractionsEnabled,
      presentation,
      timeline.parts,
      renderActiveTurnStatus,
      agentRenderConfig,
      selectionController.selection,
      displayStreamingLayers,
      topic
    ]
  )

  const restoreUnsentMessage = useCallback(
    (message: MessageListItem, send: boolean) =>
      void EventEmitter.emit(EVENT_NAMES.RESTORE_AGENT_COMPOSER_MESSAGE, {
        topicId: topic.id,
        messageId: message.id,
        parts: stripContextHandoffPart(messagePartsAt(partsByMessageIdRef.current, message.id) ?? []),
        send
      }),
    [topic.id]
  )

  const historyCommands = useMemo<MessageListActions>(
    () => ({
      setActiveBranch: normalInteractionsEnabled ? setActiveBranch : undefined,
      resendUnsentMessage: normalInteractionsEnabled ? (message) => restoreUnsentMessage(message, true) : undefined,
      editUnsentMessage: normalInteractionsEnabled ? (message) => restoreUnsentMessage(message, false) : undefined,
      editLabel: t('agent.edit_resend.label'),
      messagePermissions,
      canEditMessage: (message) => normalInteractionsEnabled && !!startEditing && messagePermissions.canEdit(message),
      startEditing: startEditing
        ? (message) => {
            void startEditing(message.id)
          }
        : undefined,
      openForkSourceSession: normalInteractionsEnabled && navigateToForkSource ? openForkSourceSession : undefined,
      forkSession: normalInteractionsEnabled
        ? {
            label: t('agent_session_fork.label'),
            menu: (message) => {
              if (!forkSource || forkSource.id !== sessionId) return undefined
              const sourceId = message.sourceMessageId ?? message.id
              const state = agentSessionForkAvailability(t, message, messagePermissions.get(sourceId))
              if (!state || typeof state !== 'object' || !state.visible) return undefined
              return forkTargets(sourceId, state.enabled, typeof state.reason === 'string' ? state.reason : undefined)
            },
            availability: (message) =>
              agentSessionForkAvailability(t, message, messagePermissions.get(message.sourceMessageId ?? message.id)),
            run: (id) => forkSession(sourceIdsRef.current.get(id) ?? id)
          }
        : undefined
    }),
    [
      normalInteractionsEnabled,
      setActiveBranch,
      restoreUnsentMessage,
      t,
      messagePermissions,
      startEditing,
      navigateToForkSource,
      openForkSourceSession,
      forkSource,
      sessionId,
      forkTargets,
      forkSession
    ]
  )

  const actions = useMemo<MessageListActions>(
    () => ({
      ...historyCommands,
      loadOlder,
      bindRuntime,
      deleteMessage: normalInteractionsEnabled ? deleteAgentMessage : undefined,
      canDeleteMessage: canDeleteAgentMessage,
      ...exportActions,
      ...errorActions,
      renderLocalAgentUpgrade:
        normalInteractionsEnabled && resolvedAgentId
          ? () => <AgentErrorUpgrade agentId={resolvedAgentId} />
          : undefined,
      renderCompactionRecoveryActions: normalInteractionsEnabled
        ? (message) => {
            const triggerUserMessageId = findTriggerUserMessageId(messages, message)
            const failedAssistantMessageId = message.sourceMessageId ?? message.id
            const canEditAndRetry = Boolean(
              triggerUserMessageId && historyActions?.[triggerUserMessageId]?.edit === null
            )
            return (
              <AgentCompactionRecoveryActions
                canEditAndRetry={canEditAndRetry}
                disabled={Boolean(editBusy) || Boolean(isEditing)}
                onEditAndResend={
                  triggerUserMessageId && startEditing ? () => startEditing(triggerUserMessageId) : undefined
                }
                onRetry={
                  triggerUserMessageId && retryMessage
                    ? () => retryMessage(triggerUserMessageId, failedAssistantMessageId)
                    : undefined
                }
                activeModel={activeModel}
                onModelSelect={onModelSelect}
                modelFilter={modelFilter}
              />
            )
          }
        : undefined,
      navigateErrorTarget: providerErrorSettingsPath ? navigateErrorTarget : errorActions.navigateErrorTarget,
      ...pickMessageLeafActions(leafCapabilities),
      openBrowserUrl,
      openExternalUrl: openExternalUrl ?? leafCapabilities.openExternalUrl,
      navigateToRoute,
      ...pickMessageHeaderActions({ ...headerCapabilities, toggleAuthorProfile }),
      respondToolApproval: respondToolApproval
        ? (input) =>
            respondToolApproval({
              ...input,
              match: {
                ...input.match,
                messageId: sourceIdsRef.current.get(input.match.messageId) ?? input.match.messageId
              }
            })
        : undefined,
      resolvePath,
      isDirectory,
      openPath,
      openArtifactFile,
      previewInputFile,
      openDiagnosticReport: normalInteractionsEnabled ? openDiagnosticReport : undefined,
      sendMessage: normalInteractionsEnabled ? sendMessage : undefined,
      openCitationsPanel,
      openAgentToolFlow,
      openDiffReview,
      abortTool,
      bindMessageRuntime,
      bindMessageGroupRuntime,
      locateMessage,
      ...selectionController.actions,
      updateMessageUiState: messageUiStateCache.updateMessageUiState,
      updateRenderConfig
    }),
    [
      historyCommands,
      abortTool,
      bindRuntime,
      bindMessageGroupRuntime,
      bindMessageRuntime,
      deleteAgentMessage,
      canDeleteAgentMessage,
      errorActions,
      navigateErrorTarget,
      providerErrorSettingsPath,
      resolvedAgentId,
      exportActions,
      headerCapabilities,
      toggleAuthorProfile,
      isDirectory,
      leafCapabilities,
      navigateToRoute,
      loadOlder,
      locateMessage,
      messageUiStateCache.updateMessageUiState,
      normalInteractionsEnabled,
      messages,
      historyActions,
      editBusy,
      isEditing,
      startEditing,
      retryMessage,
      activeModel,
      onModelSelect,
      modelFilter,
      openCitationsPanel,
      openArtifactFile,
      previewInputFile,
      openDiagnosticReport,
      sendMessage,
      openBrowserUrl,
      openExternalUrl,
      openAgentToolFlow,
      openDiffReview,
      openPath,
      respondToolApproval,
      resolvePath,
      selectionController.actions,
      updateRenderConfig
    ]
  )

  const assistantAvatarSources = useMessageAuthorAvatarSources(messageItems, topic.id)
  const meta = useMemo<MessageListMeta>(
    () => ({
      selectionLayer: true,
      userProfile: headerCapabilities.userProfile,
      assistantProfile,
      authorAvatars:
        assistantProfile?.id && assistantProfile.avatar !== undefined
          ? new Map([[assistantProfile.id, assistantProfile.avatar]])
          : undefined,
      assistantAvatarSources,
      imageExportFileName: topic.name,
      aiUsageMessageKind: 'agent-session'
    }),
    [assistantProfile, assistantAvatarSources, headerCapabilities.userProfile, topic.name]
  )

  return useMemo(() => ({ state, actions, meta }), [actions, meta, state])
}
