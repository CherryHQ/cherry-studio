/**
 * Owns `agent-session:{id}` topics. Reads state from sessions /
 * agents, persists through `agentSessionMessageService`, single-model
 * only (no selector fan-out), passes `userMessage` for the inject path.
 */

import type { UIMessage } from 'ai'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { CoordinatorInputOptions } from '@data/db/schemas/agentSessionMessage'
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
import { findProjectTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { findCoordinatorModelTx, readSessionModelTx, resolveSessionModel } from '@data/services/coordinatorModel'
import { requireManagedScheduleContextTx, reserveManagedScheduleContextTx } from '@data/services/managedScheduleContext'
import { modelService } from '@data/services/ModelService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { assertScheduledReservationTx } from '@main/ai/agents/paScheduleAdmission'
import { assertOwnerScheduleWakeTx } from '@main/ai/agents/paScheduleAwareness'
import { requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import { publishCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import { assertMaterialReader } from '@main/ai/agentSession/coordinatorMaterialAccess'
import { type CoordinatorAdmission, coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { assertCoordinatorReceipt, assertSessionAccess } from '@main/ai/agentSession/paAccess'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import { reserveClaudeBranchTx } from '@main/ai/runtime/claudeCode'
import { reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { topicNamingService } from '@main/services/TopicNamingService'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { type ExecutionId, getProviderModelId } from '@shared/ai/executionIdentity'
import { getLocalAgentProtocol, isLocalAgentPlaceholderTitle } from '@shared/ai/localAgent'
import { resolveSupportedReasoningEffort } from '@shared/ai/reasoning'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart, CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import { parseUniqueModelId, type ServiceTierSelection, type UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { validateEditedInput } from '../../agentSession/editInput'
import {
  saveMessageWithDeferredToolMedia,
  saveMessagesTxWithoutToolMedia
} from '../../agentSession/persistence/AgentSessionMessageWriter'
import { applyTurnInputAttributes, startAiChildTurnSpan } from '../../observability'
import { runtimeDriverRegistry } from '../../runtime/registry'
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

export type ManagedScheduleReplay = { inputMessageId: string; assistantMessageId: string }

export type ValidatedAgentDispatch = {
  managedScheduleRunId?: string
  managedScheduleWake?: boolean
  managedScheduleInitialization?: boolean
  managedScheduleReplay?: ManagedScheduleReplay
  coordinatorInput?: CoordinatorAdmission
  coordinatorReceipt?: true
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
  managedScheduleRunId?: string
  managedScheduleWake?: boolean
  managedScheduleReplay?: ManagedScheduleReplay
  coordinatorInput?: CoordinatorAdmission
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  /** Undefined resolves the linked source channel; [] intentionally grants no notification recipients. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  wakeupKind?: 'mcp-task' | 'mcp-events'
}

export function resolveCoordinatedPermissionModeOverride(
  db: DbOrTx,
  deliveryMessage: Pick<AgentSessionMessageEntity, 'id' | 'delivery'>,
  supportedModes: readonly AgentPermissionMode[]
): AgentPermissionMode | undefined {
  const work = assistantWorkService.byDeliveryTx(db, deliveryMessage.id)
  const project = work?.workspaceId ? findProjectTx(db, work.workspaceId) : undefined
  if (project && project.state !== 'active') {
    throw new AgentSessionDeliveryRoutingError('TARGET_UNAVAILABLE', 'Project is paused or archived')
  }
  const rawMode =
    project?.state === 'active'
      ? project.policyOverride?.permissionMode
      : project
        ? undefined
        : deliveryMessage.delivery?.permissionModeOverride
  return rawMode && supportedModes.some((mode) => mode === rawMode) ? rawMode : undefined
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
    const { coordinatorInput, managedScheduleRunId, managedScheduleReplay, managedScheduleWake } = authority
    let managedScheduleInitialization = false
    let coordinatorReceipt = false
    let acceptedInput: CoordinatorInputOptions | undefined
    let session
    try {
      if (managedScheduleRunId) {
        if (
          coordinatorInput ||
          req.trigger !== 'submit-message' ||
          !req.headless ||
          req.agentDeliveryMessage ||
          req.resendUnsentMessageId
        )
          throw DataApiErrorFactory.notFound('Schedule run')
        const assertReservation = managedScheduleWake ? assertOwnerScheduleWakeTx : assertScheduledReservationTx
        const { run } = assertReservation(
          application.get('DbService').getDb(),
          sessionId,
          managedScheduleRunId,
          managedScheduleReplay
        )
        managedScheduleInitialization = !managedScheduleWake && run.operationKind === 'initialize'
      } else if (coordinatorInput) {
        if (req.trigger !== 'submit-message' || req.agentDeliveryMessage || req.headless || req.resendUnsentMessageId)
          throw DataApiErrorFactory.notFound('Session', sessionId)
        acceptedInput = coordinatorService.assertInput(sessionId, coordinatorInput)
      } else if (req.agentDeliveryMessage) {
        const purpose = personalAssistantService.getPurpose(sessionId)
        if (purpose === 'coordinator') {
          assertCoordinatorReceipt(sessionId, req.agentDeliveryMessage.id)
          coordinatorReceipt = true
        } else if (req.agentDeliveryMessage.delivery?.coordinated) {
          personalAssistantService.assertWorkDeliveryTx(
            application.get('DbService').getDb(),
            sessionId,
            req.agentDeliveryMessage.id
          )
        } else if (purpose !== 'ordinary') {
          assertSessionAccess(sessionId, { kind: 'authorized-delivery', deliveryId: req.agentDeliveryMessage.id })
        }
      }
      session = agentSessionService.getById(sessionId, {
        ordinaryOnly: !req.agentDeliveryMessage && !coordinatorInput && !managedScheduleRunId,
        includeTaskReuse: !!managedScheduleRunId
      })
    } catch (error) {
      if (!managedScheduleRunId && isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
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

    const coordinated = req.agentDeliveryMessage?.delivery?.coordinated === true
    const isHeadless = coordinatorReceipt || coordinated || req.headless === true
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
    const supportedDeliveryMode =
      deliveryModeOverride && supportedModes.some((mode) => mode === deliveryModeOverride)
        ? deliveryModeOverride
        : undefined
    const isElevatedPaEventWake =
      coordinatorReceipt &&
      deliveryMessage?.delivery?.wakeupKind === 'mcp-events' &&
      deliveryMessage?.delivery?.autoApproveHeadlessTools === true
    const autoApproveHeadlessTools =
      isHeadless &&
      (isElevatedPaEventWake ||
        (!coordinatorReceipt &&
          !coordinated &&
          (authority.autoApproveHeadlessTools === true ||
            (deliveryMessage !== undefined && deliveryMessage.delivery?.autoApproveHeadlessTools !== false))))
    const readonlyEventTurn =
      isHeadless &&
      (managedScheduleInitialization ||
        managedScheduleWake ||
        authority.readonlyEventTurn === true ||
        deliveryMessage?.delivery?.readonlyEventTurn === true)
    const useAgentDefaultModel = isHeadless && !deliveryMessage && !managedScheduleRunId
    const acceptedCoordinatorModel = acceptedInput?.modelId
    const coordinatorModel =
      coordinatorInput || coordinatorReceipt
        ? findCoordinatorModelTx(application.get('DbService').getDb(), acceptedInput)
        : undefined
    const candidate =
      coordinatorModel !== undefined
        ? coordinatorModel?.id
        : agent.type === 'local'
          ? null
          : resolveSessionModel(sessionId, agent, useAgentDefaultModel ? null : session.model)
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
    const parentMessageId = agentSessionMessageService.captureHead(sessionId)
    await driver.validateSession(session, {
      useAgentDefaultModel,
      ...(acceptedCoordinatorModel && { acceptedCoordinatorModel })
    })

    // Re-evaluate coordinated worker policy after async session validation so mid-admission policy updates take effect.
    const permissionModeOverride =
      isHeadless && !coordinatorReceipt
        ? coordinated && deliveryMessage
          ? resolveCoordinatedPermissionModeOverride(
              application.get('DbService').getDb(),
              deliveryMessage,
              supportedModes
            )
          : (authority.permissionModeOverride ?? supportedDeliveryMode)
        : undefined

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
    const providerModel = providerUniqueModelId ? parseUniqueModelId(providerUniqueModelId) : undefined
    const modelName =
      providerUniqueModelId && providerModel
        ? providerUniqueModelId === agent.model
          ? (agent.modelName ?? providerModel.modelId)
          : (modelService
              .getNamesByUniqueIdsTx(application.get('DbService').getDb(), [providerUniqueModelId])
              .get(providerUniqueModelId) ?? providerModel.modelId)
        : undefined
    const reasoningEffort = coordinatorModel
      ? acceptedInput?.modelId !== undefined
        ? (acceptedInput.reasoningEffort ?? 'default')
        : resolveSupportedReasoningEffort(
            coordinatorModel,
            req.reasoningEffort ??
              application.get('PreferenceService').get('feature.personal_assistant.reasoning_effort') ??
              'default'
          )
      : (req.reasoningEffort ?? agent.configuration?.reasoning_effort ?? 'default')
    const shouldAutoNameInitialTurn =
      (deliveryMessage
        ? !agentSessionMessageService.hasSessionMessages(sessionId, deliveryMessage.id)
        : !agentSessionMessageService.hasSessionMessages(sessionId)) ||
      (!session.isNameManuallyEdited && isLocalAgentPlaceholderTitle(session.name, () => localRuntime?.presetId))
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
      reasoningEffort,
      serviceTier: req.serviceTier ?? agent.configuration?.service_tier ?? 'standard',
      fastMode: req.fastMode,
      headless: isHeadless,
      ...(autoApproveHeadlessTools ? { autoApproveHeadlessTools: true } : {}),
      ...(readonlyEventTurn ? { readonlyEventTurn: true } : {}),
      ...(permissionModeOverride ? { permissionModeOverride } : {}),
      ...(coordinatorInput ? { coordinatorInput } : {}),
      ...(managedScheduleRunId && {
        managedScheduleRunId,
        managedScheduleReplay,
        managedScheduleInitialization,
        managedScheduleWake
      }),
      ...(coordinatorReceipt
        ? { coordinatorReceipt: true, trustedNotifyChannels: [] }
        : coordinated
          ? { trustedNotifyChannels: [] }
          : authority.trustedNotifyChannels !== undefined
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
      userMessageId: managedScheduleReplay?.inputMessageId ?? coordinatorInput?.ref ?? deliveryMessage?.id ?? uuidv7(),
      userMessageParts,
      ...(deliveryMessage ? { deliveryMessage } : {}),
      ...(unsent && { resendUnsent: { id: unsent.id, updatedAt: unsent.updatedAt } }),
      shouldAutoNameInitialTurn:
        !managedScheduleRunId && !coordinatorInput && !coordinatorReceipt && !coordinated && shouldAutoNameInitialTurn
    }
  }

  private assertDispatchTargetTx(tx: DbOrTx, validated: ValidatedAgentDispatch) {
    const acceptedInput = validated.coordinatorInput
      ? coordinatorService.assertInputTx(tx, validated.sessionId, validated.coordinatorInput)
      : undefined
    if (
      validated.agentType === 'pi-durable' &&
      (validated.coordinatorInput ||
        validated.coordinatorReceipt ||
        validated.deliveryMessage?.delivery?.coordinated ||
        validated.managedScheduleRunId)
    ) {
      const session = readSessionModelTx(tx, validated.sessionId, acceptedInput)
      if (session.agentId !== validated.agentId || session.model !== validated.uniqueModelId)
        throw DataApiErrorFactory.concurrentModification('Session', validated.sessionId)
    }
  }

  persistDispatchTx(
    tx: DbOrTx,
    validated: ValidatedAgentDispatch,
    expectedAgent?: ExpectedAgent,
    intent: 'append' | 'edit' = 'append',
    contextId?: string
  ): PersistedAgentDispatch {
    this.assertDispatchTargetTx(tx, validated)
    if (validated.coordinatorReceipt) assertCoordinatorReceipt(validated.sessionId, validated.userMessageId, tx)
    else if (validated.deliveryMessage?.delivery?.coordinated) {
      personalAssistantService.assertWorkDeliveryTx(tx, validated.sessionId, validated.userMessageId)
      if (validated.userMessageParts.some((part) => part.type === 'file'))
        assertMaterialReader(validated.sessionId, validated.agentId)
    }
    if (intent === 'append') this.assertAppendable(validated, tx)
    if (validated.coordinatorInput?.recover)
      agentSessionMessageService.prepareCoordinatorReplayTx(tx, validated.sessionId, validated.userMessageId)
    const managed = validated.managedScheduleRunId
    const reservation = managed
      ? reserveManagedScheduleContextTx(
          tx,
          validated.sessionId,
          requireScheduledScopeTx(tx, validated.sessionId, managed)
        )
      : undefined
    const assistantMessageId = uuidv7()
    const savedMessages = saveMessagesTxWithoutToolMedia(
      tx,
      {
        sessionId: validated.sessionId,
        parentId: validated.parentMessageId,
        ...(contextId ? { contextId } : {}),
        ...(reservation && { ...reservation, managedScheduleRunId: managed }),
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
    if (validated.coordinatorInput && !validated.coordinatorInput.recover)
      publications.recordInputTx(
        tx,
        validated.sessionId,
        validated.userMessageId,
        validated.coordinatorInput.selection,
        validated.coordinatorInput.workspaceId,
        validated.coordinatorInput.workspaceFiles?.map(({ source }) => source)
      )
    if (validated.coordinatorInput?.recover)
      agentSessionMessageService.claimCoordinatorInputTx(
        tx,
        validated.sessionId,
        validated.userMessageId,
        assistantMessageId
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

    let privateDiagnostics = !!validated.managedScheduleRunId
    if (!privateDiagnostics && validated.agentType === 'pi-durable') {
      const tx = application.get('DbService').getDb()
      privateDiagnostics =
        assistantWorkService.isScheduledDeliveryMessageTx(tx, userMessage) ||
        assistantWorkService.hasScheduledDeliveryHistoryTx(tx, validated.sessionId, validated.parentMessageId)
    }
    const turnTrace = privateDiagnostics
      ? undefined
      : startAiChildTurnSpan(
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

    if (turnTrace)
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
        managedScheduleRunId: validated.managedScheduleRunId,
        managedScheduleInitialization: validated.managedScheduleInitialization,
        managedScheduleWake: validated.managedScheduleWake,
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
      turnTrace?.end('error', error instanceof Error ? error : new Error(String(error)))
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
            ...(privateDiagnostics && { requestOptions: { privateDiagnostics: true } }),
            reasoningEffort: validated.reasoningEffort,
            serviceTier: validated.serviceTier,
            fastMode: validated.fastMode,
            runtime: { kind: 'agent-session', sessionId: validated.sessionId, turnId: runtime.turnId }
          },
          rootSpan: turnTrace?.rootSpan,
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
    let validated = await this.validateDispatch(req, authority)
    const runtime = application.get('AgentSessionRuntimeService')
    runtime.assertSessionWritable(validated.sessionId)
    if (req.trigger === 'edit-agent-message') {
      if (ctx?.hasLiveStream) throw new AgentSessionEditError('busy')
      runtime.assertSessionEditable(validated.sessionId)
      await validateEditedInput(validated.userMessageParts)
      validated.shouldAutoNameInitialTurn = false
      const persisted = await runtime.editSession(
        validated.sessionId,
        req.editTarget,
        (tx, nativeSessionId, nativeContextId, sourceBackendId) => {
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
              sourceBackendId
            )
          else if (validated.agentType === 'pi-durable')
            reserved = reserveDurableBranchTx(
              tx,
              validated.sessionId,
              validated.userMessageId,
              nativeSessionId,
              nativeContextId
            )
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
      this.notifyReservedMessages(persisted)
      return this.activateDispatch(persisted, subscriber)
    }

    const replay = validated.managedScheduleReplay
    await runtime.prepareBranch(validated.sessionId, validated.deliveryMessage?.id ?? validated.parentMessageId)
    // Another window may change the shared selection while the branch opens. Revalidate once
    // with the original admission before reserving either message, never retargeting a changed branch.
    if (validated.coordinatorInput && !validated.coordinatorInput.recover) {
      const current = readSessionModelTx(application.get('DbService').getDb(), validated.sessionId)
      if (current.agentId === validated.agentId && current.model !== validated.uniqueModelId) {
        const refreshed = await this.validateDispatch(req, authority)
        if (
          refreshed.parentMessageId !== validated.parentMessageId ||
          refreshed.agentId !== validated.agentId ||
          refreshed.agentUpdatedAt !== validated.agentUpdatedAt
        )
          throw DataApiErrorFactory.concurrentModification('Session', validated.sessionId)
        validated = refreshed
      }
    }
    if (runtime.isSlashCommandPending(validated.sessionId))
      throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'a pending slash command')

    const input = validated.coordinatorInput
    if (input) {
      coordinatorService.assertInput(validated.sessionId, input)
      if (application.get('AiStreamManager').isWriteQuiesced)
        throw DataApiErrorFactory.resourceLocked('Session', validated.sessionId, 'paused writes')
    }
    // The runtime FIFO is empty after a restart. Leave later inputs on their original rows
    // until the earlier one has an owner, even if recovery hasn't acquired the topic lock yet.
    const waitingForRecovery =
      input &&
      !input.recover &&
      !runtime.hasPendingCoordinatorInput(validated.sessionId) &&
      !!agentSessionMessageService.getCoordinatorInputOwner(validated.sessionId)
    if (waitingForRecovery || runtime.isSessionBusy(validated.sessionId)) {
      if (ctx?.requireIdle || validated.managedScheduleRunId) {
        throw DataApiErrorFactory.resourceLocked('Agent session', validated.sessionId, 'an active turn')
      }
      this.assertAppendable(validated)
      const followUp = req.trigger === 'submit-message' ? req.followUp : undefined
      const stageFollowup = validated.agentType === 'pi-durable' && (followUp === true || waitingForRecovery)
      const params = {
        sessionId: validated.sessionId,
        parentId: validated.parentMessageId,
        ...(stageFollowup && { stageFollowup: true }),
        ...(input && {
          coordinatorInput: {
            modelId: getProviderModelId(validated.uniqueModelId),
            followUp,
            reasoningEffort: validated.reasoningEffort,
            serviceTier: validated.serviceTier,
            fastMode: validated.fastMode
          }
        }),
        message: {
          id: validated.userMessageId,
          role: 'user',
          status: 'success',
          data: { parts: validated.userMessageParts }
        }
      } satisfies Parameters<typeof saveMessageWithDeferredToolMedia>[0]
      const resendUnsent = validated.resendUnsent
      const savedUserMessage =
        resendUnsent || input
          ? application.get('DbService').withWriteTx((tx) => {
              if (input) this.assertDispatchTargetTx(tx, validated)
              const saved = saveMessageWithDeferredToolMedia(params, { db: tx })
              if (input && !input.recover)
                publications.recordInputTx(
                  tx,
                  validated.sessionId,
                  saved.id,
                  input.selection,
                  input.workspaceId,
                  input.workspaceFiles?.map(({ source }) => source)
                )
              if (resendUnsent)
                agentSessionMessageService.removeResentUnsentMessageTx(tx, validated.sessionId, resendUnsent)
              return saved
            })
          : saveMessageWithDeferredToolMedia(params, { publishDataChange: true })
      if (resendUnsent || input) this.notifyReservedMessages({ validated, savedMessages: [savedUserMessage] })

      if (input) publishCoordinatorEvent({ kind: 'input', sessionId: validated.sessionId, ref: savedUserMessage.id })
      if (!waitingForRecovery)
        runtime.enqueueUserMessage(validated.sessionId, savedUserMessage, {
          ...(input && { coordinatorInput: true }),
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

    if (replay && validated.managedScheduleRunId) {
      const runId = validated.managedScheduleRunId
      const userMessage = agentSessionMessageService.getSessionMessage(validated.sessionId, replay.inputMessageId)
      const assistant = agentSessionMessageService.getSessionMessage(validated.sessionId, replay.assistantMessageId)
      const alreadyBound = agentSessionMessageService.inputBinding(validated.sessionId, replay.inputMessageId)
      const persisted = application.get('DbService').withWriteTx((tx) => {
        ctx?.beforePersist?.(tx)
        requireManagedScheduleContextTx(
          tx,
          validated.sessionId,
          requireScheduledScopeTx(tx, validated.sessionId, runId),
          replay.inputMessageId,
          replay.assistantMessageId
        )
        if (
          alreadyBound ||
          userMessage.role !== 'user' ||
          assistant.role !== 'assistant' ||
          assistant.status !== 'pending'
        )
          throw DataApiErrorFactory.resourceLocked('Schedule run', runId, 'a changed input')
        return {
          validated: { ...validated, userMessageParts: userMessage.data.parts ?? [] },
          assistantMessageId: assistant.id,
          traceId: agentSessionService.ensureTraceIdTx(tx, validated.sessionId),
          userMessage,
          savedMessages: []
        }
      })
      return this.activateDispatch(persisted, subscriber)
    }

    const persisted = application.get('DbService').withWriteTx((tx) => {
      ctx?.beforePersist?.(tx)
      const reserved = this.persistDispatchTx(tx, validated, ctx?.expectedAgentId)
      onPersist?.(tx, { assistantMessageId: reserved.assistantMessageId, userMessageId: reserved.userMessage.id })
      return reserved
    })
    this.notifyReservedMessages(persisted)
    if (input && !input.recover)
      publishCoordinatorEvent({ kind: 'input', sessionId: validated.sessionId, ref: validated.userMessageId })
    return this.activateDispatch(persisted, subscriber)
  }

  private notifyReservedMessages({
    validated,
    savedMessages
  }: Pick<PersistedAgentDispatch, 'validated' | 'savedMessages'>): void {
    if (validated.managedScheduleRunId) return
    if (validated.coordinatorInput) return publications.notify()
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
