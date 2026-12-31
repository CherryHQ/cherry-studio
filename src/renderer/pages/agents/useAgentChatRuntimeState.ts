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
import { excludeComposerDraftTokens } from '@renderer/components/composer/composerDraft'
import {
  getQueuedSessionDeliveries,
  type QueuedSessionDeliveryItem
} from '@renderer/components/composer/queuedSessionDeliveries'
import { shouldSuggestSubscriptionModel } from '@renderer/components/composer/subscriptionModelSuggestion'
import type { ComposerSerializedDraft, ComposerSerializedToken } from '@renderer/components/composer/tokens'
import { useToolApprovalComposerOverrides } from '@renderer/components/composer/useToolApprovalComposerOverrides'
import type { AgentComposerSendOptions } from '@renderer/components/composer/variants/AgentComposer'
import type { PermissionRequestComposerProps } from '@renderer/components/composer/variants/PermissionRequestComposer'
import { cacheService } from '@renderer/data/CacheService'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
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
import { isComposerClipboardTokenKind, isComposerInputTokenKind } from '@renderer/utils/composerTokenPolicy'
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
import {
  getKnowledgeBaseIdsFromParts,
  readCherryMeta,
  stripContextHandoffPart,
  stripEditDraftMetadata
} from '@shared/data/types/uiParts'
import {
  aiErrorCodes,
  agentSessionForkFailureReason,
  aiStreamAdmissionReason,
  isAgentSessionNotFoundError
} from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { ConversationDraft } from '@shared/types/navigation'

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

const KNOWLEDGE_TOKEN_PREFIX = 'knowledge:'

function isRestorableRecoveryToken(token: ComposerSerializedToken, knowledgeScopeIds: ReadonlySet<string>): boolean {
  if (!isComposerClipboardTokenKind(token.kind) || !isComposerInputTokenKind(token.kind)) return false
  if (token.kind === 'file') return false
  if (token.kind === 'knowledge') {
    return (
      token.id.startsWith(KNOWLEDGE_TOKEN_PREFIX) &&
      knowledgeScopeIds.has(token.id.slice(KNOWLEDGE_TOKEN_PREFIX.length))
    )
  }
  return true
}

export function buildRecoveryDraft(input?: AgentTurnInput): ConversationDraft | undefined {
  if (!input) return undefined

  const parts = getAgentTurnParts(input)
  if (parts.length === 0) {
    return input.text ? { text: input.text, tokens: [], files: [], knowledgeBaseIds: [] } : undefined
  }

  const knowledgeBaseIds = getKnowledgeBaseIdsFromParts(parts) ?? []
  const knowledgeScopeIds = new Set(knowledgeBaseIds)
  let text = ''
  const tokens: ComposerSerializedToken[] = []

  for (const part of parts) {
    if (part.type !== 'text') continue
    const composer = readCherryMeta(part)?.composer
    const rawDraft: ComposerSerializedDraft = {
      text: part.text,
      tokens: composer?.tokens ? composer.tokens.map((token) => ({ ...token })) : []
    }
    const cleaned = excludeComposerDraftTokens(
      rawDraft,
      (token) => !isRestorableRecoveryToken(token, knowledgeScopeIds)
    )
    if (!cleaned.text && cleaned.tokens.length === 0) continue

    const separator = text && cleaned.text ? '\n\n' : ''
    const textOffset = text.length + separator.length
    const tokenIndexOffset = tokens.length
    text += separator + cleaned.text
    tokens.push(
      ...cleaned.tokens.map((token, index) => ({
        ...token,
        index: tokenIndexOffset + index,
        textOffset: token.textOffset + textOffset
      }))
    )
  }

  if (!text && tokens.length === 0 && knowledgeBaseIds.length === 0) return undefined
  return { text, tokens, files: [], knowledgeBaseIds }
}

