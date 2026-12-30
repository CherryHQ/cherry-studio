import { isToolUIPart } from 'ai'
import { type ComponentType, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { ToastConfig } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  isAskUserQuestionToolName,
  parseAskUserQuestionToolInput,
  parseAskUserQuestionToolOutput
} from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
import type {
  MessageListSelectAllPagination,
  MessageStreamingLayers,
  MessageToolApprovalInput
} from '@renderer/components/chat/messages/types'
import type { ComposerContextValue } from '@renderer/components/composer/ComposerContext'
import {
  getQueuedSessionDeliveries,
  type QueuedSessionDeliveryItem
} from '@renderer/components/composer/queuedSessionDeliveries'
import { shouldSuggestSubscriptionModel } from '@renderer/components/composer/subscriptionModelSuggestion'
import { useToolApprovalComposerOverrides } from '@renderer/components/composer/useToolApprovalComposerOverrides'
import type { AgentComposerSendOptions } from '@renderer/components/composer/variants/AgentComposer'
import type { PermissionRequestComposerProps } from '@renderer/components/composer/variants/PermissionRequestComposer'
import { cacheService } from '@renderer/data/CacheService'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useAgentSessionReadiness } from '@renderer/hooks/agent/useAgentSessionReadiness'
import { useAgentSessionSlashCommands } from '@renderer/hooks/agent/useAgentSessionSlashCommands'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useAgentToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { useAgentSessionParts } from '@renderer/hooks/useAgentSessionParts'
import { useChatWithHistory } from '@renderer/hooks/useChatWithHistory'
import { useConversationErrorToasts } from '@renderer/hooks/useConversationErrorToasts'
import { useConversationTurnController } from '@renderer/hooks/useConversationTurnController'
import { useHistoryReplies } from '@renderer/hooks/useHistoryReplies'
import { useLatest } from '@renderer/hooks/useLatest'
import { useStableStringArray } from '@renderer/hooks/useStableStringArray'
import { useTopicCompletion } from '@renderer/hooks/useTopicCompletion'
import { useTopicSpeech } from '@renderer/hooks/useTopicSpeech'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { ipcApi } from '@renderer/ipc'
import { handOffAgentDraft } from '@renderer/services/agentDraftHandoff'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { autoReadService } from '@renderer/services/voice'
import type { ExecutionFinishEvent } from '@renderer/types/message'
import { formatErrorMessage } from '@renderer/utils/error'
import { createPartsByMessageId } from '@renderer/utils/message/exportView'
import { mergeLiveReplies } from '@renderer/utils/message/mergeMessagesById'
import {
  activeReplyIds,
  replyParts,
  type MessagePartRows,
  messagePartEntries
} from '@renderer/utils/message/messagePartRows'
import { endsWithProviderQuotaError } from '@renderer/utils/message/providerQuotaError'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentSessionEditDraft, AgentSessionEditTarget } from '@shared/ai/agentSessionEdit'
import { agentSessionEditFailureReasons, type AgentSessionEditFailureReason } from '@shared/ai/agentSessionEdit'
import {
  isAgentSessionReadinessBlockingScope,
  type AgentSessionReadinessSnapshot
} from '@shared/ai/agentSessionReadiness'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { AGENT_SESSION_TURN_ORIGIN_CACHE_KEY } from '@shared/ai/agentSessionTurnOrigin'
import type { AiStreamOpenRequest, AiToolApprovalRespondResponse } from '@shared/ai/transport'
import type { AgentType } from '@shared/data/types/agent'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { stripContextHandoffPart, stripEditDraftMetadata } from '@shared/data/types/uiParts'
import { aiErrorCodes, agentSessionForkFailureReason, aiStreamAdmissionReason } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { extractHttpStatus, isBusyErrorMessage } from '@shared/utils/errorCategory'

import { agentSessionForkReasonLabel } from './messages/agentSessionFork'

const editFailureKeys: Record<AgentSessionEditFailureReason, string> = {
  attachment_unavailable: 'agent.edit_resend.error.attachment_unavailable',
  busy: 'agent.edit_resend.error.busy',
  checkpoint_unsupported: 'agent.edit_resend.error.checkpoint_unsupported',
  close_failed: 'agent.edit_resend.error.close_failed',
  history_changed: 'agent.edit_resend.error.history_changed',
  input_unsupported: 'agent.edit_resend.error.input_unsupported',
  invalid_target: 'agent.edit_resend.error.invalid_target',
  runtime_unsupported: 'agent.edit_resend.error.runtime_unsupported'
}

const logger = loggerService.withContext('useAgentChatRuntimeState')

function sameDelivery(previous: QueuedSessionDeliveryItem, next: QueuedSessionDeliveryItem): boolean {
  return (
    previous.id === next.id &&
    previous.senderSessionId === next.senderSessionId &&
    previous.senderAgentName === next.senderAgentName &&
    previous.senderSessionName === next.senderSessionName &&
    previous.previewText === next.previewText
  )
}

/** Returns the previous array reference while the delivery items stay equal. */
function useStableDeliveries(messages: readonly CherryUIMessage[]): QueuedSessionDeliveryItem[] {
  const next = useMemo(() => getQueuedSessionDeliveries(messages), [messages])
  const stableRef = useRef(next)
  const previous = stableRef.current
  if (previous.length !== next.length || previous.some((item, index) => !sameDelivery(item, next[index]))) {
    stableRef.current = next
  }
  return stableRef.current
}

type AskUserQuestionApprovalPart = CherryMessagePart & {
  type?: string
  toolName?: string
  toolCallId?: string
  input?: unknown
  output?: unknown
}

export type AgentSendOptions = AgentComposerSendOptions

export interface AgentTurnInput {
  text: string
  parts?: CherryMessagePart[]
  editTarget?: AgentSessionEditTarget
  options?: AgentSendOptions
}

export function getAgentTurnParts(input: AgentTurnInput): CherryMessagePart[] {
  const parts = input.parts ?? input.options?.body?.userMessageParts
  return parts ?? (input.text ? [{ type: 'text', text: input.text }] : [])
}

export function buildAgentSubmitStreamRequest(topicId: string, input: AgentTurnInput): AiStreamOpenRequest {
  return {
    trigger: 'submit-message',
    topicId,
    userMessageParts: getAgentTurnParts(input),
    reasoningEffort: input.options?.body?.reasoningEffort,
    serviceTier: input.options?.body?.serviceTier,
    ...(input.options?.body?.fastMode === true ? { fastMode: true } : {}),
    ...(input.options?.body?.followUp === true ? { followUp: true } : {}),
    ...(input.options?.body?.resendUnsentMessageId
      ? { resendUnsentMessageId: input.options.body.resendUnsentMessageId }
      : {})
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Main's `resendUnsentMessageId` is UUID-validated and only meaningful for a
 * row Main actually persisted. Retry forwards the id only for real row ids so
 * synthetic/test anchors can never break the request schema.
 */
function resendUnsentMessageIdFor(id: string | undefined | null): string | undefined {
  return id && UUID_PATTERN.test(id) ? id : undefined
}

function userMessageText(parts: CherryMessagePart[] | undefined): string {
  return (parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text?: unknown }).text)
    .join('\n')
    .trim()
}

