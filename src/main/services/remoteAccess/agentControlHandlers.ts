import { application } from '@application'
import { CURSOR_AUTO_MODEL_ID } from '@cherrystudio/agent-runtime-cursor/cli'
import {
  type AgentDetail,
  type AgentResourceRef,
  type ControlMethod,
  reasoningEffortOptionSchema
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { agentSessionService } from '@data/services/AgentSessionService'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { mcpServerService } from '@data/services/McpServerService'
import { modelService } from '@data/services/ModelService'
import {
  ConfirmationRequiredError,
  type SessionModelSelectionInput
} from '@main/ai/agentSession/AgentSessionRuntimeService'
import { normalizePermissionMode } from '@shared/ai/agentPermissionMode'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { getLocalAgentProtocol } from '@shared/ai/localAgent'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import { isDataApiError } from '@shared/data/api/errors'
import type { AgentEntity, AgentPermissionMode, UpdateAgentDto } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { createUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { type AgentHandlerContext, type AgentHandlerMap, mapDataApiErrorToRemoteReason } from './agentHandlerContext'
import {
  effectiveLocalAgentGatewayModelId,
  getSession,
  resolveAgentModelSummary,
  resolveLocalPermissionForAgent,
  selectableLocalGatewayModels,
  selectableModels
} from './agentQueries'
import {
  mapAgentType,
  mapBuiltinPermissionControl,
  mapLocalRuntimeSummary,
  mapReasoningEffort,
  mapServiceTier,
  truncateUtf8,
  wireLabelText,
  wireText
} from './controlMappers'
import { resolveRemoteAgentAvatar } from './localAgentAvatars'
import {
  isLocalNativeProviderId,
  localNativeProviderId,
  peekCachedLocalNativeModels,
  probeLocalNativeModels,
  supportsLocalAgentGatewayModels,
  verifyLocalNativeModel
} from './localAgentModels'

export const CURSOR_EFFORT_CONTROL_IDS = ['effort', 'reasoning', 'reasoning_effort', 'thinking'] as const

function isCursorEffortControlAlias(controlId: string): boolean {
  return (CURSOR_EFFORT_CONTROL_IDS as readonly string[]).includes(controlId)
}

function modelIdsEquivalent(
  candidate: string,
  target: string,
  catalog: readonly { id: string; resolvedModel?: string }[] | undefined
): boolean {
  if (candidate === target) return true
  if (!catalog?.length) return false
  return catalog.some(
    (item) =>
      (item.id === candidate && item.resolvedModel === target) ||
      (item.resolvedModel === candidate && item.id === target)
  )
}

const MAX_RESOURCE_REFS = 200

function mapControlError(error: unknown): never {
  if (error instanceof RemoteRpcError) throw error
  if (error instanceof ConfirmationRequiredError) {
    throw new RemoteRpcError('CONFLICT', error.message, { confirmationRequired: true })
  }
  if (error instanceof AgentSessionEditError) {
    throw new RemoteRpcError('CONFLICT', 'Session is busy')
  }
  if (isDataApiError(error)) {
    throw new RemoteRpcError(mapDataApiErrorToRemoteReason(error.code), error.message.slice(0, 512))
  }
  if (error instanceof Error) {
    if (/no longer available/i.test(error.message)) {
      throw new RemoteRpcError('CONFLICT', error.message.slice(0, 512))
    }
    if (/unavailable|paused|disabled/i.test(error.message)) {
      throw new RemoteRpcError('TARGET_UNAVAILABLE', error.message.slice(0, 512))
    }
  }
  throw error
}

function resolveBuiltinResourceRefs(agent: AgentEntity): {
  mcps: AgentResourceRef[]
  skills: AgentResourceRef[]
  knowledgeBases: AgentResourceRef[]
} {
  const mcpIdSet = new Set(agent.mcps ?? [])
  const mcps: AgentResourceRef[] = []
  if (mcpIdSet.size > 0) {
    const allServers = mcpServerService.list({}).items
    const serverById = new Map(allServers.map((server) => [server.id, server]))
    for (const id of agent.mcps ?? []) {
      if (mcps.length >= MAX_RESOURCE_REFS) break
      const server = serverById.get(id)
      if (!server) continue
      const safeId = wireText(server.id, 256)
      if (!safeId) continue
      mcps.push({
        id: safeId,
        name: wireLabelText(server.name, server.id, 1024),
        enabled: Boolean(server.isActive)
      })
    }
  }

  const skills: AgentResourceRef[] = []
  try {
    const agentSkills = agentGlobalSkillService.list({ agentId: agent.id })
    for (const skill of agentSkills) {
      if (skills.length >= MAX_RESOURCE_REFS) break
      const safeId = wireText(skill.id, 256)
      if (!safeId) continue
      skills.push({
        id: safeId,
        name: wireLabelText(skill.name, skill.id, 1024),
        enabled: Boolean(skill.isEnabled)
      })
    }
  } catch {
    // Graceful degradation when skill catalog cannot be read.
  }

  const knowledgeBases: AgentResourceRef[] = []
  for (const kbId of agent.knowledgeBaseIds ?? []) {
    if (knowledgeBases.length >= MAX_RESOURCE_REFS) break
    try {
      const kb = knowledgeBaseService.getById(kbId)
      const safeId = wireText(kb.id, 256)
      if (!safeId) continue
      knowledgeBases.push({
        id: safeId,
        name: wireLabelText(kb.name, kb.id, 1024),
        enabled: true
      })
    } catch {
      // Skip deleted or missing knowledge bases without failing agent detail reads.
    }
  }

  return { mcps, skills, knowledgeBases }
}

async function buildAgentDetail(
  agent: AgentEntity,
  sessionId: string | undefined,
  ctx: AgentHandlerContext
): Promise<AgentDetail> {
  const avatar = await resolveRemoteAgentAvatar(agent)
  ctx.access.requireAgent()

  const emojiRaw = agent.configuration?.avatar?.trim() || '🤖'
  const emoji = emojiRaw.length <= 64 ? emojiRaw : '🤖'
  const description = agent.description ? wireText(agent.description, 4096) : undefined
  const { model, modelDefaultKind } = resolveAgentModelSummary(agent)

  if (agent.type === 'local') {
    const { control: permission } = resolveLocalPermissionForAgent(agent, sessionId)
    return {
      agentId: agent.id,
      agentType: mapAgentType(agent.type),
      name: wireLabelText(agent.name, agent.id, 4096),
      ...(description ? { description } : {}),
      emoji,
      ...(avatar ? { avatar } : {}),
      model,
      modelDefaultKind,
      permission,
      ...(agent.localRuntime ? { localRuntime: mapLocalRuntimeSummary(agent.localRuntime) } : {}),
      updatedAt: new Date(agent.updatedAt).toISOString()
    }
  }

  const instructionsRaw = agent.instructions ?? ''
  const instructionsResult = instructionsRaw ? truncateUtf8(instructionsRaw) : undefined
  const permissionMode = normalizePermissionMode(agent.configuration?.permission_mode)
  const permission = mapBuiltinPermissionControl(agent.type, permissionMode)
  const resources = resolveBuiltinResourceRefs(agent)
  const reasoningEffort = agent.configuration?.reasoning_effort
    ? mapReasoningEffort(agent.configuration.reasoning_effort)
    : undefined
  const serviceTier = agent.configuration?.service_tier ? mapServiceTier(agent.configuration.service_tier) : undefined

  return {
    agentId: agent.id,
    agentType: mapAgentType(agent.type),
    name: wireLabelText(agent.name, agent.id, 4096),
    ...(description ? { description } : {}),
    emoji,
    ...(avatar ? { avatar } : {}),
    ...(instructionsResult ? { instructions: instructionsResult.text } : {}),
    ...(instructionsResult?.truncated ? { instructionsTruncated: true } : {}),
    model,
    modelDefaultKind,
    permission,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    mcps: resources.mcps,
    skills: resources.skills,
    knowledgeBases: resources.knowledgeBases,
    updatedAt: new Date(agent.updatedAt).toISOString()
  }
}

function getAgentOrThrow(agentId: string): AgentEntity {
  const agent = agentService.getAgent(agentId)
  if (!agent) throw new RemoteRpcError('NOT_FOUND', 'Agent not found')
  return agent
}

function assertSessionBelongsToAgent(sessionId: string, agentId: string): AgentSessionEntity {
  const session = getSession(sessionId)
  if (session.agentId !== agentId) {
    throw new RemoteRpcError('NOT_FOUND', 'Session does not belong to this agent')
  }
  return session
}

async function maybeRefreshCherryCloud(providerId: string, ctx: AgentHandlerContext): Promise<void> {
  if (!isManagedCherryCloudModel(providerId)) return
  try {
    await application.get('CherryCloudService').syncEntitledModelsIfStale()
  } catch {
    throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Cherry Cloud model availability could not be refreshed')
  }
  ctx.access.requireAgent()
}

function validateLocalPermissionMode(
  agent: AgentEntity,
  permissionMode: AgentPermissionMode,
  sessionId?: string
): void {
  const { selection } = resolveLocalPermissionForAgent(agent, sessionId)
  if (!selection) {
    throw new RemoteRpcError('CONFLICT', 'This local agent does not support configuring permission modes')
  }
  const supported = selection.options.some((choice) => choice.permissionMode === permissionMode)
  if (!supported) {
    throw new RemoteRpcError('CONFLICT', `Permission mode ${permissionMode} is not supported by this local agent`)
  }
}

export function createControlHandlers(ctx: AgentHandlerContext): AgentHandlerMap<ControlMethod> {
  return {
    'agent.agents.get': async ({ agentId, sessionId }) => {
      const agent = getAgentOrThrow(agentId)
      if (sessionId) assertSessionBelongsToAgent(sessionId, agentId)
      return { agent: await buildAgentDetail(agent, sessionId, ctx) }
    },

    'agent.agents.updateControls': async (params) => {
      const agent = getAgentOrThrow(params.agentId)
      if (params.sessionId) assertSessionBelongsToAgent(params.sessionId, params.agentId)

      const runtime = application.get('AgentSessionRuntimeService')
      try {
        runtime.assertFullAccessConfirmation(params.permissionMode, params.confirmedFullAccess)
      } catch (error) {
        mapControlError(error)
      }

      const updates: UpdateAgentDto = {}
      const configurationPatch: NonNullable<UpdateAgentDto['configuration']> = {}

      if (agent.type === 'local') {
        if (
          params.reasoningEffort !== undefined ||
          params.serviceTier !== undefined ||
          params.reasoningValidationModel !== undefined
        ) {
          throw new RemoteRpcError('CONFLICT', 'Local agents configure effort per session rather than on the agent')
        }
        const binding = agentProviderService.getBinding(agent.id)
        if (!binding?.enabled) {
          throw new RemoteRpcError('TARGET_UNAVAILABLE', 'Local agent is disabled')
        }
        if (params.permissionMode !== undefined) {
          validateLocalPermissionMode(agent, params.permissionMode, params.sessionId)
          configurationPatch.permission_mode = params.permissionMode
        }
        if (params.model !== undefined) {
          if (params.model === null) {
            updates.localRuntime = {
              nativeModel: undefined,
              sourceModelId: undefined,
              sourceModelViaGateway: undefined
            }
          } else if (isLocalNativeProviderId(params.model.providerId)) {
            const verified = await verifyLocalNativeModel(agent.id, params.model)
            ctx.access.requireAgent()
            if (verified.status !== 'ok') {
              throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected model is no longer available')
            }
            updates.localRuntime = {
              nativeModel: params.model.modelId,
              sourceModelId: undefined,
              sourceModelViaGateway: undefined
            }
          } else {
            if (!supportsLocalAgentGatewayModels(binding)) {
              throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected model is no longer available')
            }
            await maybeRefreshCherryCloud(params.model.providerId, ctx)
            const matched = selectableLocalGatewayModels(binding, params.model)[0]
            if (!matched) {
              throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected model is no longer available')
            }
            updates.localRuntime = {
              nativeModel: undefined,
              sourceModelId: matched.id,
              sourceModelViaGateway: true
            }
          }
        }
      } else {
        if (params.permissionMode !== undefined) {
          const allowed: readonly AgentPermissionMode[] = AGENT_RUNTIME_CAPABILITIES[agent.type].permissionModes
          if (!allowed.includes(params.permissionMode)) {
            throw new RemoteRpcError(
              'CONFLICT',
              `Permission mode ${params.permissionMode} is not supported by this agent`
            )
          }
          configurationPatch.permission_mode = params.permissionMode
        }

        let nextModelId: UniqueModelId | null | undefined
        if (params.model !== undefined) {
          if (params.model === null) {
            throw new RemoteRpcError('CONFLICT', 'Built-in agents require a default model')
          }
          if (isLocalNativeProviderId(params.model.providerId)) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected model is no longer available')
          }
          await maybeRefreshCherryCloud(params.model.providerId, ctx)
          const matched = selectableModels(agent.type, params.model)[0]
          if (!matched) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected model is no longer available')
          }
          updates.model = matched.id
          nextModelId = matched.id
        }

        if (params.reasoningEffort !== undefined) {
          configurationPatch.reasoning_effort = params.reasoningEffort
        }
        if (params.reasoningValidationModel !== undefined) {
          updates.reasoningValidationModelId = createUniqueModelId(
            params.reasoningValidationModel.providerId,
            params.reasoningValidationModel.modelId
          )
        }
        if (params.serviceTier !== undefined) {
          const effectiveModelId =
            updates.reasoningValidationModelId ?? (nextModelId !== undefined ? nextModelId : agent.model)
          const effectiveModel = effectiveModelId
            ? modelService.findByIdTx(application.get('DbService').getDb(), effectiveModelId)
            : null
          const supportedTiers = effectiveModel?.requestControls?.serviceTier?.options
          if (params.serviceTier !== 'standard' && (!supportedTiers || !supportedTiers.includes(params.serviceTier))) {
            throw new RemoteRpcError('CONFLICT', `Service tier ${params.serviceTier} is not supported by this model`)
          }
          configurationPatch.service_tier = params.serviceTier
        }
      }

      if (Object.keys(configurationPatch).length > 0) {
        updates.configuration = configurationPatch
      }

      let updated: AgentEntity | null
      try {
        updated = agentService.updateAgent(agent.id, updates)
      } catch (error) {
        mapControlError(error)
      }
      if (!updated) throw new RemoteRpcError('NOT_FOUND', 'Agent not found')
      return { agent: await buildAgentDetail(updated, params.sessionId, ctx) }
    },

    'agent.sessions.setModel': async ({ sessionId, model }) => {
      const session = getSession(sessionId)
      if (!session.agentId) throw new RemoteRpcError('NOT_FOUND', 'Session has no active agent')
      const agent = getAgentOrThrow(session.agentId)
      const runtime = application.get('AgentSessionRuntimeService')

      let target: SessionModelSelectionInput
      if (agent.type !== 'local') {
        if (model === null) {
          target = { kind: 'builtin', modelId: null }
        } else {
          if (isLocalNativeProviderId(model.providerId)) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
          }
          await maybeRefreshCherryCloud(model.providerId, ctx)
          const matched = selectableModels(agent.type, model)[0]
          if (!matched) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
          }
          target = { kind: 'builtin', modelId: matched.id }
        }
      } else {
        const binding = agentProviderService.getBinding(agent.id)
        if (!binding?.enabled) {
          throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Local agent is disabled')
        }
        if (model === null) {
          target = { kind: 'local', selection: null }
        } else if (isLocalNativeProviderId(model.providerId)) {
          const expectedProviderId = localNativeProviderId(binding.providerId)
          if (model.providerId !== expectedProviderId) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
          }
          const liveView = runtime.getLocalSessionView?.(sessionId)
          const inLiveCatalog = Boolean(liveView?.info?.models?.some((candidate) => candidate.id === model.modelId))
          if (!inLiveCatalog) {
            const verified = await verifyLocalNativeModel(agent.id, model)
            ctx.access.requireAgent()
            if (verified.status !== 'ok') {
              throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
            }
          }
          target = { kind: 'local', selection: { kind: 'native', modelId: model.modelId } }
        } else {
          if (!supportsLocalAgentGatewayModels(binding)) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
          }
          await maybeRefreshCherryCloud(model.providerId, ctx)
          const matched = selectableLocalGatewayModels(binding, model)[0]
          if (!matched) {
            throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
          }
          target = { kind: 'local', selection: { kind: 'cherry', modelId: matched.id } }
        }
      }

      try {
        await runtime.setSessionModel(sessionId, target)
      } catch (error) {
        mapControlError(error)
      }
      ctx.access.requireAgent()
      return { session: ctx.summaryOf(sessionId) }
    },

    'agent.sessions.setEffort': async ({ sessionId, controlId, value, modelId }) => {
      const session = getSession(sessionId)
      if (!session.agentId) throw new RemoteRpcError('NOT_FOUND', 'Session has no active agent')
      const agent = getAgentOrThrow(session.agentId)
      const runtime = application.get('AgentSessionRuntimeService')
      const streamManager = application.getExisting?.('AiStreamManager') ?? application.get('AiStreamManager')

      if (agent.type !== 'local') {
        if (
          runtime.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
          streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
        ) {
          throw new RemoteRpcError('CONFLICT', 'Session is busy')
        }
        if (controlId !== 'reasoning_effort') {
          throw new RemoteRpcError('CONFLICT', 'This session option is no longer available')
        }
        const parsedValue = reasoningEffortOptionSchema.safeParse(value)
        if (!parsedValue.success) {
          throw new RemoteRpcError('CONFLICT', 'This session option value is no longer available')
        }
        const effectiveModelId = session.model ?? agent.model
        if (modelId !== undefined) {
          if (
            !effectiveModelId ||
            (modelId !== effectiveModelId && modelId !== parseUniqueModelId(effectiveModelId).modelId)
          ) {
            throw new RemoteRpcError('CONFLICT', 'This session option is no longer available')
          }
        }
        const effectiveModel = effectiveModelId
          ? modelService.findByIdTx(application.get('DbService').getDb(), effectiveModelId)
          : null
        if (effectiveModel) {
          const supported = deriveThinkingOptions(effectiveModel)
          if (supported?.length) {
            if (parsedValue.data !== 'default' && !supported.includes(parsedValue.data)) {
              throw new RemoteRpcError('CONFLICT', 'This session option value is no longer available')
            }
          } else if (parsedValue.data !== 'default') {
            throw new RemoteRpcError('CONFLICT', 'This session option value is no longer available')
          }
        }
        try {
          agentService.updateAgent(agent.id, {
            configuration: { reasoning_effort: parsedValue.data },
            ...(effectiveModelId ? { reasoningValidationModelId: effectiveModelId } : {})
          })
        } catch (error) {
          mapControlError(error)
        }
        return { session: ctx.summaryOf(sessionId) }
      }

      const binding = agentProviderService.getBinding(agent.id)
      if (!binding?.enabled) {
        throw new RemoteRpcError('TARGET_UNAVAILABLE', 'Local agent is disabled')
      }
      const view = runtime.getLocalSessionView?.(sessionId)
      const protocol = getLocalAgentProtocol(binding.presetId)
      const activeThoughtLevel =
        view?.info?.thoughtLevel ?? (view?.info === null ? view.cachedInfo?.thoughtLevel : undefined)
      if (view?.info || activeThoughtLevel) {
        const catalogModels = view?.info?.models ?? (view?.info === null ? view.cachedInfo?.models : undefined)
        const effectiveModelId =
          modelId === undefined
            ? activeThoughtLevel?.modelId
            : activeThoughtLevel?.modelId && modelIdsEquivalent(modelId, activeThoughtLevel.modelId, catalogModels)
              ? activeThoughtLevel.modelId
              : modelId
        try {
          await runtime.setLocalThoughtLevel(sessionId, controlId, value, effectiveModelId)
        } catch (error) {
          mapControlError(error)
        }
      } else if (protocol !== 'acp') {
        if (
          runtime.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
          streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
        ) {
          throw new RemoteRpcError('CONFLICT', 'Session is busy')
        }
        const sessionModel = agentSessionService.getLocalModel(sessionId)
        const usesGatewayModel =
          sessionModel?.kind === 'cherry' || (!sessionModel && Boolean(effectiveLocalAgentGatewayModelId(binding)))
        if (usesGatewayModel) {
          throw new RemoteRpcError('CONFLICT', 'This session option is no longer available')
        }
        const effectiveNativeModelId = sessionModel?.kind === 'native' ? sessionModel.modelId : binding.nativeModel
        const targetModelId = modelId ?? effectiveNativeModelId
        const probe = await probeLocalNativeModels(binding, { bypassCache: false })
        ctx.access.requireAgent()
        if (!probe.ok) {
          throw new RemoteRpcError('TARGET_UNAVAILABLE', 'Local agent effort options are unavailable')
        }
        if (
          modelId !== undefined &&
          effectiveNativeModelId !== undefined &&
          !modelIdsEquivalent(modelId, effectiveNativeModelId, probe.models)
        ) {
          throw new RemoteRpcError('CONFLICT', 'This session option is no longer available')
        }
        const exactMatch = targetModelId
          ? probe.models.find((item) => item.id === targetModelId || item.resolvedModel === targetModelId)
          : protocol === 'cursor'
            ? probe.models.find((item) => item.id === CURSOR_AUTO_MODEL_ID)
            : undefined
        const matchedModel =
          exactMatch ?? (targetModelId ? undefined : probe.models.find((item) => Boolean(item.effort?.options.length)))
        const validControlId =
          protocol === 'claude'
            ? controlId === 'claude-effort'
            : protocol === 'codex'
              ? controlId === 'codex-effort'
              : controlId === matchedModel?.effort?.id || isCursorEffortControlAlias(controlId)
        if (!validControlId) {
          throw new RemoteRpcError('CONFLICT', 'This session option is no longer available')
        }
        const advertised = matchedModel?.effort?.options ?? []
        const allowed =
          advertised.length > 0 &&
          (advertised.some((opt) => opt.value === value) ||
            ((protocol === 'claude' || protocol === 'codex') && value === 'default'))
        if (!allowed) {
          throw new RemoteRpcError('CONFLICT', 'This session option value is no longer available')
        }
        // Canonicalize Cursor aliases to the catalog's real parameter ID (or wildcard '') so first-connect restore matches CursorConnection.setThoughtLevel.
        const persistedControlId = protocol === 'cursor' ? (exactMatch?.effort?.id ?? '') : controlId
        try {
          runtime.setIdleLocalThoughtLevel(sessionId, {
            configId: persistedControlId,
            value,
            ...(targetModelId ? { modelId: targetModelId } : {})
          })
        } catch (error) {
          mapControlError(error)
        }
      } else {
        try {
          await runtime.setLocalThoughtLevel(sessionId, controlId, value, modelId)
        } catch (error) {
          mapControlError(error)
        }
      }
      ctx.access.requireAgent()
      return { session: ctx.summaryOf(sessionId) }
    },

    'agent.sessions.setConfigOption': async ({ sessionId, configId, value, confirmedRisk }) => {
      getSession(sessionId)
      const runtime = application.get('AgentSessionRuntimeService')
      try {
        await runtime.setLocalConfigOption(sessionId, configId, value, {
          enforceRiskConfirmation: true,
          confirmedRisk
        })
      } catch (error) {
        mapControlError(error)
      }
      ctx.access.requireAgent()
      return { session: ctx.summaryOf(sessionId) }
    },

    'agent.sessions.prepareControls': async ({ sessionId }) => {
      const session = getSession(sessionId)
      const agent = session.agentId ? agentService.getAgent(session.agentId) : null
      if (
        agent?.type === 'local' &&
        agent.localRuntime?.enabled &&
        getLocalAgentProtocol(agent.localRuntime.presetId) === 'acp'
      ) {
        const runtime = application.get('AgentSessionRuntimeService')
        try {
          await runtime.prepareLocalSessionControls(sessionId)
        } catch (error) {
          mapControlError(error)
        }
        ctx.access.requireAgent()
      }
      return { session: ctx.summaryOf(sessionId) }
    }
  }
}

