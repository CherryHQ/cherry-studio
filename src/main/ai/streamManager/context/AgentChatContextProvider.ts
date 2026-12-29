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
import {
  AgentImageLimitError,
  assertRuntimeAgentImageLimit,
  isManualCompactParts,
  resolveMaxAgentImages
} from '@shared/ai/agentImageLimits'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { type ExecutionId, getProviderModelId } from '@shared/ai/executionIdentity'
import { getLocalAgentProtocol, isLocalAgentPlaceholderTitle } from '@shared/ai/localAgent'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart, CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import { parseUniqueModelId, type Model, type ServiceTierSelection, type UniqueModelId } from '@shared/data/types/model'
import { stripContextHandoffPart } from '@shared/data/types/uiParts'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { validateEditedInput } from '../../agentSession/editInput'
import {
  saveMessageWithDeferredToolMedia,
  saveMessagesTxWithoutToolMedia
} from '../../agentSession/persistence/AgentSessionMessageWriter'
import { readHistoryFilePartsForImageLimit } from '../../agentSession/sessionHistory'
import { applyTurnInputAttributes, startAiChildTurnSpan } from '../../observability'
import { runtimeDriverRegistry } from '../../runtime/registry'
import { AiStreamAdmissionError } from '../admission'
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
      messageSnapshot: row.messageSnapshot ?? undefined,
      delivery: row.delivery ?? undefined,
      ...(row.data.wakeupKind ? { wakeupKind: row.data.wakeupKind } : {}),
      stats: row.stats ?? undefined,
      ...(row.stats?.totalTokens ? { totalTokens: row.stats.totalTokens } : {})
    }
  }
}

/**
 * Capability-driven multi-image guard (#20030): validate the turn's image
 * count against the turn model's limit BEFORE any DB writes, so an over-limit
 * submission never leaves a committed user row or a pending assistant row
 * without a stream to settle it. Unresolvable models keep the legacy
 * unlimited behavior instead of blocking on missing metadata.
 *
 * Fresh-send validation mirrors `admitTurn` without history; when `sessionId`
 * and `parentMessageId` are supplied the replay payload is also validated
 * (history files + new parts with the runtime-specific gate) so a text-only
 * continuation that must replay two saved workspace PNGs rejects before
 * committing. Manual `/compact` on Pi / Pi-Durable skips validation because
 * both drivers compact without submitting replay when `systemReminder` is
 * false and no delivery wrapper prefixes the prompt (idle/edit dispatches
 * always are). History lookup is fail-open: a read failure falls back to
 * fresh-send validation only. Uncapped models skip history reads entirely —
 * both asserts are no-ops without a finite cap, so no SQLite path scan runs.
 */