interface SessionNotFoundDeps {
  sessionId: string
  t: (key: string) => string
  invalidateCache: (keys: string[]) => Promise<unknown>
  onCreateEmptySession?: () => void | Promise<unknown>
  clearEditDraft: () => void
}

function notifyAgentSessionNotFound(deps: SessionNotFoundDeps, input?: AgentTurnInput): void {
  deps.clearEditDraft()
  const recoveryDraft = buildRecoveryDraft(input)
  const createNewSession = deps.onCreateEmptySession
  const toastKey = `agent-session-deleted:${deps.sessionId}`
  toast.warning({
    key: toastKey,
    title: deps.t('agent.session.error.deleted'),
    description: deps.t('agent.session.error.deleted_description'),
    timeout: createNewSession ? 0 : undefined,
    action: createNewSession
      ? {
          label: deps.t('agent.session.new'),
          onClick: async () => {
            toast.closeToast(toastKey)
            const created = await createNewSession()
            const createdId =
              created && typeof created === 'object' && 'id' in created && typeof created.id === 'string'
                ? created.id
                : undefined
            if (createdId && recoveryDraft) {
              handOffAgentDraft(createdId, recoveryDraft)
            }
          }
        }
      : undefined
  })
  void deps.invalidateCache(['/agent-sessions', `/agent-sessions/${deps.sessionId}`]).catch((err) => {
    logger.warn('Failed to invalidate cache after missing agent session', err as Error, {
      sessionId: deps.sessionId
    })
  })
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
  onCreateEmptySession?: () => void | Promise<unknown>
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
  reservedMessages,
  onCreateEmptySession
}: UseAgentChatRuntimeStateParams): AgentChatRuntimeState {
  const [autoReadEnabled] = usePreference('feature.voice.auto_read.enabled')
  const { t } = useTranslation()
  const invalidateCache = useInvalidateCache()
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
  const sessionNotFoundRef = useLatest<SessionNotFoundDeps>({
    sessionId,
    t,
    invalidateCache,
    onCreateEmptySession,
    clearEditDraft: () => setEditDraft(undefined)
  })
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
    onRollback: (error) => (isAgentSessionNotFoundError(error) ? undefined : refresh()),
    ensureConversation,
    buildStreamRequest,
    onAccepted: async (ack, input) => {
      errorToastsRef.current?.track(ack.activeExecutions, ack.reservedMessages)
      if (input.editTarget || input.options?.body?.resendUnsentMessageId) await revalidate()
      else if (ack.reservedMessages?.length) await refreshReservedMessages(ack.reservedMessages.map(({ id }) => id))
    },
    onError: (error, input) => {
      if (isAgentSessionNotFoundError(error)) {
        notifyAgentSessionNotFound(sessionNotFoundRef.current, input)
        return
      }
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
      if (input.editTarget) reportEditError(error, input.editTarget.messageId)
      else void errorToastsRef.current?.report(error, modelId)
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
    (_executionId: string, event: ExecutionFinishEvent) => {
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
        if (currentSessionRef.current === sessionId) {
          if (isAgentSessionNotFoundError(error)) notifyAgentSessionNotFound(sessionNotFoundRef.current)
          else reportEditError(error, messageId)
        }
      } finally {
        editRequestRef.current = false
        setEditPending(false)
      }
    },
    [editBusyRef, editingRef, reportEditError, sessionId, sessionNotFoundRef]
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
        if (currentSessionRef.current === sessionId) {
          if (isAgentSessionNotFoundError(error)) notifyAgentSessionNotFound(sessionNotFoundRef.current)
          else reportEditError(error, messageId)
        }
        return false
      } finally {
        setResendingHistory(undefined)
        editRequestRef.current = false
        setEditPending(false)
      }
    },
    [editBusyRef, editingRef, getMessageSiblingsRef, reportEditError, send, sessionId, sessionNotFoundRef, t]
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

  const errorToasts = useConversationErrorToasts(streamTopicId, {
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