export function resolveDefaultEffortControlId(agentId: string): string {
  const agent = agentService.getAgent(agentId)
  if (agent?.type !== 'local' || !agent.localRuntime) return ''
  const protocol = getLocalAgentProtocol(agent.localRuntime.presetId)
  switch (protocol) {
    case 'claude':
      return 'claude-effort'
    case 'codex':
      return 'codex-effort'
    case 'cursor':
    case 'acp':
      return ''
  }
}

export function resolveInitialEffortControlId(
  agentId: string,
  requestedControlId: string | undefined,
  modelId: string | undefined
): string {
  const agent = agentService.getAgent(agentId)
  if (agent?.type !== 'local' || !agent.localRuntime) return requestedControlId ?? ''
  const protocol = getLocalAgentProtocol(agent.localRuntime.presetId)
  if (protocol === 'cursor') {
    const binding = agentProviderService.getBinding(agentId)
    const targetModelId = modelId ?? binding?.nativeModel ?? CURSOR_AUTO_MODEL_ID
    const cached = binding ? peekCachedLocalNativeModels(binding) : undefined
    const matched = cached?.find((item) => item.id === targetModelId || item.resolvedModel === targetModelId)
    if (matched?.effort?.id && (!requestedControlId || isCursorEffortControlAlias(requestedControlId))) {
      return matched.effort.id
    }
    if (!requestedControlId || isCursorEffortControlAlias(requestedControlId)) {
      return ''
    }
    return requestedControlId
  }
  return requestedControlId ?? resolveDefaultEffortControlId(agentId)
}