function assertDispatchImageLimit(
  uniqueModelId: ExecutionId,
  parts: readonly CherryMessagePart[] | undefined,
  agentType: string,
  history?: { sessionId: string; parentMessageId: string; db?: DbOrTx; contextId?: string },
  compact?: { systemReminder?: boolean; hasDelivery?: boolean }
): void {
  const providerId = getProviderModelId(uniqueModelId)
  if (!providerId) return
  let model: Model | undefined | null
  try {
    const { providerId: pid, modelId } = parseUniqueModelId(providerId)
    model = modelService.getByKey(pid, modelId)
  } catch (error) {
    if (error instanceof AgentImageLimitError) throw error
    return
  }
  // Pi / Pi-Durable `/compact` never submits images or replay (both drivers
  // short-circuit before submission), so it never gates — matching `send`.
  // Joined-text + delivery check mirrors `buildAgentUserContent`: a second
  // text part of `/compact` after other text, or a delivery wrapper prefix,
  // submits an ordinary turn and must still gate.
  if (
    agentType === 'pi-durable' &&
    isManualCompactParts(parts, { systemReminder: compact?.systemReminder, hasDelivery: compact?.hasDelivery })
  )
    return
  assertRuntimeAgentImageLimit(parts, model, agentType)
  if (!history) return
  // No finite cap: fresh check already no-ops, and the routed replay check
  // would too — skip the synchronous full-path history scan entirely.
  if (resolveMaxAgentImages(model) === undefined) return
  let historyFiles: readonly CherryMessagePart[] | undefined
  try {
    const db = history.db ?? application.get('DbService').getDb()
    historyFiles = readHistoryFilePartsForImageLimit(db, history.sessionId, history.parentMessageId, {
      contextId: history.contextId,
      runtimeKind: agentType
    })
  } catch {
    // Fail-open: history lookup must never block an otherwise valid send.
    return
  }
  // Native history owns the branch: fresh-send validation already ran.
  if (historyFiles === undefined || historyFiles.length === 0) return
  assertRuntimeAgentImageLimit([...historyFiles, ...(parts ?? [])], model, agentType, { routed: true })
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
  resendUnsent?: Pick<AgentSessionMessageEntity, 'id' | 'updatedAt'>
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
    if (unsent && (unsent.role !== 'user' || unsent.status !== 'paused' || unsent.delivery || deliveryMessage))
      throw DataApiErrorFactory.resourceLocked('Message', unsent.id, 'a changed or already resent input')
    const userMessageParts = (unsent ? unsent.data.parts : (deliveryMessage?.data.parts ?? req.userMessageParts)) ?? []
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
    // Fail closed before any DB writes: an over-limit turn never commits a
    // user row or a pending assistant row without a stream to settle it.
    // History-inclusive: a text-only continuation that must replay saved
    // workspace images rejects here, before rows are committed and the ack
    // clears the draft. Edit triggers check only fresh parts here: the
    // preliminary tip still contains the message being replaced, so counting
    // it would falsely reject a text-only edit that removes two workspace
    // PNGs (base validation accepted it). The transactional check below
    // revalidates against the retained prefix after the branch reset.
    // Local runtimes have no provider cap — skip when there is no provider model.
    if (providerUniqueModelId) {
      const isEditDispatch = req.trigger === 'edit-agent-message'
      assertDispatchImageLimit(
        providerUniqueModelId,
        userMessageParts,
        agent.type,
        isEditDispatch
          ? undefined
          : {
              sessionId,
              parentMessageId
            },
        { hasDelivery: deliveryMessage !== undefined }
      )
    }
    return {
      sessionId,
      parentMessageId,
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
      userMessageId: deliveryMessage?.id ?? uuidv7(),
      userMessageParts,
      ...(deliveryMessage ? { deliveryMessage } : {}),
      ...(unsent && { resendUnsent: { id: unsent.id, updatedAt: unsent.updatedAt } }),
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
            data: { parts: [] },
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
    if (
      !validated.deliveryMessage &&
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

    let runtime
    try {
      runtime = application.get('AgentSessionRuntimeService').beginTurn({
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
          // Revalidate inside the transaction, after the branch context is
          // reserved: fork preparation runs asynchronously, and a cap may
          // have become enforceable for the same model while preparing.
          // Failing here rolls back the branch replacement, so an over-limit
          // edit leaves the original rows intact instead of committing a
          // replacement with no stream to settle it. Uses the retained
          // prefix (post-reset head), not the pre-edit tip, so removing two
          // workspace PNGs for text-only passes while adding over-limit
          // images still fails.
          //
          // History replay depends on the context this turn will run under,
          // which only exists once reserved above: a native-edit (forked)
          // prefix is owned by the forked native session (activation delivers
          // its handoff, so `admitTurn` never replays its files) and skips
          // history, while a non-native Claude edit reserves a
          // pending-handoff context whose replay includes retained workspace
          // images even though they carry the source context's markers —
          // predicting from the pre-reservation branch would suppress them
          // and reject only after the destructive replacement committed.
          assertDispatchImageLimit(
            validated.uniqueModelId,
            validated.userMessageParts,
            validated.agentType,
            nativeEdit
              ? undefined
              : {
                  sessionId: validated.sessionId,
                  parentMessageId: validated.parentMessageId,
                  db: tx,
                  contextId: reserved?.id ?? nativeContextId
                },
            { hasDelivery: validated.deliveryMessage !== undefined }
          )
          return result
        }
      )
      this.notifyReservedMessages(persisted)
      return this.activateDispatch(persisted, subscriber)
    }

    await runtime.prepareBranch(validated.sessionId, validated.deliveryMessage?.id ?? validated.parentMessageId)
    if (runtime.isSlashCommandPending(validated.sessionId))
      throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a pending slash command')

    // Ordinary interactive follow-ups still use the runtime FIFO. Durable cross-Session deliveries
    // are gated by AgentSessionDeliveryService and never enter this branch.
    if (
      application.get('AgentSessionRuntimeService').getSessionBusyState(validated.sessionId, { scope: 'foreground' })
        .busy
    ) {
      if (ctx?.requireIdle) {
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'an active turn')
      }
      this.assertAppendable(validated)
      // Re-check after `await prepareBranch`: a cap may have appeared while
      // opening (model added/updated). Fail before the user row is committed.
      assertDispatchImageLimit(validated.uniqueModelId, validated.userMessageParts, validated.agentType, undefined, {
        hasDelivery: validated.deliveryMessage !== undefined
      })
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

      try {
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
      } catch (error) {
        if (error instanceof AgentImageLimitError) {
          // The busy check already rejected before queueing, but the user row
          // was committed above — remove it so retry keeps the full draft and
          // no unqueued row or remote reservation is left behind.
          try {
            agentSessionMessageService.deleteSessionMessage(validated.sessionId, savedUserMessage.id)
          } catch {
            // Best-effort: the limit error stays authoritative.
          }
        }
        throw error
      }

      return {
        topicId: validated.topicId,
        models: [],
        reservedMessages: stageFollowup ? [] : [toReservedAgentUIMessage(savedUserMessage)],
        listeners: [subscriber]
      }
    }

    // Re-check after `await prepareBranch` for the same reason: fail before
    // committing the user + pending assistant rows. History-inclusive so a
    // text-only continuation that must replay saved workspace images rejects
    // before the ack that would clear the draft.
    assertDispatchImageLimit(
      validated.uniqueModelId,
      validated.userMessageParts,
      validated.agentType,
      {
        sessionId: validated.sessionId,
        parentMessageId: validated.parentMessageId
      },
      { hasDelivery: validated.deliveryMessage !== undefined }
    )
    const persisted = application.get('DbService').withWriteTx((tx) => {
      ctx?.beforePersist?.(tx)
      const reserved = this.persistDispatchTx(tx, validated, ctx?.expectedAgentId)
      onPersist?.(tx, { assistantMessageId: reserved.assistantMessageId, userMessageId: reserved.userMessage.id })
      return reserved
    })
    this.notifyReservedMessages(persisted)
    try {
      return this.activateDispatch(persisted, subscriber)
    } catch (error) {
      if (error instanceof AgentImageLimitError) {
        // `beginTurn` validates the same model/parts, so this only fires on a
        // race — settle the just-committed rows explicitly so no pending reply
        // is left without a stream.
        for (const messageId of [persisted.userMessage.id, persisted.assistantMessageId]) {
          try {
            agentSessionMessageService.deleteSessionMessage(validated.sessionId, messageId)
          } catch {
            // Best-effort: the limit error stays authoritative.
          }
        }
      }
      throw error
    }
  }

  private notifyReservedMessages({
    validated,
    savedMessages
  }: Pick<PersistedAgentDispatch, 'validated' | 'savedMessages'>): void {
    notifyDataApiDataChange([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'membership',
        routeParams: { sessionId: validated.sessionId },
        ...(validated.resendUnsent ? {} : { entityIds: savedMessages.map(({ id }) => id) })
      }
    ])
  }
}

export const agentChatContextProvider = new AgentChatContextProvider()
