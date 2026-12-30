/**
 * Owns `agent-session:{id}` topics. Reads state from sessions /
 * agents, persists through `agentSessionMessageService`, single-model
 * only (no selector fan-out), passes `userMessage` for the inject path.
 */

import type { UIMessage } from 'ai'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import {
  AgentSessionDeliveryRoutingError,
  agentSessionMessageService,
  type ExpectedAgent
} from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { reserveLocalBranchTx } from '@main/ai/agentSession/localContext'
import { resolveTargetAgentRuntime } from '@main/ai/agentSession/sessionTransition'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import { reserveClaudeBranchTx } from '@main/ai/runtime/claudeCode'
import { reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { topicNamingService } from '@main/services/TopicNamingService'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { type ExecutionId, getProviderModelId } from '@shared/ai/executionIdentity'
import { getLocalAgentProtocol, isLocalAgentPlaceholderTitle } from '@shared/ai/localAgent'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type {
  AssistantTurnOptions,
  CherryMessagePart,
  CherryUIMessage,
  MessageSnapshot
} from '@shared/data/types/message'
import { parseUniqueModelId, type ServiceTierSelection, type UniqueModelId } from '@shared/data/types/model'
import { getKnowledgeBaseIdsFromParts, stripContextHandoffPart } from '@shared/data/types/uiParts'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { extractHttpStatus, isBusyErrorMessage } from '@shared/utils/errorCategory'

import { validateEditedInput } from '../../agentSession/editInput'
import {
  saveMessageWithDeferredToolMedia,
  saveMessagesTxWithoutToolMedia
} from '../../agentSession/persistence/AgentSessionMessageWriter'
import { applyTurnInputAttributes, startAiChildTurnSpan } from '../../observability'
import { runtimeDriverRegistry } from '../../runtime/registry'
import { AiStreamAdmissionError } from '../admission'
import { hasRenderableTurnContent } from '../persistence/PersistenceBackend'
import type { StreamListener } from '../types'
import type { ChatContextProvider, DispatchContext, PreparedDispatch } from './ChatContextProvider'
import type { MainDispatchRequest } from './dispatch'

function toReservedAgentUIMessage(row: AgentSessionMessageEntity): CherryUIMessage {
  return {
    id: row.id,
    role: row.role,
    parts: row.data.parts ?? [],
    metadata: {
      status: row.status,
      createdAt: row.createdAt,
      modelId: row.modelId ?? undefined,
      turnOptions: row.data.turnOptions ?? undefined,
      messageSnapshot: row.messageSnapshot ?? undefined,
      delivery: row.delivery ?? undefined,
      ...(row.data.wakeupKind ? { wakeupKind: row.data.wakeupKind } : {}),
      stats: row.stats ?? undefined,
      ...(row.stats?.totalTokens ? { totalTokens: row.stats.totalTokens } : {})
    }
  }
}

/**
 * A reply only proves its turn was never admitted when the terminal
 * structured error itself is the busy rejection and no admitted output
 * survives alongside it. Assistant prose is never evidence: an admitted
 * turn can quote "still generating" / `turn.agent_busy` and then fail with
 * an unrelated network interruption, and reusing its user row would drop
 * the partial reply (persistence keeps admitted output next to the
 * structured `data-error` part appended by `PersistenceListener`).
 */
function isBusyRejectedReply(parts: CherryMessagePart[] | undefined): boolean {
  const list = parts ?? []
  const terminalError = [...list].reverse().find((part) => part.type === 'data-error')
  if (!terminalError || terminalError.type !== 'data-error') return false
  const data = terminalError.data as Record<string, unknown> | undefined
  // An authoritative provider HTTP status (429 rate limit, 503 server, …) already
  // has its own diagnosis: busy-looking wording inside such a failure is the
  // provider's message, not proof the native runtime never admitted the turn,
  // so it must never authorize deleting the reply.
  const status = typeof data?.statusCode === 'number' ? data.statusCode : (data?.status as number | undefined)
  if (typeof status === 'number' && status >= 400) return false
  try {
    if (extractHttpStatus(JSON.stringify(data ?? {})) !== undefined) return false
  } catch {
    // Non-serializable data cannot carry a recoverable status either.
  }
  let busy = data?.providerErrorCategory === 'busy'
  if (!busy) {
    try {
      busy = isBusyErrorMessage(JSON.stringify(data ?? {}))
    } catch {
      busy = false
    }
  }
  if (!busy) return false
  return !hasRenderableTurnContent(list.filter((part) => part.type !== 'data-error'))
}

export type ValidatedAgentDispatch = {
  sessionId: string
  topicId: string
  agentId: string
  parentMessageId: string
  agentUpdatedAt: string
  agentType: string
  agentName: string
  localProviderId?: string
  /** Parent agent default model — used for optimistic concurrency, not turn routing. */
  agentDefaultModel: UniqueModelId | null
  uniqueModelId: ExecutionId
  reasoningEffort: ReasoningEffortOption
  serviceTier: ServiceTierSelection
  fastMode?: boolean
  headless: boolean
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  /** Undefined resolves the linked source channel; [] intentionally grants no notification recipients. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  wakeupKind?: 'mcp-task' | 'mcp-events'
  messageSnapshot: MessageSnapshot
  userMessageId: string
  userMessageParts: CherryMessagePart[]
  deliveryMessage?: AgentSessionMessageEntity
  /**
   * Paused unsent input to replace, or — when `replyId` is set — a persisted
   * user row whose native admission was rejected as busy. The latter is reused
   * in place (its error reply is dropped) so Retry leaves exactly one user row.
   */
  resendUnsent?: Pick<AgentSessionMessageEntity, 'id' | 'updatedAt'> & {
    replyId?: string
    /** Busy-rejected row snapshot from validation, reused in place at persist time. */
    userMessage?: AgentSessionMessageEntity
    bindingContextId?: string | null
  }
  shouldAutoNameInitialTurn: boolean
}

export type PersistedAgentDispatch = {
  validated: ValidatedAgentDispatch
  assistantMessageId: string
  traceId: string
  userMessage: AgentSessionMessageEntity
  savedMessages: AgentSessionMessageEntity[]
}

export interface AgentSessionTurnAuthority {
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  /** Undefined resolves the linked source channel; [] intentionally grants no notification recipients. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  wakeupKind?: 'mcp-task' | 'mcp-events'
}

export class AgentChatContextProvider implements ChatContextProvider {
  readonly name = 'agent-session'
  readonly isPersistentConversation = true

  canHandle(topicId: string): boolean {
    return isAgentSessionTopic(topicId)
  }

  async validateDispatch(
    req: MainDispatchRequest,
    authority: AgentSessionTurnAuthority = {}
  ): Promise<ValidatedAgentDispatch> {
    if (req.trigger !== 'submit-message' && req.trigger !== 'edit-agent-message') {
      throw new Error(`Agent sessions only support 'submit-message' (got '${req.trigger}')`)
    }

    const sessionId = extractAgentSessionId(req.topicId)
    let session
    try {
      session = agentSessionService.getById(sessionId)
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        throw new AgentSessionDeliveryRoutingError('TARGET_UNAVAILABLE', `Target Session is unavailable: ${sessionId}`)
      }
      throw error
    }
    if (!session.agentId) {
      throw new AgentSessionDeliveryRoutingError(
        'TARGET_UNAVAILABLE',
        `Cannot dispatch on orphan session ${sessionId} — its agent was deleted`
      )
    }

    const agentId = session.agentId
    const agent = agentService.getAgent(agentId)
    if (!agent) {
      throw new AgentSessionDeliveryRoutingError('TARGET_UNAVAILABLE', `Agent not found for Session ${sessionId}`)
    }

    const isHeadless = req.headless === true
    const deliveryMessage = req.agentDeliveryMessage
    if (
      deliveryMessage &&
      (deliveryMessage.sessionId !== sessionId || deliveryMessage.role !== 'user' || !deliveryMessage.delivery)
    ) {
      throw new Error('Invalid durable agent delivery message')
    }

    const supportedModes = AGENT_RUNTIME_CAPABILITIES[agent.type]?.permissionModes ?? []
    if (
      isHeadless &&
      authority.permissionModeOverride &&
      !supportedModes.some((mode) => mode === authority.permissionModeOverride)
    ) {
      throw DataApiErrorFactory.invalidOperation(
        'run channel turn',
        'permission mode is not supported by the agent runtime'
      )
    }
    const deliveryModeOverride = deliveryMessage?.delivery?.permissionModeOverride
    const permissionModeOverride = isHeadless
      ? (authority.permissionModeOverride ??
        (deliveryModeOverride && supportedModes.some((mode) => mode === deliveryModeOverride)
          ? deliveryModeOverride
          : undefined))
      : undefined

    const autoApproveHeadlessTools =
      isHeadless &&
      (authority.autoApproveHeadlessTools === true ||
        (deliveryMessage !== undefined && deliveryMessage.delivery?.autoApproveHeadlessTools !== false))
    const readonlyEventTurn =
      isHeadless && (authority.readonlyEventTurn === true || deliveryMessage?.delivery?.readonlyEventTurn === true)
    const useAgentDefaultModel = isHeadless && !deliveryMessage
    const candidate =
      agent.type === 'local' ? null : useAgentDefaultModel ? agent.model : (session.model ?? agent.model)
    let providerUniqueModelId: UniqueModelId | null = null
    if (candidate) {
      try {
        parseUniqueModelId(candidate)
        providerUniqueModelId = candidate
      } catch {
        providerUniqueModelId = null
      }
    }
    if (!providerUniqueModelId && agent.type !== 'local') {
      throw new AgentSessionDeliveryRoutingError(
        'TARGET_UNAVAILABLE',
        useAgentDefaultModel && session.model
          ? `Agent ${agent.id} has no model configured (scheduled runs use the agent default)`
          : `Agent ${agent.id} has no model configured`
      )
    }

    const driver = runtimeDriverRegistry.getAgentSessionDriver(agent.type)
    if (!driver) {
      throw new AgentSessionDeliveryRoutingError('TARGET_UNAVAILABLE', `Unsupported agent runtime type: ${agent.type}`)
    }
    const providerModel = providerUniqueModelId ? parseUniqueModelId(providerUniqueModelId) : undefined
    // Pi's gateway rejects disabled selections. Check before accepting the draft or replacing history.
    if (agent.type === 'pi-durable' && providerModel) {
      const { providerId, modelId } = providerModel
      if (!providerService.getByProviderId(providerId).isEnabled)
        throw new AiStreamAdmissionError('AGENT_PROVIDER_DISABLED')
      if (!modelService.getByKey(providerId, modelId).isEnabled)
        throw new AiStreamAdmissionError('AGENT_MODEL_DISABLED')
    }
    const parentMessageId = agentSessionMessageService.captureHead(sessionId)
    await driver.validateSession(session, { useAgentDefaultModel })

    const resendId = req.trigger === 'submit-message' ? req.resendUnsentMessageId : undefined
    const unsent = resendId && agentSessionMessageService.getSessionMessage(sessionId, resendId)
    const isPausedUnsent = Boolean(
      unsent && unsent.role === 'user' && unsent.status === 'paused' && !unsent.delivery && !deliveryMessage
    )
    // A busy rejection (`turn.agent_busy`) confirms the native runtime never
    // admitted this already-persisted input: Main saved the user row (and its
    // pending reply) before the prompt was rejected. Retrying such a row as a
    // fresh send would persist a second user row for one input, so recover the
    // saved row in place once its error reply is confirmed busy, still the
    // branch tip, and still the selected head: a Retry toast left visible from
    // a sibling branch must not rewrite the inactive branch — it falls back to
    // a fresh send on the selected branch instead (#26463).
    let busyRejectedReplyId: string | undefined
    if (
      unsent &&
      !isPausedUnsent &&
      !deliveryMessage &&
      unsent.role === 'user' &&
      unsent.status === 'success' &&
      !unsent.delivery
    ) {
      const replyRef = agentSessionMessageService.replyTo(sessionId, unsent.id)
      const reply = replyRef && agentSessionMessageService.getSessionMessage(sessionId, replyRef.id)
      if (
        reply?.role === 'assistant' &&
        reply.status === 'error' &&
        !reply.delivery &&
        isBusyRejectedReply(reply.data?.parts) &&
        parentMessageId === reply.id &&
        agentSessionMessageService.branchTip(sessionId, unsent.id) === reply.id
      ) {
        busyRejectedReplyId = reply.id
      }
    }
    // A named row Main cannot confirm as paused-unsent or busy-rejected (for
    // example a same-text row matched heuristically by the renderer) must not
    // dead-end Retry: a plain successful user row falls back to a fresh send
    // with the caller's parts, exactly as a retry without the id would.
    const freshSendRow = Boolean(
      unsent && unsent.role === 'user' && unsent.status === 'success' && !unsent.delivery && !deliveryMessage
    )
    if (unsent && !isPausedUnsent && !busyRejectedReplyId && !freshSendRow)
      throw DataApiErrorFactory.resourceLocked('Message', unsent.id, 'a changed or already resent input')
    const reusableUnsent = unsent && (isPausedUnsent || busyRejectedReplyId) ? unsent : undefined
    const userMessageParts =
      (reusableUnsent ? reusableUnsent.data.parts : (deliveryMessage?.data.parts ?? req.userMessageParts)) ?? []
    if (
      !deliveryMessage &&
      !AGENT_RUNTIME_CAPABILITIES[agent.type].knowledgeBases &&
      userMessageParts.some((part) => part.type === 'data-knowledge-scope')
    ) {
      throw DataApiErrorFactory.invalidOperation(
        'dispatch agent turn',
        'knowledge bases are not supported by the agent runtime'
      )
    }

    const uniqueModelId: ExecutionId = providerUniqueModelId ?? `runtime:${agent.id}`
    const localRuntime = agent.localRuntime
    const modelName =
      providerUniqueModelId && providerModel
        ? providerUniqueModelId === agent.model
          ? (agent.modelName ?? providerModel.modelId)
          : (modelService
              .getNamesByUniqueIdsTx(application.get('DbService').getDb(), [providerUniqueModelId])
              .get(providerUniqueModelId) ?? providerModel.modelId)
        : undefined
    const shouldAutoNameInitialTurn =
      (deliveryMessage
        ? !agentSessionMessageService.hasSessionMessages(sessionId, deliveryMessage.id)
        : !agentSessionMessageService.hasSessionMessages(sessionId)) ||
      (!session.isNameManuallyEdited && isLocalAgentPlaceholderTitle(session.name, () => localRuntime?.presetId))
    return {
      sessionId,
      // A busy-rejected retry reuses its saved user row, so the row itself is
      // the append anchor; its error reply is dropped at persist time.
      parentMessageId: busyRejectedReplyId && unsent ? unsent.id : parentMessageId,
      topicId: req.topicId,
      agentId,
      agentUpdatedAt: agent.updatedAt,
      agentType: agent.type,
      agentName: agent.name,
      ...(localRuntime ? { localProviderId: localRuntime.providerId } : {}),
      agentDefaultModel: agent.model,
      uniqueModelId,
      reasoningEffort: req.reasoningEffort ?? agent.configuration?.reasoning_effort ?? 'default',
      serviceTier: req.serviceTier ?? agent.configuration?.service_tier ?? 'standard',
      fastMode: req.fastMode,
      headless: isHeadless,
      ...(autoApproveHeadlessTools ? { autoApproveHeadlessTools: true } : {}),
      ...(readonlyEventTurn ? { readonlyEventTurn: true } : {}),
      ...(permissionModeOverride ? { permissionModeOverride } : {}),
      ...(authority.trustedNotifyChannels !== undefined
        ? { trustedNotifyChannels: authority.trustedNotifyChannels }
        : {}),
      ...(authority.wakeupKind ? { wakeupKind: authority.wakeupKind } : {}),
      messageSnapshot: {
        id: agent.id,
        name: agent.name,
        // Normalized effective avatar (mirrors renderer `getAgentAvatar`).
        emoji: agent.configuration?.avatar?.trim() || '🤖',
        ...(agent.avatarFileId ? { avatarFileId: agent.avatarFileId } : {}),
        ...(providerModel
          ? {
              model: {
                id: providerModel.modelId,
                name: modelName ?? providerModel.modelId,
                provider: providerModel.providerId
              }
            }
          : { nativeModel: { runtime: localRuntime ? getLocalAgentProtocol(localRuntime.presetId) : 'local' } })
      },
      // A busy-rejected retry reuses its saved row in place, so that id wins
      // over a caller-supplied fresh id; other fresh sends honor the caller's.
      userMessageId:
        deliveryMessage?.id ?? (busyRejectedReplyId && unsent ? unsent.id : (req.userMessageId ?? uuidv7())),
      userMessageParts,
      ...(deliveryMessage ? { deliveryMessage } : {}),
      ...(reusableUnsent && {
        resendUnsent: {
          id: reusableUnsent.id,
          updatedAt: reusableUnsent.updatedAt,
          ...(busyRejectedReplyId
            ? {
                replyId: busyRejectedReplyId,
                userMessage: reusableUnsent,
                bindingContextId:
                  agentSessionMessageService.inputBinding(sessionId, reusableUnsent.id)?.contextId ?? null
              }
            : {})
        }
      }),
      shouldAutoNameInitialTurn
    }
  }

  persistDispatchTx(
    tx: DbOrTx,
    validated: ValidatedAgentDispatch,
    expectedAgent?: ExpectedAgent,
    intent: 'append' | 'edit' = 'append',
    contextId?: string
  ): PersistedAgentDispatch {
    if (intent === 'append') this.assertAppendable(validated, tx)
    // Freeze the effective turn controls on the assistant row (mirroring
    // regular chat) so a later Retry rebuilt from history inherits the
    // controls this turn actually ran with instead of the agent defaults.
    const turnOptions: AssistantTurnOptions = {
      reasoningEffort: validated.reasoningEffort,
      serviceTier: validated.serviceTier,
      fastMode: validated.fastMode === true
    }
    // Busy-rejected retry: reuse the saved user row in place. Drop only its
    // rejected error reply and open a fresh pending reply under the same row,
    // so the session keeps exactly one user row with the original parts.
    const busyReplyId = intent === 'append' ? validated.resendUnsent?.replyId : undefined
    if (busyReplyId) {
      const userMessage = validated.resendUnsent?.userMessage
      if (!userMessage)
        throw DataApiErrorFactory.resourceLocked(
          'Message',
          validated.userMessageId,
          'a changed or already resent input'
        )
      if (validated.resendUnsent?.bindingContextId)
        agentSessionMessageService.releaseInputBindingTx(
          tx,
          validated.sessionId,
          validated.userMessageId,
          validated.resendUnsent.bindingContextId
        )
      agentSessionMessageService.deleteSessionMessageTx(tx, validated.sessionId, busyReplyId)
      const assistantMessageId = uuidv7()
      const [assistantMessage] = saveMessagesTxWithoutToolMedia(
        tx,
        {
          sessionId: validated.sessionId,
          parentId: validated.userMessageId,
          ...(contextId ? { contextId } : {}),
          messages: [
            {
              id: assistantMessageId,
              role: 'assistant',
              status: 'pending',
              data: { parts: [], turnOptions },
              modelId: getProviderModelId(validated.uniqueModelId),
              messageSnapshot: validated.messageSnapshot
            }
          ]
        },
        expectedAgent
      )
      return {
        validated,
        assistantMessageId,
        traceId: agentSessionService.ensureTraceIdTx(tx, validated.sessionId),
        userMessage,
        savedMessages: [userMessage, assistantMessage]
      }
    }
    const assistantMessageId = uuidv7()
    const savedMessages = saveMessagesTxWithoutToolMedia(
      tx,
      {
        sessionId: validated.sessionId,
        parentId: validated.parentMessageId,
        ...(contextId ? { contextId } : {}),
        messages: [
          {
            id: validated.userMessageId,
            role: 'user',
            status: 'success',
            data: {
              parts: validated.userMessageParts,
              ...(validated.wakeupKind ? { wakeupKind: validated.wakeupKind } : {})
            }
          },
          {
            id: assistantMessageId,
            role: 'assistant',
            status: 'pending',
            data: { parts: [], turnOptions },
            modelId: getProviderModelId(validated.uniqueModelId),
            messageSnapshot: validated.messageSnapshot
          }
        ]
      },
      expectedAgent
    )
    if (validated.resendUnsent)
      agentSessionMessageService.removeResentUnsentMessageTx(tx, validated.sessionId, validated.resendUnsent)
    return {
      validated,
      assistantMessageId,
      traceId: agentSessionService.ensureTraceIdTx(tx, validated.sessionId),
      userMessage: savedMessages[0],
      savedMessages
    }
  }

  private assertAppendable(validated: ValidatedAgentDispatch, tx?: DbOrTx): void {
    if (validated.deliveryMessage) return
    // A busy-rejected retry anchors on its saved user row; the row's rejected
    // error reply must still be the branch tip so nothing was appended after it,
    // and must still be the selected head so the retry cannot rewrite an
    // inactive branch the user has since navigated away from.
    const busyReplyId = validated.resendUnsent?.replyId
    if (busyReplyId) {
      const head = getAgentSessionHead(tx ?? application.get('DbService').getDb(), validated.sessionId)
      if (head !== busyReplyId)
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a changed message branch')
      if (agentSessionMessageService.branchTip(validated.sessionId, validated.parentMessageId, tx) !== busyReplyId)
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a changed message branch')
      return
    }
    if (
      agentSessionMessageService.branchTip(validated.sessionId, validated.parentMessageId, tx) !==
      validated.parentMessageId
    ) {
      throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a changed message branch')
    }
  }

  activateDispatch(persisted: PersistedAgentDispatch, subscriber: StreamListener): PreparedDispatch {
    const { validated, assistantMessageId, traceId, userMessage, savedMessages } = persisted
    if (validated.shouldAutoNameInitialTurn) {
      topicNamingService.maybeRenameAgentSessionFromFirstUserMessage(validated.sessionId, userMessage.data)
    }

    const turnTrace = startAiChildTurnSpan(
      'ai.turn',
      {
        attributes: {
          'cs.topic_id': validated.topicId,
          'cs.trigger': 'submit-message',
          'cs.model_id': validated.uniqueModelId,
          'cs.role': 'assistant',
          'cs.agent_id': validated.agentId,
          'cs.session_id': validated.sessionId
        }
      },
      { topicId: validated.topicId, modelName: validated.messageSnapshot.model?.name ?? validated.agentName },
      traceId
    )

    applyTurnInputAttributes(turnTrace.rootSpan, {
      modelId: validated.uniqueModelId,
      topicId: validated.topicId,
      operation: 'invoke_agent',
      messages: [{ id: validated.userMessageId, role: 'user', parts: validated.userMessageParts }] as UIMessage[],
      agentName: validated.agentName
    })

    // In-place busy retry deleted the rejected reply that may still be the
    // live entry's branch anchor; retarget it to the replacement reply so
    // `beginTurn` reuses the existing connection instead of closing it.
    const runtimeService = application.get('AgentSessionRuntimeService')
    const rejectedReplyId = validated.resendUnsent?.replyId
    if (rejectedReplyId && rejectedReplyId !== assistantMessageId)
      runtimeService.retargetBranchHead(validated.sessionId, rejectedReplyId, assistantMessageId)

    let runtime
    try {
      runtime = runtimeService.beginTurn({
        sessionId: validated.sessionId,
        topicId: validated.topicId,
        agentId: validated.agentId,
        agentType: validated.agentType,
        modelId: validated.uniqueModelId,
        reasoningEffort: validated.reasoningEffort,
        serviceTier: validated.serviceTier,
        fastMode: validated.fastMode,
        assistantMessageId,
        userMessage,
        headless: validated.headless,
        ...(validated.autoApproveHeadlessTools ? { autoApproveHeadlessTools: true } : {}),
        ...(validated.readonlyEventTurn ? { readonlyEventTurn: true } : {}),
        ...(validated.permissionModeOverride ? { permissionModeOverride: validated.permissionModeOverride } : {}),
        trustedNotifyChannels: validated.trustedNotifyChannels,
        traceId,
        messageSnapshot: validated.messageSnapshot,
        shouldAutoName: validated.shouldAutoNameInitialTurn
      })
    } catch (error) {
      turnTrace.end('error', error instanceof Error ? error : new Error(String(error)))
      throw error
    }

    return {
      topicId: validated.topicId,
      models: [
        {
          modelId: validated.uniqueModelId,
          request: {
            conversation: { id: validated.topicId, topicId: validated.topicId },
            trigger: 'submit-message',
            assistantId: validated.agentId,
            uniqueModelId: getProviderModelId(validated.uniqueModelId),
            messages: [
              { id: validated.userMessageId, role: 'user', parts: validated.userMessageParts },
              { id: assistantMessageId, role: 'assistant', parts: [] }
            ],
            messageId: assistantMessageId,
            reasoningEffort: validated.reasoningEffort,
            serviceTier: validated.serviceTier,
            fastMode: validated.fastMode,
            runtime: { kind: 'agent-session', sessionId: validated.sessionId, turnId: runtime.turnId }
          },
          rootSpan: turnTrace.rootSpan,
          abortController: runtime.abortController
        }
      ],
      reservedMessages: savedMessages.map(toReservedAgentUIMessage),
      listeners: [subscriber, ...runtime.listeners]
    }
  }

  async prepareDispatch(
    subscriber: StreamListener,
    req: MainDispatchRequest,
    ctx?: DispatchContext
  ): Promise<PreparedDispatch> {
    return this.prepareAgentSessionDispatch(subscriber, req, {}, ctx)
  }

  async prepareAgentSessionDispatch(
    subscriber: StreamListener,
    req: MainDispatchRequest,
    authority: AgentSessionTurnAuthority,
    ctx?: DispatchContext,
    onPersist?: (tx: DbOrTx, messages: { assistantMessageId: string; userMessageId: string }) => void
  ): Promise<PreparedDispatch> {
    const validated = await this.validateDispatch(req, authority)
    const runtime = application.get('AgentSessionRuntimeService')
    runtime.assertSessionWritable(validated.sessionId)
    if (req.trigger === 'edit-agent-message') {
      if (ctx?.hasLiveStream) throw new AgentSessionEditError('busy')
      runtime.assertSessionEditable(validated.sessionId)
      await validateEditedInput(validated.userMessageParts)
      validated.userMessageParts = stripContextHandoffPart(validated.userMessageParts)
      validated.shouldAutoNameInitialTurn = false
      const editAgent = validated.agentType === 'claude-code' ? agentService.getAgent(validated.agentId) : undefined
      const claudeConfigDir = editAgent
        ? ((await resolveTargetAgentRuntime(validated.sessionId, editAgent, { headless: validated.headless }))
            ?.claudeConfigDir ?? null)
        : undefined
      const persisted = await runtime.editSession(
        validated.sessionId,
        req.editTarget,
        (tx, nativeSessionId, nativeContextId, sourceBackendId, nativeEdit) => {
          validated.parentMessageId = getAgentSessionHead(tx, validated.sessionId)!
          const result = this.persistDispatchTx(
            tx,
            validated,
            {
              id: validated.agentId,
              updatedAt: validated.agentUpdatedAt,
              model: validated.agentDefaultModel,
              type: validated.agentType
            },
            'edit'
          )
          let reserved: { id?: string } | undefined
          if (validated.agentType === 'claude-code')
            reserved = reserveClaudeBranchTx(
              tx,
              validated.sessionId,
              validated.userMessageId,
              nativeSessionId,
              sourceBackendId,
              nativeEdit ? undefined : claudeConfigDir
            )
          else if (validated.agentType === 'pi-durable')
            reserved = reserveDurableBranchTx(
              tx,
              validated.sessionId,
              validated.userMessageId,
              nativeSessionId,
              nativeContextId
            )
          else if (validated.agentType === 'local')
            reserved = reserveLocalBranchTx(tx, validated.sessionId, validated.agentId, validated.userMessageId)
          if (reserved?.id) {
            agentSessionMessageService.stampMessageContextTx(
              tx,
              validated.sessionId,
              [validated.userMessageId],
              reserved.id
            )
          }
          return result
        }
      )
      this.notifyReservedMessages(persisted, { historyReplaced: true })
      return this.activateDispatch(persisted, subscriber)
    }

    await runtime.prepareBranch(validated.sessionId, validated.deliveryMessage?.id ?? validated.parentMessageId)
    if (runtime.isSlashCommandPending(validated.sessionId))
      throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a pending slash command')

    if (req.verifyExecution && !req.verifyExecution()) {
      throw DataApiErrorFactory.conflict('Execution is no longer active')
    }

    // Ordinary interactive follow-ups still use the runtime FIFO. Durable cross-Session deliveries
    // are gated by AgentSessionDeliveryService and never enter this branch.
    if (
      application.get('AgentSessionRuntimeService').getSessionBusyState(validated.sessionId, { scope: 'foreground' })
        .busy
    ) {
      if (ctx?.requireIdle) {
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'an active turn')
      }
      if (req.expectedTurnId !== undefined) {
        const activeTurnId = (
          runtime as { getActiveSteerableTurnId?: (sessionId: string) => string | undefined }
        ).getActiveSteerableTurnId?.(validated.sessionId)
        if (activeTurnId !== req.expectedTurnId) {
          throw DataApiErrorFactory.conflict('Execution is no longer active')
        }
      }
      if (req.requireNativeSteer) {
        const steerRuntime = runtime as {
          canAcceptNativeSteer?: (
            sessionId: string,
            candidate: {
              reasoningEffort?: ReasoningEffortOption
              serviceTier?: ServiceTierSelection
              fastMode?: boolean
              knowledgeBaseIds?: readonly string[]
              headless?: boolean
            }
          ) => boolean
          canSteerFollowups?: (sessionId: string) => boolean
        }
        const allowed =
          typeof steerRuntime.canAcceptNativeSteer === 'function'
            ? steerRuntime.canAcceptNativeSteer(validated.sessionId, {
                reasoningEffort: validated.reasoningEffort,
                serviceTier: validated.serviceTier,
                fastMode: validated.fastMode === true,
                knowledgeBaseIds: getKnowledgeBaseIdsFromParts(validated.userMessageParts) ?? [],
                headless: validated.headless
              })
            : typeof steerRuntime.canSteerFollowups === 'function'
              ? steerRuntime.canSteerFollowups(validated.sessionId)
              : true
        if (!allowed) {
          throw DataApiErrorFactory.conflict('Active execution does not support steering')
        }
      }
      this.assertAppendable(validated)
      // A busy-rejected row can only be reused in place by an idle dispatch;
      // queueing it would resurrect the rejected reply as its pending reply.
      // Surface the still-busy state so Retry stays available once idle.
      if (validated.resendUnsent?.replyId) {
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'an active turn')
      }
      const followUp = req.trigger === 'submit-message' ? req.followUp : undefined
      const stageFollowup = validated.agentType === 'pi-durable' && followUp === true
      const params = {
        sessionId: validated.sessionId,
        parentId: validated.parentMessageId,
        ...(stageFollowup && { stageFollowup: true }),
        message: {
          id: validated.userMessageId,
          role: 'user',
          status: 'success',
          data: { parts: validated.userMessageParts }
        }
      } satisfies Parameters<typeof agentSessionMessageService.saveMessage>[0]
      const resendUnsent = validated.resendUnsent
      const savedUserMessage = resendUnsent
        ? application.get('DbService').withWriteTx((tx) => {
            const saved = saveMessageWithDeferredToolMedia(params, { db: tx })
            agentSessionMessageService.removeResentUnsentMessageTx(tx, validated.sessionId, resendUnsent)
            return saved
          })
        : saveMessageWithDeferredToolMedia(params, { publishDataChange: true })
      if (resendUnsent) this.notifyReservedMessages({ validated, savedMessages: [savedUserMessage] })

      application.get('AgentSessionRuntimeService').enqueueUserMessage(validated.sessionId, savedUserMessage, {
        headless: validated.headless,
        ...(validated.autoApproveHeadlessTools ? { autoApproveHeadlessTools: true } : {}),
        ...(validated.readonlyEventTurn ? { readonlyEventTurn: true } : {}),
        ...(validated.permissionModeOverride ? { permissionModeOverride: validated.permissionModeOverride } : {}),
        trustedNotifyChannels: validated.trustedNotifyChannels,
        messageSnapshot: validated.messageSnapshot,
        reasoningEffort: validated.reasoningEffort,
        serviceTier: validated.serviceTier,
        fastMode: validated.fastMode,
        followUp
      })

      return {
        topicId: validated.topicId,
        models: [],
        reservedMessages: stageFollowup ? [] : [toReservedAgentUIMessage(savedUserMessage)],
        listeners: [subscriber]
      }
    }

    if (req.requireBusy || req.requireNativeSteer || req.expectedTurnId !== undefined) {
      throw DataApiErrorFactory.conflict('Agent session is not running')
    }

    const persisted = application.get('DbService').withWriteTx((tx) => {
      ctx?.beforePersist?.(tx)
      const reserved = this.persistDispatchTx(tx, validated, ctx?.expectedAgentId)
      onPersist?.(tx, { assistantMessageId: reserved.assistantMessageId, userMessageId: reserved.userMessage.id })
      return reserved
    })
    this.notifyReservedMessages(persisted)
    return this.activateDispatch(persisted, subscriber)
  }

  private notifyReservedMessages(
    { validated, savedMessages }: Pick<PersistedAgentDispatch, 'validated' | 'savedMessages'>,
    options?: { historyReplaced?: boolean }
  ): void {
    notifyDataApiDataChange([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'membership',
        routeParams: { sessionId: validated.sessionId },
        ...(validated.resendUnsent ? {} : { entityIds: savedMessages.map(({ id }) => id) })
      },
      ...(options?.historyReplaced
        ? [
            { endpoint: '/agent-sessions/:sessionId' as const, entityIds: [validated.sessionId] },
            {
              endpoint: '/agent-sessions/:sessionId/context-usage' as const,
              routeParams: { sessionId: validated.sessionId }
            },
            { endpoint: '/agent-sessions/:sessionId/stats' as const, routeParams: { sessionId: validated.sessionId } }
          ]
        : [])
    ])
  }
}

export const agentChatContextProvider = new AgentChatContextProvider()