function rememberFailedInput(
  failedInputs: Map<string, { input: AgentTurnInput; persistedUserMessageId?: string }>,
  id: string,
  entry: { input: AgentTurnInput; persistedUserMessageId?: string }
): void {
  failedInputs.set(id, entry)
  while (failedInputs.size > 20) {
    const oldest = failedInputs.keys().next().value
    if (!oldest) break
    failedInputs.delete(oldest)
  }
}

/**
 * Only the terminal structured `data-error` part proves a busy rejection.
 * Assistant prose quoting busy wording alongside a network `data-error`
 * is an admitted, interrupted turn — never a busy rejection.
 */
function isBusyTerminalError(parts: CherryMessagePart[] | undefined): boolean {
  const terminalError = [...(parts ?? [])].reverse().find((part) => part.type === 'data-error')
  if (!terminalError || terminalError.type !== 'data-error') return false
  const data = terminalError.data as Record<string, unknown> | undefined
  // An authoritative provider HTTP status is the provider's own diagnosis:
  // busy-looking wording there is not a native busy rejection.
  const status = typeof data?.statusCode === 'number' ? data.statusCode : (data?.status as number | undefined)
  if (typeof status === 'number' && status >= 400) return false
  try {
    if (extractHttpStatus(JSON.stringify(data ?? {})) !== undefined) return false
  } catch {
    // Non-serializable data cannot carry a recoverable status either.
  }
  if (data?.providerErrorCategory === 'busy') return true
  try {
    return isBusyErrorMessage(JSON.stringify(data ?? {}))
  } catch {
    return false
  }
}

/**
 * The Retry currently in flight. Identity is seeded from the row Main will
 * reuse in place (`resendUnsentMessageId`) when known, then bound from the
 * admission ack; only a terminal event matching a bound identity may consume
 * it. A busy terminal that beats the ack while still unbound is stashed and
 * reconciled against the ack's identity instead of being attributed blindly —
 * an unrelated turn finishing busy in that window must not inherit this
 * Retry's payload.
 */
interface PendingRetry {
  sourceMessageId: string
  input: AgentTurnInput
  /** Bound from the admission ack so only this retry's own terminal event consumes it. */
  userMessageId?: string
  assistantMessageId?: string
  attemptId?: number
  executionId?: string
  earlyBusyEvents?: Array<{ executionId: string; event: ExecutionFinishEvent }>
}

function isBoundPendingRetry(pending: PendingRetry): boolean {
  return (
    pending.userMessageId !== undefined || pending.assistantMessageId !== undefined || pending.attemptId !== undefined
  )
}

function pendingRetryMatches(pending: PendingRetry, executionId: string, event: ExecutionFinishEvent): boolean {
  return (
    (pending.userMessageId !== undefined && event.userMessageId === pending.userMessageId) ||
    (pending.assistantMessageId !== undefined && event.message.id === pending.assistantMessageId) ||
    (pending.attemptId !== undefined && event.attemptId === pending.attemptId && executionId === pending.executionId)
  )
}

// AGY rejects prompts while permission is pending. Codex cancel ends in 'aborted', which doesn't drain the queue.
function waitForApprovalTurnEnd(topicId: string, turnId: string | undefined): Promise<void> {
  const key = `topic.stream.statuses.${topicId}` as const
  return new Promise((resolve, reject) => {
    const finish = (accepted: boolean) => {
      unsubscribe()
      clearTimeout(timer)
      if (accepted) resolve()
      else reject(new Error('Could not confirm that the approval turn ended'))
    }
    const check = () => {
      const current = cacheService.getShared(key)
      if (!current || current.turnId !== turnId || current.status === 'error') finish(false)
      else if (current.status === 'aborted' || current.status === 'done') finish(true)
    }
    const timer = setTimeout(() => finish(false), 15000)
    const unsubscribe = cacheService.subscribe(key, check)
    check()
  })
}

export async function dispatchAgentSessionTurnInBackground(
  sessionId: string,
  message?: { text: string },
  options?: AgentSendOptions
): Promise<boolean> {
  try {
    const ack = await ipcApi.request(
      'ai.stream.open',
      buildAgentSubmitStreamRequest(buildAgentSessionTopicId(sessionId), {
        text: message?.text ?? '',
        options
      })
    )
    return ack.mode !== 'blocked'
  } catch (error) {
    logger.error('Failed to open stream for background agent session turn', error as Error, { sessionId })
    return false
  }
}

function getToolNameFromPart(part: AskUserQuestionApprovalPart): string {
  if (part.toolName?.trim()) return part.toolName
  if (part.type?.startsWith('tool-')) return part.type.replace(/^tool-/, '')
  return ''
}

function isAskUserQuestionApprovalResponse(input: MessageToolApprovalInput): input is MessageToolApprovalInput & {
  approved: true
  updatedInput: Record<string, unknown>
} {
  return (
    input.approved === true &&
    !!input.updatedInput &&
    isAskUserQuestionToolName(getToolNameFromPart(input.match.part)) &&
    !!parseAskUserQuestionToolInput(input.updatedInput)?.answers
  )
}

function getAskUserQuestionAnswers(value: unknown): Record<string, string> | undefined {
  const answers = parseAskUserQuestionToolOutput(value)?.answers
  return answers && Object.keys(answers).length > 0 ? answers : undefined
}

/**
 * What a submitted answer becomes when the runtime that asked for it is gone: each answered
 * question followed by the choice and any note the user typed next to it.
 */
export function formatAskUserQuestionAnswerMessage(value: unknown): string | undefined {
  const parsed = parseAskUserQuestionToolInput(value)
  if (!parsed?.answers) return undefined

  const lines = parsed.questions.flatMap((question) => {
    const answer = parsed.answers?.[question.id ?? question.question]?.trim()
    const notes = parsed.annotations?.[question.question]?.notes
    const body = [answer, typeof notes === 'string' ? notes.trim() : ''].filter(Boolean).join('\n')
    return body ? [`${question.question}\n${body}`] : []
  })

  return lines.length > 0 ? lines.join('\n\n') : undefined
}

function hasAskUserQuestionAnswers(part: AskUserQuestionApprovalPart): boolean {
  const outputContent =
    typeof part.output === 'object' && part.output !== null && 'content' in part.output
      ? part.output.content
      : undefined
  return !!(
    getAskUserQuestionAnswers(part.input) ??
    getAskUserQuestionAnswers(part.output) ??
    getAskUserQuestionAnswers(outputContent)
  )
}

function isAskUserQuestionPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && isAskUserQuestionToolName(getToolNameFromPart(part))
}

function findAskUserQuestionPartByCallId(
  partsByMessageId: MessagePartRows,
  toolCallId: string
): AskUserQuestionApprovalPart | undefined {
  for (const [, parts] of messagePartEntries(partsByMessageId)) {
    for (const part of parts) {
      if (!isToolUIPart(part)) continue
      const toolPart = part as AskUserQuestionApprovalPart
      if (toolPart.toolCallId !== toolCallId) continue
      if (!isAskUserQuestionToolName(getToolNameFromPart(toolPart))) continue
      return toolPart
    }
  }
  return undefined
}

export interface AgentChatRuntimeState {
  sessionId: string
  getMessageSiblings: ReturnType<typeof useAgentSessionParts>['getMessageSiblings']
  setActiveBranch: ReturnType<typeof useAgentSessionParts>['setActiveBranch']
  uiMessages: CherryUIMessage[]
  historyActions: ReturnType<typeof useAgentSessionParts>['historyActions']
  partsByMessageId: MessagePartRows
  streamingLayers: MessageStreamingLayers
  optimisticAskUserQuestionInputsByToolCallId: Record<string, unknown>
  isLoading: boolean
  hasOlder?: boolean
  loadOlder?: () => void
  selectAllPagination?: MessageListSelectAllPagination
  isPending: boolean
  stop: () => Promise<void>
  sendMessage: (message?: { text: string }, options?: AgentSendOptions) => Promise<boolean>
  deleteMessage: (messageId: string) => Promise<void>
  respondToolApproval: (input: MessageToolApprovalInput) => Promise<void>
  composerContext: ComposerContextValue
  editing?: AgentSessionEditDraft
  readiness: AgentSessionReadinessSnapshot
  editBusy: boolean
  turnBusy: boolean
  startEditing: (messageId: string) => Promise<void>
  cancelEditing: () => void
  resendEditedMessage: AgentChatRuntimeState['sendMessage']
  retryMessage: (messageId: string, failedAssistantMessageId?: string) => Promise<boolean>
  /** The latest reply failed because a provider other than Cherry Cloud ran out of quota. */
  providerQuotaExhausted: boolean
  /** The latest reply failed at another provider in a way a subscription model can get past. */
  suggestSubscriptionModel: boolean
  /** Accepted cross-Session deliveries waiting for the target Session to go idle. */
  queuedSessionDeliveries: QueuedSessionDeliveryItem[]
  /** Conversation messages for prompt suggestion; omitted while a reply streams. */
  promptSuggestionMessages?: readonly CherryUIMessage[]
}

interface UseAgentChatRuntimeStateParams {
  sessionId: string
  modelId?: UniqueModelId
  agentType?: AgentType
  agentName?: string
  localPresetId?: string
  permissionRequestComponent?: ComponentType<PermissionRequestComposerProps>
  sessionMessagesEnabled: boolean
  sessionHistoryFetchOnMount?: boolean
  reservedMessages: CherryUIMessage[]
}

export function useAgentChatRuntimeState({
  sessionId,
  modelId,
  agentType,
  agentName,
  localPresetId,
  permissionRequestComponent,
  sessionMessagesEnabled,
  sessionHistoryFetchOnMount,
  reservedMessages
}: UseAgentChatRuntimeStateParams): AgentChatRuntimeState {
  const [autoReadEnabled] = usePreference('feature.voice.auto_read.enabled')
  const { t } = useTranslation()
  const errorToastsRef = useRef<ReturnType<typeof useConversationErrorToasts> | null>(null)
  const liveSlashCommands = useAgentSessionSlashCommands(sessionId)
  const slashCommands = liveSlashCommands ?? (agentType ? AGENT_RUNTIME_CAPABILITIES[agentType]?.slashCommands : [])
  const canCompact = slashCommands?.some((command) => command.command === '/compact') ?? false
  const [editDraft, setEditDraft] = useState<AgentSessionEditDraft & { sessionId: string }>()
  const editing = editDraft?.sessionId === sessionId ? editDraft : undefined
  const [editPending, setEditPending] = useState(false)
  const [resendingHistory, setResendingHistory] = useState<{ sessionId: string; messages: CherryUIMessage[] }>()
  const optimisticMessages = resendingHistory?.sessionId === sessionId ? resendingHistory.messages : undefined
  const editRequestRef = useRef(false)
  const editActivationRef = useRef(0)
  useLayoutEffect(
    () => () => {
      editActivationRef.current += 1
    },
    [sessionId]
  )
  const currentSessionRef = useRef(sessionId)
  currentSessionRef.current = sessionId
  const reportEditError = useCallback(
    (error: unknown, messageId: string) => {
      const forkReason = agentSessionForkFailureReason(error)
      const reason =
        error instanceof IpcError && error.data && typeof error.data === 'object' && 'reason' in error.data
          ? error.data.reason
          : undefined
      const editReason =
        error instanceof IpcError && error.code === aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED
          ? agentSessionEditFailureReasons.find((candidate) => candidate === reason)
          : undefined
      const originalError = formatErrorMessage(error)
      const description = editReason
        ? t(editFailureKeys[editReason])
        : forkReason
          ? agentSessionForkReasonLabel(t, forkReason)
          : originalError
      const details = [
        description,
        error instanceof IpcError ? `code: ${error.code}` : undefined,
        reason !== undefined ? `reason: ${String(reason)}` : undefined,
        originalError,
        `sessionId: ${sessionId}`,
        `messageId: ${messageId}`
      ]
        .filter(Boolean)
        .join('\n')
      const notification: ToastConfig = {
        title: t('agent.edit_resend.label'),
        description,
        details,
        timeout: 0,
        action: {
          label: t('common.copy'),
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(details)
            } catch {
              toast.error(notification)
              toast.error(t('common.copy_failed'))
            }
          }
        }
      }
      toast.error(notification)
    },
    [sessionId, t]
  )
  const sessionTopicId = useMemo(() => (sessionId ? buildAgentSessionTopicId(sessionId) : ''), [sessionId])
  const streamTopicId = useAgentSessionStreamTopic(sessionId)
  const {
    messages: uiMessages,
    replyHistory,
    historyActions,
    getMessageSiblings,
    setActiveBranch,
    persistedPartsByMessageId,
    isLoading,
    hasOlder,
    loadOlder,
    selectAllPagination,
    refresh,
    revalidate,
    refreshReservedMessages,
    displayIndex,
    deleteMessage: deleteSessionMessage
  } = useAgentSessionParts(sessionId, {
    enabled: sessionMessagesEnabled,
    fetchOnMount: sessionHistoryFetchOnMount
  })
  const latestUiMessagesRef = useRef(uiMessages)
  latestUiMessagesRef.current = uiMessages
  // Exact failed inputs keyed by recovery toast id. Retry resubmits the stored
  // payload so a stale history (or duplicate text with different attachments)
  // can never redirect Retry to an older row. When the failed input was
  // already persisted by Main (busy rejection), its row id is kept alongside
  // so Retry can ask Main to reuse that row instead of duplicating it.
  const failedInputsRef = useRef(new Map<string, { input: AgentTurnInput; persistedUserMessageId?: string }>())
  // The Retry currently in flight, keyed by the toast message it was launched
  // from. A Retry rebuilt after its own turn fails (the toast layer reuses the
  // original callback/message) must still learn that turn's persisted row when
  // that turn is itself busy-rejected, so the next click reuses that row
  // instead of appending another duplicate user row (A → B → C chain).
  const pendingRetryRef = useRef<PendingRetry | undefined>(undefined)
  // Authoritative persisted skeletons delivered by admission acknowledgements,
  // keyed by message id. A busy terminal event carries the persisted user row id
  // (`parentId`), but that row may not have reached renderer history yet when the
  // post-admission refresh is slow or fails. Resolving Retry from the ack instead
  // of failing keeps the busy recovery available (#26463). Entries are tagged
  // with the owning session: this hook stays mounted across session switches,
  // and a same-text send in another session must never resolve to this row.
  const ackReservedRef = useRef(new Map<string, { sessionId: string; message: CherryUIMessage }>())

  // Session-scoped retry state: switching sessions abandons the previous
  // session's failed inputs and in-flight retry identity so a Retry there can
  // never name a row (or consume a terminal event) from the old session.
  const retrySessionRef = useRef(sessionId)
  useLayoutEffect(() => {
    if (retrySessionRef.current === sessionId) return
    retrySessionRef.current = sessionId
    ackReservedRef.current.clear()
    failedInputsRef.current.clear()
    pendingRetryRef.current = undefined
  }, [sessionId])

  useLayoutEffect(() => {
    if (!sessionMessagesEnabled || reservedMessages.length === 0) return
    void refreshReservedMessages(reservedMessages.map(({ id }) => id)).catch((error) =>
      logger.warn('Could not refresh reserved history rows', { error })
    )
  }, [reservedMessages, refreshReservedMessages, sessionMessagesEnabled])

  const { activeExecutions, stop, projection } = useChatWithHistory(streamTopicId, refresh)
  const ensureConversation = useCallback(() => ({ topicId: sessionTopicId }), [sessionTopicId])
  const buildStreamRequest = useCallback(
    (input: AgentTurnInput, conversation: { topicId: string }): AiStreamOpenRequest =>
      buildAgentSubmitStreamRequest(conversation.topicId, input),
    []
  )
  const { send } = useConversationTurnController<AgentTurnInput, { topicId: string }>({
    scopeKey: sessionTopicId,
    onRollback: refresh,
    ensureConversation,
    buildStreamRequest,
    onAccepted: async (ack, input) => {
      // Bind the in-flight Retry to the identity Main admitted: the persisted
      // user row (also the only identity a queued retry gets — its assistant
      // row and attempt are allocated later) plus, when an assistant row was
      // reserved, its execution. A later unrelated completion must not consume
      // the pending retry or its rebuilt toast is left naming the stale row.
      const pendingRetry = pendingRetryRef.current
      if (pendingRetry && pendingRetry.input === input) {
        const reservedUser = ack.reservedMessages?.find((message) => message?.role === 'user')
        if (reservedUser?.id) pendingRetry.userMessageId = reservedUser.id
        const reservedAssistant = ack.reservedMessages?.find((message) => message?.role === 'assistant')
        if (reservedAssistant?.id) {
          pendingRetry.assistantMessageId = reservedAssistant.id
          const execution = ack.activeExecutions?.find(
            (candidate) => candidate.anchorMessageId === reservedAssistant.id
          )
          if (execution) {
            pendingRetry.attemptId = execution.attemptId
            pendingRetry.executionId = execution.executionId
          }
        }
        // Reconcile busy terminals that beat this ack: only one matching the
        // identity just bound belongs to this Retry; anything else was an
        // unrelated turn finishing busy and is dropped with the stash.
        const earlyBusyEvents = pendingRetry.earlyBusyEvents
        pendingRetry.earlyBusyEvents = undefined
        const earlyMatch = earlyBusyEvents?.find(({ executionId, event }) =>
          pendingRetryMatches(pendingRetry, executionId, event)
        )
        if (earlyMatch && pendingRetryRef.current === pendingRetry) {
          pendingRetryRef.current = undefined
          const { event } = earlyMatch
          if (event.isError && event.userMessageId && isBusyTerminalError(event.message.parts)) {
            const entry = { input: pendingRetry.input, persistedUserMessageId: event.userMessageId }
            rememberFailedInput(failedInputsRef.current, pendingRetry.sourceMessageId, entry)
            if (event.message.id) rememberFailedInput(failedInputsRef.current, event.message.id, entry)
          }
        }
      }
      errorToastsRef.current?.track(ack.activeExecutions, ack.reservedMessages)
      // Cache the authoritative persisted skeletons before the history refresh:
      // a slow or failed refresh must not leave a later busy Retry without the
      // exact persisted input it needs.
      if (ack.reservedMessages?.length) {
        for (const reserved of ack.reservedMessages) {
          if (reserved?.id) ackReservedRef.current.set(reserved.id, { sessionId, message: reserved })
        }
        while (ackReservedRef.current.size > 50) {
          const oldest = ackReservedRef.current.keys().next().value
          if (!oldest) break
          ackReservedRef.current.delete(oldest)
        }
      }
      // Post-admission refresh only converges local caches. A refresh failure must
      // not masquerade as a submit failure: the turn is already admitted, and
      // routing it through submit recovery would offer Retry for an input Main
      // already accepted (risking a duplicate user row on resubmit).
      try {
        if (input.editTarget || input.options?.body?.resendUnsentMessageId) await revalidate()
        else if (ack.reservedMessages?.length) await refreshReservedMessages(ack.reservedMessages.map(({ id }) => id))
      } catch (error) {
        logger.warn('Could not refresh session history after an accepted turn', { error })
      }
    },
    onError: (error, input) => {
      const reason = aiStreamAdmissionReason(error)
      if (reason === 'AGENT_PROVIDER_DISABLED' || reason === 'AGENT_MODEL_DISABLED') {
        const selected = modelId && parseUniqueModelId(modelId)
        toast.warning({
          title:
            reason === 'AGENT_PROVIDER_DISABLED'
              ? t('error.provider_disabled')
              : t('settings.doctor.error_category.model'),
          description: selected?.modelId,
          action: {
            label: t('toast.error.configure'),
            onClick: () =>
              openSettingsTab(
                selected ? `/settings/provider?id=${encodeURIComponent(selected.providerId)}` : '/settings/provider'
              )
          }
        })
        return
      }
      if (input.editTarget) {
        reportEditError(error, input.editTarget.messageId)
        return
      }
      // Busy rejections need `message.metadata.parentId` for the Retry guard.
      // The turn controller only hands us the failed input, so anchor the toast
      // to the latest matching user row when the text positively identifies it.
      // A file-only send (empty text) never guesses: it keeps a retry backed by
      // the exact stored payload instead of risking a wrong row. Retry itself
      // resubmits the stored input, so stale history cannot redirect it.
      const users = latestUiMessagesRef.current.filter((item) => item.role === 'user')
      const inputText = (input.text ?? '').trim()
      const match = inputText
        ? [...users].reverse().find((item) => userMessageText(item.parts) === inputText)
        : undefined
      // History may lag the admission acknowledgement: fall back to the exact
      // persisted skeleton so Retry still knows which saved row to reuse. Only
      // this session's ack rows may match — the text search would otherwise
      // borrow a same-text row acknowledged in a previously shown session.
      const ackMatch =
        !match && inputText
          ? [...ackReservedRef.current.values()]
              .reverse()
              .find(
                (entry) =>
                  entry.sessionId === sessionId &&
                  entry.message.role === 'user' &&
                  userMessageText(entry.message.parts) === inputText
              )
          : undefined
      const persistedUserMessageId = match?.id ?? ackMatch?.message.id
      const recoveryId = `busy-retry:${persistedUserMessageId ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`}`
      failedInputsRef.current.set(recoveryId, { input, persistedUserMessageId })
      if (failedInputsRef.current.size > 20) {
        const oldest = failedInputsRef.current.keys().next().value
        if (oldest) failedInputsRef.current.delete(oldest)
      }
      const recoveryMessage = {
        id: recoveryId,
        role: 'assistant',
        parts: [],
        metadata: { parentId: persistedUserMessageId ?? recoveryId }
      } as unknown as CherryUIMessage
      void errorToastsRef.current?.report(error, modelId, recoveryMessage)
    },
    openStream: async (request, input) => {
      if (!input.editTarget || request.trigger !== 'submit-message') return ipcApi.request('ai.stream.open', request)
      return ipcApi.request('ai.agent.session.edit_resend', {
        sessionId,
        target: { messageId: input.editTarget.messageId, version: input.editTarget.version },
        userMessageParts: request.userMessageParts,
        reasoningEffort: request.reasoningEffort,
        serviceTier: request.serviceTier,
        fastMode: request.fastMode
      })
    }
  })
  const sendMessage = useCallback(
    async (message?: { text: string }, options?: AgentSendOptions) => {
      return send({ text: message?.text ?? '', options })
    },
    [send]
  )
  const deleteMessage = useCallback(
    async (messageId: string) => {
      await deleteSessionMessage(messageId)
      invalidateCachedMessageUiStates([messageId])
    },
    [deleteSessionMessage]
  )

  const handleExecutionFinish = useCallback(
    (executionId: string, event: ExecutionFinishEvent) => {
      // Chained Retry: the turn launched by the previous Retry click was
      // itself busy-rejected after Main persisted its input. Record that
      // row against the original toast message (and this reply) so the
      // rebuilt toast's next Retry reuses it in place instead of
      // appending a duplicate user row for the same input. Only the retry's
      // own terminal event may consume it: an unrelated completion (e.g. the
      // turn ahead of a queued retry) leaves it pending for its own turn. A
      // busy terminal arriving before the ack binds any identity is stashed
      // for reconciliation in `onAccepted` — accepting it blind here would
      // let another turn's busy finish inherit this Retry's payload.
      const pendingRetry = pendingRetryRef.current
      if (pendingRetry && !isBoundPendingRetry(pendingRetry)) {
        if (event.isError && isBusyTerminalError(event.message.parts)) {
          const earlyBusyEvents = (pendingRetry.earlyBusyEvents ??= [])
          earlyBusyEvents.push({ executionId, event })
          while (earlyBusyEvents.length > 5) earlyBusyEvents.shift()
        }
      } else if (pendingRetry && pendingRetryMatches(pendingRetry, executionId, event)) {
        pendingRetryRef.current = undefined
        if (event.isError && event.userMessageId && isBusyTerminalError(event.message.parts)) {
          const entry = { input: pendingRetry.input, persistedUserMessageId: event.userMessageId }
          rememberFailedInput(failedInputsRef.current, pendingRetry.sourceMessageId, entry)
          if (event.message.id) rememberFailedInput(failedInputsRef.current, event.message.id, entry)
        }
      }
      const projectedMessage = latestUiMessagesRef.current.find((message) => message.id === event.message.id)
      const turnOrigin =
        cacheService.getShared(AGENT_SESSION_TURN_ORIGIN_CACHE_KEY(sessionId, event.message.id)) ??
        projectedMessage?.metadata?.turnOrigin ??
        event.message.metadata?.turnOrigin
      void autoReadService.consume({
        enabled: autoReadEnabled,
        message: event.message,
        attemptId: event.attemptId,
        isAbort: event.isAbort,
        isError: event.isError,
        eligible: !turnOrigin
      })
    },
    [autoReadEnabled, sessionId]
  )
  const { status, isPending } = useTopicStreamStatus(streamTopicId)
  const liveAssistants = useHistoryReplies(
    projection,
    activeExecutions,
    replyHistory,
    sessionMessagesEnabled ? status : undefined
  )
  useTopicSpeech(streamTopicId, activeExecutions, autoReadEnabled, (_executionId, event) => {
    const messageId = event.type === 'snapshot' ? event.message.id : event.messageId
    const turnOrigin =
      cacheService.getShared(AGENT_SESSION_TURN_ORIGIN_CACHE_KEY(sessionId, messageId)) ??
      (event.type === 'snapshot' ? event.message.metadata?.turnOrigin : event.turnOrigin)
    autoReadService.update({ ...event, enabled: autoReadEnabled, scope: streamTopicId, eligible: !turnOrigin })
  })
  useTopicCompletion(streamTopicId, activeExecutions, (executionId, event) => {
    errorToastsRef.current?.onFinish(executionId, event)
    handleExecutionFinish(executionId, event)
  })
  const historyPartsByMessageId = useMemo(
    () => (optimisticMessages ? createPartsByMessageId(optimisticMessages) : persistedPartsByMessageId),
    [optimisticMessages, persistedPartsByMessageId]
  )
  const partsByMessageId = useMemo(
    () => replyParts(historyPartsByMessageId, liveAssistants),
    [historyPartsByMessageId, liveAssistants]
  )
  const liveMessageIds = useStableStringArray(activeReplyIds(activeExecutions, liveAssistants))
  const streamingLayers = useMemo(
    () => ({ historyPartsByMessageId: historyPartsByMessageId, liveMessageIds }),
    [historyPartsByMessageId, liveMessageIds]
  )
  const [optimisticAskUserQuestionInputsByToolCallId, setOptimisticAskUserQuestionInputsByToolCallId] = useState<
    Record<string, unknown>
  >({})

  // Ref-guarded against <Activity> re-show: hide/show re-runs this effect with
  // an unchanged streamTopicId, and the fresh {} literal would defeat React's
  // setState bail-out and force a re-render on every tab switch.
  const optimisticInputsResetTopicIdRef = useRef(streamTopicId)
  useEffect(() => {
    if (optimisticInputsResetTopicIdRef.current === streamTopicId) return
    optimisticInputsResetTopicIdRef.current = streamTopicId
    setOptimisticAskUserQuestionInputsByToolCallId({})
  }, [streamTopicId])

  const approvalParts = useAgentToolParts(
    Object.keys(optimisticAskUserQuestionInputsByToolCallId).length ? sessionId : undefined,
    partsByMessageId,
    isAskUserQuestionPart
  )
  useEffect(() => {
    setOptimisticAskUserQuestionInputsByToolCallId((current) => {
      let next = current
      let changed = false
      for (const toolCallId of Object.keys(current)) {
        const sourcePart = findAskUserQuestionPartByCallId(approvalParts, toolCallId)
        if (!sourcePart || !hasAskUserQuestionAnswers(sourcePart)) continue
        if (!changed) {
          next = { ...current }
          changed = true
        }
        delete next[toolCallId]
      }
      return changed ? next : current
    })
  }, [approvalParts])

  const removeOptimisticAskUserQuestionInput = useCallback((toolCallId: string) => {
    setOptimisticAskUserQuestionInputsByToolCallId((current) => {
      if (!(toolCallId in current)) return current
      const next = { ...current }
      delete next[toolCallId]
      return next
    })
  }, [])

  const displayMessages = useMemo(
    () => optimisticMessages ?? mergeLiveReplies(uiMessages, liveAssistants, displayIndex, 'omit'),
    [displayIndex, liveAssistants, optimisticMessages, uiMessages]
  )

  const respondToolApproval = useCallback(
    async (input: MessageToolApprovalInput) => {
      const { match, approved, reason, updatedInput } = input
      const approvalId = match.approvalId
      const optimisticToolCallId = isAskUserQuestionApprovalResponse(input) ? match.toolCallId : undefined

      if (optimisticToolCallId) {
        setOptimisticAskUserQuestionInputsByToolCallId((current) => ({
          ...current,
          [optimisticToolCallId]: input.updatedInput
        }))
      }

      const approvalTurnId =
        input.denialDelivery === 'followUp'
          ? cacheService.getShared(`topic.stream.statuses.${streamTopicId}`)?.turnId
          : undefined
      let result: AiToolApprovalRespondResponse
      try {
        result = await ipcApi.request('ai.tool.respond_approval', {
          approvalId,
          approved,
          reason,
          updatedInput,
          topicId: streamTopicId,
          anchorId: match.messageId
        })
      } catch (error) {
        if (optimisticToolCallId) removeOptimisticAskUserQuestionInput(optimisticToolCallId)
        throw error
      }

      if (!result.ok) {
        if (optimisticToolCallId) removeOptimisticAskUserQuestionInput(optimisticToolCallId)
        if (result.reason !== 'undelivered') throw new Error('Tool approval response was not accepted')
      }
      const instruction = result.ok && !approved && input.denialDelivery ? reason?.trim() : undefined
      const text =
        !result.ok && isAskUserQuestionApprovalResponse(input)
          ? formatAskUserQuestionAnswerMessage(input.updatedInput)
          : instruction
      if (text) {
        try {
          if (instruction && input.denialDelivery === 'followUp')
            await waitForApprovalTurnEnd(streamTopicId, approvalTurnId)
          if (!(await sendMessage({ text }))) throw new Error('Answer message was not accepted')
        } catch (error) {
          handOffAgentDraft(sessionId, { text, tokens: [], files: [], knowledgeBaseIds: [] })
          throw error
        }
      }
      await refresh()
    },
    [refresh, removeOptimisticAskUserQuestionInput, sendMessage, sessionId, streamTopicId]
  )
  const toolApprovalComposerOverrides = useToolApprovalComposerOverrides({
    topicId: streamTopicId,
    partsByMessageId,
    persistedPartsByMessageId,
    streamingLayers,
    onRespond: respondToolApproval,
    agentName,
    localPresetId,
    permissionRequestComponent
  })

  const readiness = useAgentSessionReadiness(sessionId)
  const editBusy = isPending || readiness.busy || editPending || toolApprovalComposerOverrides.length > 0
  const turnBusy =
    isPending ||
    editPending ||
    toolApprovalComposerOverrides.length > 0 ||
    isAgentSessionReadinessBlockingScope(readiness, 'foreground') ||
    (readiness.busy && readiness.reason === 'pending_approval')
  const trimBusy =
    isPending ||
    editPending ||
    toolApprovalComposerOverrides.length > 0 ||
    isAgentSessionReadinessBlockingScope(readiness, 'runtime')
  const editBusyRef = useLatest(editBusy)
  const editingRef = useLatest(editing)
  const getMessageSiblingsRef = useLatest(getMessageSiblings)
  const cancelEditing = useCallback(() => {
    if (!editRequestRef.current) setEditDraft(undefined)
  }, [])
  const startEditing = useCallback(
    async (messageId: string) => {
      if (editBusyRef.current || editRequestRef.current || editingRef.current) return
      editRequestRef.current = true
      setEditPending(true)
      try {
        const draft = await ipcApi.request('ai.agent.session.edit_target', { sessionId, messageId })
        if (currentSessionRef.current === sessionId && !editingRef.current) {
          setEditDraft({ ...draft, parts: stripEditDraftMetadata(stripContextHandoffPart(draft.parts)), sessionId })
        }
      } catch (error) {
        if (currentSessionRef.current === sessionId) reportEditError(error, messageId)
      } finally {
        editRequestRef.current = false
        setEditPending(false)
      }
    },
    [editBusyRef, editingRef, reportEditError, sessionId]
  )
  const resendEditedMessage = useCallback<AgentChatRuntimeState['sendMessage']>(
    async (message, options) => {
      if (!editing || editBusy || editRequestRef.current) return false
      editRequestRef.current = true
      setEditPending(true)
      const input = { text: message?.text ?? '', options, editTarget: editing }
      const activation = editActivationRef.current
      try {
        const confirmed = await popup.confirm({
          title: t('agent.edit_resend.save'),
          content: t('agent.edit_resend.warning'),
          okText: t('agent.edit_resend.save'),
          cancelText: t('common.cancel'),
          okButtonProps: { danger: true }
        })
        if (!confirmed || editActivationRef.current !== activation || currentSessionRef.current !== sessionId)
          return false
        const historyMessages = latestUiMessagesRef.current
        const index = historyMessages.findIndex((item) => item.id === editing.messageId)
        if (index >= 0) {
          setResendingHistory({
            sessionId,
            messages: [
              ...historyMessages.slice(0, index),
              { ...historyMessages[index], parts: getAgentTurnParts(input) }
            ]
          })
        }
        const sent = await send(input)
        if (sent && currentSessionRef.current === sessionId) setEditDraft(undefined)
        return sent
      } catch (error) {
        if (currentSessionRef.current === sessionId) reportEditError(error, editing.messageId)
        return false
      } finally {
        setResendingHistory(undefined)
        editRequestRef.current = false
        setEditPending(false)
      }
    },
    [editBusy, editing, reportEditError, send, sessionId, t]
  )

  const retryMessage = useCallback(
    async (messageId: string, failedAssistantMessageId?: string) => {
      if (editBusyRef.current || editRequestRef.current || editingRef.current) return false
      editRequestRef.current = true
      setEditPending(true)
      const activation = editActivationRef.current
      try {
        const draft = await ipcApi.request('ai.agent.session.edit_target', { sessionId, messageId })
        if (editActivationRef.current !== activation || currentSessionRef.current !== sessionId || editingRef.current)
          return false
        const historyMessages = latestUiMessagesRef.current
        const index = historyMessages.findIndex((item) => item.id === draft.messageId)
        const targetMessage = index >= 0 ? historyMessages[index] : undefined
        const laterMessages = index >= 0 ? historyMessages.slice(index + 1) : []
        const onlyLater = laterMessages.length === 1 ? laterMessages[0] : undefined
        const replacementScope = draft.replacementScope
        const dbAllowsSkipConfirm =
          replacementScope?.kind === 'none' ||
          (replacementScope?.kind === 'failed_reply' &&
            (!failedAssistantMessageId || replacementScope.messageId === failedAssistantMessageId))
        const isOnlyCurrentFailedReply =
          dbAllowsSkipConfirm &&
          index >= 0 &&
          (laterMessages.length === 0 ||
            (onlyLater !== undefined &&
              onlyLater.role === 'assistant' &&
              onlyLater.metadata?.status === 'error' &&
              (!failedAssistantMessageId || onlyLater.id === failedAssistantMessageId) &&
              (!targetMessage?.timeline?.replyId || onlyLater.id === targetMessage.timeline.replyId) &&
              (!onlyLater.metadata?.parentId || onlyLater.metadata.parentId === draft.messageId) &&
              !getMessageSiblingsRef.current?.(onlyLater.id)))
        if (!isOnlyCurrentFailedReply) {
          const confirmed = await popup.confirm({
            title: t('agent.edit_resend.save'),
            content: t('agent.edit_resend.warning'),
            okText: t('agent.edit_resend.save'),
            cancelText: t('common.cancel'),
            okButtonProps: { danger: true }
          })
          if (
            !confirmed ||
            editActivationRef.current !== activation ||
            currentSessionRef.current !== sessionId ||
            editingRef.current
          )
            return false
        }
        const retryParts = stripContextHandoffPart(draft.parts)
        if (index >= 0) {
          setResendingHistory({
            sessionId,
            messages: [...historyMessages.slice(0, index), { ...historyMessages[index], parts: retryParts }]
          })
        }
        return await send({
          text: '',
          parts: retryParts,
          editTarget: { messageId: draft.messageId, version: draft.version }
        })
      } catch (error) {
        if (currentSessionRef.current === sessionId) reportEditError(error, messageId)
        return false
      } finally {
        setResendingHistory(undefined)
        editRequestRef.current = false
        setEditPending(false)
      }
    },
    [editBusyRef, editingRef, getMessageSiblingsRef, reportEditError, send, sessionId, t]
  )

  const composerContext = useMemo<ComposerContextValue>(
    () => ({
      overrides: toolApprovalComposerOverrides
    }),
    [toolApprovalComposerOverrides]
  )

  const providerQuotaExhausted = useMemo(() => endsWithProviderQuotaError(displayMessages), [displayMessages])
  const suggestSubscriptionModel = shouldSuggestSubscriptionModel(displayMessages)
  // Deliveries live on user messages, which live replies never change; avoid rescanning on every chunk.
  const queuedSessionDeliveries = useStableDeliveries(optimisticMessages ?? uiMessages)
  // Prompt suggestions only apply to an idle conversation; the composer never needs streaming chunks.
  const promptSuggestionMessages = isPending ? undefined : displayMessages

  // Busy rejections (`turn.agent_busy`) surface with a Retry action. Retry
  // resubmits the exact failed payload captured at failure time so attachments
  // survive and stale history (or duplicate text) cannot redirect it (#26463).
  const retryFailedAgentMessage = useCallback(
    async (message: CherryUIMessage, _modelId: UniqueModelId): Promise<void> => {
      // Exact-id lookup only: the toast anchor id first, then its persisted
      // user row (a queued turn's input is cached under the user row before
      // its assistant row exists). Never a text search across sessions.
      const messageParentId = message.metadata?.parentId ?? undefined
      const storedEntry =
        failedInputsRef.current.get(message.id) ??
        (messageParentId ? failedInputsRef.current.get(messageParentId) : undefined)
      const stored = storedEntry?.input
      const storedParts = stored ? getAgentTurnParts(stored) : undefined
      const storedText = (stored?.text ?? '').trim()
      if (stored && storedParts && storedParts.length > 0) {
        const hasNonText = storedParts.some((part) => part.type !== 'text')
        if (storedText || hasNonText) {
          // When Main already persisted this input before rejecting it as
          // busy, name the saved row so Main reuses it in place instead of
          // appending a duplicate user row for the same input (#26463).
          const resendUnsentMessageId =
            resendUnsentMessageIdFor(storedEntry.persistedUserMessageId) ??
            resendUnsentMessageIdFor(message.metadata?.parentId)
          const retryInput: AgentTurnInput = {
            text: storedText,
            options: {
              ...stored.options,
              body: {
                ...stored.options?.body,
                userMessageParts: storedParts,
                ...(resendUnsentMessageId ? { resendUnsentMessageId } : {})
              } as unknown as AgentSendOptions['body']
            }
          }
          // Seed the row Main will reuse in place so this Retry is bound from
          // the start: another turn's early busy finish cannot be mistaken
          // for this Retry's own before the ack arrives.
          const pendingRetry: PendingRetry = {
            sourceMessageId: message.id,
            input: retryInput,
            ...(resendUnsentMessageId ? { userMessageId: resendUnsentMessageId } : {})
          }
          pendingRetryRef.current = pendingRetry
          // `throwOnError` preserves the real blocked reason (write quiesce,
          // unavailable workspace, …) instead of an invented busy diagnosis;
          // the stored payload stays cached either way for the next click.
          let accepted: boolean
          try {
            accepted = await send(retryInput, { throwOnError: true })
          } catch (error) {
            if (pendingRetryRef.current === pendingRetry) pendingRetryRef.current = undefined
            throw error
          }
          if (!accepted) {
            if (pendingRetryRef.current === pendingRetry) pendingRetryRef.current = undefined
            throw new Error(t('agent.session.retry.not_accepted'))
          }
          // Keep the exact payload cached until Main admits the retry: a blocked
          // retry (`send` returns false without `onError`, e.g. write quiesce) or a
          // still-busy one must leave the stored input in place so the next click
          // resubmits the same parts instead of falling back to an approximate row.
          // A terminal event delivered before this acknowledgement resolves may
          // already have replaced the entry with the newly persisted row; only
          // remove the exact entry this send consumed.
          if (failedInputsRef.current.get(message.id) === storedEntry) failedInputsRef.current.delete(message.id)
          if (messageParentId && failedInputsRef.current.get(messageParentId) === storedEntry)
            failedInputsRef.current.delete(messageParentId)
          return
        }
      }
      const parentId = message.metadata?.parentId
      const userMessage = parentId ? latestUiMessagesRef.current.find((item) => item.id === parentId) : undefined
      // The terminal busy event anchors Retry to the persisted user row id, but the
      // row may not have reached renderer history yet. Fall back to the exact
      // persisted skeleton from the admission acknowledgement (#26463), scoped
      // to the current session so a previous session's ack row cannot resolve.
      const ackEntry = parentId ? ackReservedRef.current.get(parentId) : undefined
      const reservedMessage =
        !userMessage && ackEntry?.sessionId === currentSessionRef.current ? ackEntry.message : undefined
      const sourceMessage = userMessage ?? reservedMessage
      if (!sourceMessage) throw new Error(t('agent.session.retry.original_not_found'))
      const parts = sourceMessage.parts ?? []
      const text = parts
        .filter((part) => part.type === 'text' && typeof (part as { text?: unknown }).text === 'string')
        .map((part) => (part as { text: string }).text)
        .join('\n')
        .trim()
      const hasNonTextPart = parts.some((part) => part.type !== 'text')
      if (parts.length === 0 || (!text && !hasNonTextPart)) throw new Error(t('agent.session.retry.original_not_found'))
      // `sourceMessage` is the very row Main persisted before the busy
      // rejection; naming it lets Main reuse it instead of duplicating it.
      const resendUnsentMessageId = resendUnsentMessageIdFor(sourceMessage.id)
      // Rebuilding from persisted parts alone would silently reset the turn
      // controls Main froze for the failed assistant row (reasoning effort,
      // service tier, fast mode) to the agent defaults. Inherit them — first
      // from the frozen `turnOptions` on the failed reply itself (toast anchor,
      // projected history, or this session's ack skeleton), then any cached
      // stored-input body — mirroring chat retry's turnOptions inheritance.
      const projectedAssistant = latestUiMessagesRef.current.find((item) => item.id === message.id)
      const ackAssistantEntry = ackReservedRef.current.get(message.id)
      const turnOptions =
        message.metadata?.turnOptions ??
        projectedAssistant?.metadata?.turnOptions ??
        (ackAssistantEntry?.sessionId === currentSessionRef.current
          ? ackAssistantEntry.message.metadata?.turnOptions
          : undefined)
      const storedBody = storedEntry?.input.options?.body
      const retryInput: AgentTurnInput = {
        text,
        options: {
          body: {
            ...(storedBody?.reasoningEffort !== undefined ? { reasoningEffort: storedBody.reasoningEffort } : {}),
            ...(storedBody?.serviceTier !== undefined ? { serviceTier: storedBody.serviceTier } : {}),
            ...(storedBody?.fastMode !== undefined ? { fastMode: storedBody.fastMode } : {}),
            ...(storedBody?.followUp !== undefined ? { followUp: storedBody.followUp } : {}),
            ...(turnOptions?.reasoningEffort !== undefined ? { reasoningEffort: turnOptions.reasoningEffort } : {}),
            ...(turnOptions?.serviceTier !== undefined ? { serviceTier: turnOptions.serviceTier } : {}),
            ...(turnOptions?.fastMode !== undefined ? { fastMode: turnOptions.fastMode } : {}),
            userMessageParts: parts,
            ...(resendUnsentMessageId ? { resendUnsentMessageId } : {})
          } as unknown as AgentSendOptions['body']
        }
      }
      const pendingRetry: PendingRetry = {
        sourceMessageId: message.id,
        input: retryInput,
        ...(resendUnsentMessageId ? { userMessageId: resendUnsentMessageId } : {})
      }
      pendingRetryRef.current = pendingRetry
      let accepted: boolean
      try {
        accepted = await send(retryInput, { throwOnError: true })
      } catch (error) {
        if (pendingRetryRef.current === pendingRetry) pendingRetryRef.current = undefined
        throw error
      }
      if (!accepted) {
        if (pendingRetryRef.current === pendingRetry) pendingRetryRef.current = undefined
        throw new Error(t('agent.session.retry.not_accepted'))
      }
    },
    [send, t]
  )

  const errorToasts = useConversationErrorToasts(streamTopicId, {
    retry: retryFailedAgentMessage,
    trimContext: canCompact
      ? async () => {
          if (trimBusy) return false
          const result = await ipcApi.request('ai.agent.session.run_slash_command', { sessionId, text: '/compact' })
          return result.accepted
        }
      : undefined
  })
  errorToastsRef.current = errorToasts

  return {
    sessionId,
    uiMessages: displayMessages,
    historyActions,
    getMessageSiblings,
    setActiveBranch,
    partsByMessageId,
    streamingLayers,
    optimisticAskUserQuestionInputsByToolCallId,
    isLoading,
    hasOlder,
    loadOlder,
    selectAllPagination,
    isPending,
    stop,
    sendMessage,
    deleteMessage,
    respondToolApproval,
    composerContext,
    editing,
    readiness,
    editBusy,
    turnBusy,
    startEditing,
    cancelEditing,
    resendEditedMessage,
    retryMessage,
    providerQuotaExhausted,
    suggestSubscriptionModel,
    queuedSessionDeliveries,
    promptSuggestionMessages
  }
}
