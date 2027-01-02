import { randomUUID } from 'node:crypto'

import { dialog } from 'electron'

import { application } from '@application'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService, BuiltinAgentAlreadyActiveError } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { AgentSessionForkSourceError } from '@data/services/AgentSessionForkService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { loggerService } from '@logger'
import { previewAgentConfigChange } from '@main/ai/agents/agentConfigTool'
import { AgentTaskDomainError } from '@main/ai/agents/AgentJobsService'
import { AgentSessionArchiveBusyError } from '@main/ai/agents/AgentLifecycleService'
import { WorkspaceInstallDirectoryError } from '@main/ai/agents/agentWorkspaceInstallDirectory'
import { createAgent } from '@main/ai/agents/createAgent'
import { createBuiltinAssistantSession } from '@main/ai/agents/createBuiltinAssistantSession'
import { createBuiltinSkillSession } from '@main/ai/agents/createBuiltinSkillSession'
import { createFeedbackSession } from '@main/ai/agents/createFeedbackSession'
import { BuiltinAssistantMissingError } from '@main/ai/agents/requireBuiltinAssistant'
import { childTimelines } from '@main/ai/agentSession/childTimelines'
import { readToolResult } from '@main/ai/messages/toolResultRead'
import { generateProfileStarters } from '@main/ai/profileStarters'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import {
  checkLocalAgent,
  invalidateLocalAgentCapabilities,
  invalidateLocalWarmAgent,
  listLocalAgentModels
} from '@main/ai/runtime/LocalRuntimeDriver'
import { AiStreamAdmissionError, type MainDispatchRequest } from '@main/ai/streamManager'
import { openRequestPath } from '@main/services/file'
import { protectLocalAgentEnvironment, resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import {
  detectLocalAgents,
  openLocalAgentTerminal,
  selectLocalAgentModel,
  selectLocalRuntimeModel
} from '@main/services/localRuntime'
import { isAgentSessionForkFailureReason } from '@shared/ai/agentSessionFork'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { LocalAgentAccount, LocalAgentConfiguration } from '@shared/ai/localAgent'
import type { ProjectionNotification } from '@shared/ai/messageProjection'
import { ErrorCode, isDataApiError, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { aiRequestSchemas } from '@shared/ipc/schemas/ai'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { exposeAiError } from './exposeAiError'

const logger = loggerService.withContext('ipc/ai')

function resolveLocalAgentRequest<T extends LocalAgentConfiguration>(
  draft: T,
  agentId?: string,
  runtimeId?: string
): T & { account?: LocalAgentAccount } {
  const saved = runtimeId
    ? agentProviderService.getRuntimeWithCredentials(runtimeId, { includeDeleted: true })
    : agentId
      ? agentProviderService.getBinding(agentId)
      : undefined
  if (
    !saved ||
    draft.presetId !== saved.presetId ||
    draft.executableOverride !== saved.executableOverride ||
    draft.args.length !== saved.args.length ||
    draft.args.some((arg, index) => arg !== saved.args[index]) ||
    Object.keys(draft.env).length !== Object.keys(saved.env).length ||
    Object.entries(draft.env).some(([key, value]) => value !== saved.env[key])
  )
    return draft

  return { ...draft, env: resolveLocalAgentCredentials(saved).env, account: saved.account }
}

async function exposeWorkspaceInstallDirectoryError<T>(op: () => T | Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (error) {
    if (error instanceof WorkspaceInstallDirectoryError) {
      throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_INSTALL_DIRECTORY, error.message, {
        workspacePath: error.workspacePath,
        installDirectory: error.installDirectory
      })
    }
    throw error
  }
}

function resolveAffectedLocalAgentIds(agentId?: string, runtimeId?: string): string[] {
  const ids = new Set<string>()
  if (agentId) ids.add(agentId)
  if (runtimeId) {
    for (const boundId of agentProviderService.listBoundAgentIds(runtimeId, { activeOnly: true })) {
      ids.add(boundId)
    }
  }
  return [...ids]
}

async function ensureDefaultAgentForLocalRuntime(runtimeId: string, name: string, enabled: boolean) {
  if (!enabled) return undefined
  if (agentProviderService.listBoundAgentIds(runtimeId, { activeOnly: true }).length > 0) return undefined
  return createAgent({
    type: 'local',
    name,
    model: null,
    localRuntime: { runtimeId, enabled: true }
  })
}

async function notifyLocalRuntimeBoundAgents(
  affectedAgentIds: readonly string[],
  options: { enabled: boolean; wasEnabled?: boolean; presetId?: string }
) {
  const authService = application.get('LocalAgentAuthService')
  const runtimeService = application.getExisting?.('AgentSessionRuntimeService')
  const channelManager = application.getExisting?.('ChannelManager')
  const lifecycleService = application.getExisting?.('AgentLifecycleService')
  if (!options.enabled && affectedAgentIds.length > 0) {
    if (lifecycleService?.stopLocalRuntimeAgents) {
      await lifecycleService.stopLocalRuntimeAgents(affectedAgentIds)
    } else {
      const sessionIds = [
        ...new Set(affectedAgentIds.flatMap((agentId) => agentSessionService.listIdsByAgent(agentId)))
      ]
      const streamManager = application.getExisting?.('AiStreamManager')
      for (const sessionId of sessionIds) {
        streamManager?.pauseRuntimeTurn?.(buildAgentSessionTopicId(sessionId), 'local-runtime-disabled')
      }
      if (runtimeService?.closeSession) {
        await Promise.allSettled(sessionIds.map((sessionId) => runtimeService.closeSession(sessionId, true)))
      }
    }
  }
  for (const agentId of affectedAgentIds) {
    void invalidateLocalWarmAgent(agentId).catch(() => {})
    if (!options.enabled) {
      authService.onLocalAgentDisabled(agentId)
    } else if (!options.wasEnabled) {
      authService.onLocalAgentEnabled(agentId)
    } else {
      authService.invalidateAgentSubscriptionUsage(agentId)
    }
    runtimeService?.refreshIdleLocalSessionsForAgent?.(agentId)
    channelManager?.reconcileAgent?.(agentId, !options.enabled)
  }
  if (!options.wasEnabled && options.enabled && options.presetId) {
    application.get('LocalAgentInstallService').onLocalAgentEnabled(options.presetId)
  }
  if (lifecycleService && affectedAgentIds.length > 0) {
    void lifecycleService.reconcile?.()
  }
}

async function exposeAiStreamAdmission<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (error) {
    if (error instanceof AgentSessionEditError) {
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED, error.reason, { reason: error.reason })
    }
    if (error instanceof AiStreamAdmissionError) {
      throw new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, error.reason, { reason: error.reason })
    }
    throw error
  }
}

/**
 * The caller window's `WebContents`, resolved from its WindowId — the stream listener
 * needs the raw `WebContents` for its directed `send` + liveness, which IpcApi hides
 * behind `senderId`. `undefined` when the sender is not a managed window (null senderId
 * or window already gone); stream open/attach reject on that, detach treats it as a no-op.
 */
function senderWebContents(senderId: WindowId | null): Electron.WebContents | undefined {
  if (senderId == null) return undefined
  return application.get('WindowManager').getWindow(senderId)?.webContents
}

const followupEditors = new WeakMap<Electron.WebContents, { id?: string }>()
const liveFollowupEditors = new Set<string>()

function followupEditOwner(sender: Electron.WebContents) {
  let editor = followupEditors.get(sender)
  if (!editor) {
    const windowEditor: { id?: string } = {}
    const invalidate = () => {
      if (windowEditor.id) liveFollowupEditors.delete(windowEditor.id)
      windowEditor.id = undefined
    }
    sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) invalidate()
    })
    sender.on('render-process-gone', invalidate)
    sender.once('destroyed', invalidate)
    followupEditors.set(sender, windowEditor)
    editor = windowEditor
  }
  const id = (editor.id ??= randomUUID())
  liveFollowupEditors.add(id)
  return { id, isLive: (owner: string) => liveFollowupEditors.has(owner) }
}

/**
 * Domain → transport translation for `ai.agent.task.*` commands. The internal
 * `JOB_SCHEDULE_TRIGGER_INVALID` (a user input error the form must branch on)
 * becomes the AI-domain `AI_AGENT_TASK_TRIGGER_INVALID` IpcError — without this
 * `IpcError.from` would normalize the coded Error to `INTERNAL` and the
 * renderer would lose its branching key. Everything else rethrows untouched.
 */
async function exposeAgentTaskError<T>(op: () => T | Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (e) {
    if (
      (e instanceof AgentTaskDomainError && e.code === 'TRIGGER_INVALID') ||
      (e instanceof Error && (e as { code?: string }).code === JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID)
    ) {
      throw new IpcError(aiErrorCodes.AI_AGENT_TASK_TRIGGER_INVALID, e.message)
    }
    throw e
  }
}

function agentTaskNotFound(taskId: string): IpcError {
  return new IpcError(aiErrorCodes.AI_AGENT_TASK_NOT_FOUND, `Task not found: ${taskId}`)
}

async function restoreAgentSession(sessionId: string) {
  try {
    return await application.get('AgentLifecycleService').restoreSession(sessionId)
  } catch (e) {
    if (isDataApiError(e) && e.code === ErrorCode.NOT_FOUND) {
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, e.message)
    }
    throw e
  }
}

async function reassignAgentSession(sessionId: string, agentId: string) {
  try {
    return await application.get('AgentLifecycleService').reassignSession(sessionId, { agentId })
  } catch (e) {
    if (isDataApiResourceNotFoundError(e, 'Agent')) throw new IpcError(aiErrorCodes.AI_AGENT_NOT_FOUND, e.message)
    if (isDataApiError(e) && e.code === ErrorCode.NOT_FOUND) {
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, e.message)
    }
    if (isDataApiError(e) && (e.code === ErrorCode.RESOURCE_LOCKED || e.code === ErrorCode.INVALID_OPERATION)) {
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_REASSIGN_REJECTED, e.message)
    }
    throw e
  }
}

function exposeAssistantMissing<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof BuiltinAssistantMissingError) {
      throw new IpcError(aiErrorCodes.AI_AGENT_ASSISTANT_MISSING, error.message)
    }
    throw error
  }
}

async function exposeAgentSessionArchiveError<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof AgentSessionArchiveBusyError) {
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_ARCHIVE_BUSY, error.message, {
        sessionIds: error.sessionIds
      })
    }
    if (isDataApiError(error) && error.code === ErrorCode.INVALID_OPERATION) {
      const operation = (error.details as { operation?: string } | undefined)?.operation
      if (operation === 'delete pinned session') {
        throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_PINNED, error.message)
      }
    }
    throw error
  }
}

export const aiHandlers: IpcHandlersFor<typeof aiRequestSchemas> = {
  'ai.agent.delegation.read': async ({ originSessionId, requestId }) =>
    application.get('AgentDelegationService').read(originSessionId, requestId),
  'ai.agent.delegation.cancel': ({ originSessionId, requestId }) =>
    application.get('AgentDelegationService').cancel(originSessionId, requestId),
  'ai.agent.delegation.respond': async ({ originSessionId, requestId, approvalId, ...decision }, { senderId }) => {
    if (!senderId) return false
    return application.get('AgentDelegationService').respond(originSessionId, requestId, approvalId, decision)
  },
  'ai.agent.session.predict_prompt': (input) => application.get('AgentSessionRuntimeService').predictPrompt(input),
  'ai.agent.session.abort_prediction': async ({ sessionId, requestId }) =>
    application.get('AgentSessionRuntimeService').abortPromptPrediction(sessionId, requestId),
  'ai.agent.import.prepare': async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'DeepSeek', extensions: ['zip'] }]
    })
    if (result.canceled || !result.filePaths[0]) return null
    return application.get('AgentImportService').prepare(result.filePaths[0])
  },
  'ai.agent.import.status': async () => application.get('AgentImportService').status(),
  'ai.agent.import.start': async ({ id }) => application.get('AgentImportService').start(id),
  'ai.agent.import.cancel': async ({ id }) => application.get('AgentImportService').cancel(id),

  'ai.projection.attach': ({ target, subscriptionId }, { senderId }) => {
    const sender = senderWebContents(senderId)
    if (!sender || senderId === null) throw new Error('Projection subscription requires a window')
    const send = (update: ProjectionNotification) =>
      application.get('IpcApiService').send(senderId, 'ai.projection.changed', { subscriptionId, update })
    return target.kind === 'topic'
      ? application.get('AiStreamManager').attachProjection(sender, target.topicId, subscriptionId, send)
      : childTimelines.attach(sender, target.sessionId, target.toolCallId, subscriptionId, send)
  },
  'ai.projection.detach': async ({ target, subscriptionId }, { senderId }) => {
    const sender = senderWebContents(senderId)
    if (!sender) return
    if (target.kind === 'topic') application.get('AiStreamManager').detachProjection(sender, subscriptionId)
    else childTimelines.subscriptions.detach(sender, subscriptionId)
  },
  'ai.agent.child.message': ({ sessionId, contextId, text }) =>
    application.get('AgentSessionRuntimeService').messageChild(sessionId, contextId, text),
  'ai.claude_code.binary.status': async () => application.get('ClaudeCodeBinaryService').getStatus(),
  'ai.claude_code.binary.ensure': async () => application.get('ClaudeCodeBinaryService').ensure(),
  'ai.claude_code.binary.retry': async () => application.get('ClaudeCodeBinaryService').ensure(true),
  // ── One-shot model calls — AiService owns the provider clients. ──
  // A renderer one-shot call has no topic; it is its own conversation.
  'ai.text.generate': ({ requestId, streamDeltas, ...request }, { senderId }) => {
    const generate = { ...request, conversation: { id: `one-shot:${randomUUID()}` } }
    return exposeAiError('ai.text.generate', () => {
      if (requestId && streamDeltas && senderId) {
        return application
          .get('AiService')
          .runTextStreamRequest(requestId, generate, (delta) =>
            application.get('IpcApiService').send(senderId, 'ai.text.delta', { requestId, delta })
          )
      }
      return requestId
        ? application.get('AiService').runTextRequest(requestId, generate)
        : application.get('AiService').generateText(generate)
    })
  },
  'ai.profile_starters.generate': (input) =>
    exposeAiError('ai.profile_starters.generate', () => generateProfileStarters(input)),
  'ai.text.abort': async ({ requestId }) => {
    application.get('AiService').abortRequest(requestId)
  },
  'ai.embedding.embed_many': (request) =>
    exposeAiError('ai.embedding.embed_many', () => application.get('AiService').embedMany(request)),
  'ai.image.generate': ({ requestId, payload }) =>
    exposeAiError('ai.image.generate', () => application.get('AiService').runImageRequest(requestId, payload)),
  'ai.image.abort': async ({ requestId }) => {
    application.get('AiService').abortRequest(requestId)
  },

  // ── Provider model catalog & reachability probe. ──
  'ai.provider.model.list': (request) =>
    exposeAiError('ai.provider.model.list', () => application.get('AiService').listModels(request)),
  'ai.provider.model.check': (request) =>
    exposeAiError('ai.provider.model.check', () => application.get('AiService').checkModel(request)),

  // ── Streaming chat — delegate to AiStreamManager, which owns the stream registry. ──
  'ai.stream.open': async (request, { senderId }) => {
    if (!senderId) throw new Error('ai.stream.open requires a managed window')
    const wc = senderWebContents(senderId)
    if (!wc) throw new Error('ai.stream.open requires a managed window')
    const dispatchRequest: MainDispatchRequest = { ...request, interactionWindowId: senderId }
    return exposeAiStreamAdmission(() => application.get('AiStreamManager').dispatchCommand(dispatchRequest))
  },
  'ai.stream.attach': async (request, { senderId }) => {
    const wc = senderWebContents(senderId)
    if (!wc) throw new Error('ai.stream.attach requires a managed window')
    return application.get('AiStreamManager').attach(wc, request)
  },
  'ai.stream.detach': async (request, { senderId }) => {
    // Best-effort: a gone window has no listener to remove, so a missing WebContents is a no-op.
    const wc = senderWebContents(senderId)
    if (wc) application.get('AiStreamManager').detach(wc, request)
  },
  'ai.stream.abort': async ({ topicId }) => {
    await application.get('AiStreamManager').abortAndDrain(topicId, 'user-requested')
  },

  // ── Composer follow-up queue — main memory is the authority; windows are editors/viewers. ──
  'ai.followups.enqueue': async (input, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.enqueue requires a managed window')
    return application.get('ComposerFollowupQueueService').enqueue(input, senderId)
  },
  'ai.followups.remove': async ({ topicId, id }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.remove requires a managed window')
    return application.get('ComposerFollowupQueueService').remove(topicId, id)
  },
  'ai.followups.reorder': async ({ topicId, before, after }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.reorder requires a managed window')
    return application.get('ComposerFollowupQueueService').reorder(topicId, before, after)
  },
  'ai.followups.set_paused': async ({ topicId, paused }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.set_paused requires a managed window')
    return application.get('ComposerFollowupQueueService').setPaused(topicId, paused)
  },
  'ai.followups.send': ({ topicId, id }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.send requires a managed window')
    return application.get('ComposerFollowupQueueService').send(topicId, id)
  },
  'ai.followups.begin_edit': async ({ topicId, id, outgoing }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.begin_edit requires a managed window')
    return application.get('ComposerFollowupQueueService').beginEdit(topicId, id, senderId, outgoing)
  },
  'ai.followups.release_edit': async ({ topicId, id, consume }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.release_edit requires a managed window')
    return application.get('ComposerFollowupQueueService').releaseEdit(topicId, id, senderId, { consume })
  },

  // ── Tool calls — deferred output lookup + approval decisions. ──
  'ai.tool.get_result': readToolResult,
  // The continuation dispatch streams to the caller window, so it needs that window's WebContents.
  'ai.tool.respond_approval': (payload, { senderId }) =>
    application.get('AiService').respondToolApproval(payload, senderWebContents(senderId)),

  // ── Agent creation + session warm-connection lifecycle. ──
  'ai.local_agents.select_session_model': ({ sessionId, modelId }) =>
    application.get('AgentSessionRuntimeService').selectLocalSessionModel(sessionId, modelId),
  'ai.local_agents.set_config_option': ({ sessionId, configId, value }) =>
    application.get('AgentSessionRuntimeService').setLocalConfigOption(sessionId, configId, value),
  'ai.local_agents.set_thought_level': ({ sessionId, configId, value, modelId }) =>
    application.get('AgentSessionRuntimeService').setLocalThoughtLevel(sessionId, configId, value, modelId),
  'ai.local_agents.session_info': async ({ sessionId }) =>
    application.get('AgentSessionRuntimeService').getLocalSessionView(sessionId),
  'ai.local_agents.set_session_interactive': async ({ sessionId, active, prewarmOnly }, { senderId }) => {
    if (senderId)
      await application
        .get('AgentSessionRuntimeService')
        .setLocalSessionInteractive(senderId, sessionId, active, { prewarmOnly })
  },
  'ai.local_agents.detect': detectLocalAgents,
  'ai.local_agents.web_start': ({ agentId, runtimeId, ...config }) =>
    application.get('LocalAgentWebUiService').start(resolveLocalAgentRequest(config, agentId, runtimeId)),
  'ai.local_agents.web_stop': ({ presetId }) => application.get('LocalAgentWebUiService').stop(presetId),
  'ai.local_agents.web_open': ({ presetId }) => application.get('LocalAgentWebUiService').openUrl(presetId),
  'ai.codebuddy_web.status': () => application.get('CodeBuddyWebUiService').getStatus(),
  'ai.codebuddy_web.start': ({ agentId, runtimeId, ...config }) =>
    application.get('CodeBuddyWebUiService').start(resolveLocalAgentRequest(config, agentId, runtimeId)),
  'ai.codebuddy_web.stop': () => application.get('CodeBuddyWebUiService').stop(),
  'ai.local_agents.open_terminal': ({ agentId, runtimeId, ...config }) =>
    openLocalAgentTerminal(resolveLocalAgentRequest(config, agentId, runtimeId)),
  'ai.local_agents.check': async ({ agentId, runtimeId, ...config }) => {
    const affectedIds = resolveAffectedLocalAgentIds(agentId, runtimeId)
    for (const id of affectedIds) application.get('LocalAgentAuthService').invalidateAgentSubscriptionUsage(id)
    const resolved = resolveLocalAgentRequest(config, agentId, runtimeId)
    const result = await checkLocalAgent(resolved)
    if (!result.ok) invalidateLocalAgentCapabilities(resolved)
    for (const id of affectedIds) {
      application.get('AgentSessionRuntimeService').refreshIdleLocalSessionsForAgent(id)
    }
    return result
  },
  'ai.local_agents.models': async ({ agentId, runtimeId, ...config }) => {
    const affectedIds = resolveAffectedLocalAgentIds(agentId, runtimeId)
    for (const id of affectedIds) application.get('LocalAgentAuthService').invalidateAgentSubscriptionUsage(id)
    const resolved = resolveLocalAgentRequest(config, agentId, runtimeId)
    const catalog = await listLocalAgentModels(resolved)
    for (const id of affectedIds) {
      application.get('AgentSessionRuntimeService').refreshIdleLocalSessionsForAgent(id)
    }
    return catalog
  },
  'ai.local_agents.subscription_usage': ({ agentId, sessionId, force }) =>
    application.get('LocalAgentAuthService').readSubscriptionUsage(agentId, sessionId, { force }),
  'ai.local_agents.read_account': ({ agentId, runtimeId, ...config }) =>
    application.get('LocalAgentAuthService').readAccount(resolveLocalAgentRequest(config, agentId, runtimeId)),
  'ai.local_agents.authenticate': async (
    { requestId, agentId, runtimeId, config, methodId, secret, provider },
    { senderId }
  ) => {
    const result = await application
      .get('LocalAgentAuthService')
      .authenticate(requestId, config, methodId, { secret, provider }, senderId, agentId, runtimeId)
    invalidateLocalAgentCapabilities(resolveLocalAgentRequest(config, agentId, runtimeId))
    for (const id of resolveAffectedLocalAgentIds(agentId, runtimeId)) {
      void invalidateLocalWarmAgent(id).catch(() => {})
      application.get('AgentSessionRuntimeService').refreshIdleLocalSessionsForAgent(id)
    }
    return result
  },
  'ai.local_agents.cancel_auth': ({ requestId }, { senderId }) =>
    application.get('LocalAgentAuthService').cancel(requestId, senderId),
  'ai.local_agents.respond_auth_consent': async ({ requestId, promptId, decision }, { senderId }) =>
    application.get('LocalAgentAuthService').respondToBrowserConsent(requestId, promptId, decision, senderId),
  'ai.local_agents.logout': async ({ agentId, runtimeId, ...config }) => {
    const resolved = resolveLocalAgentRequest(config, agentId, runtimeId)
    await application.get('LocalAgentAuthService').logout(resolved, agentId, runtimeId)
    invalidateLocalAgentCapabilities(resolved)
    for (const id of resolveAffectedLocalAgentIds(agentId, runtimeId)) {
      void invalidateLocalWarmAgent(id).catch(() => {})
      application.getExisting?.('AgentSessionRuntimeService')?.refreshIdleLocalSessionsForAgent?.(id)
    }
  },
  'ai.local_agents.select_model': ({ agentId, nativeModel, ...selection }) =>
    selectLocalAgentModel(agentId, nativeModel, selection),
  'ai.local_runtimes.create': async ({ name, settings, createDefaultAgent = true }) => {
    const existing = settings.presetId ? agentProviderService.getRuntimeByPresetId(settings.presetId) : undefined
    const wasEnabled = existing?.enabled === true
    const prepared = protectLocalAgentEnvironment(settings, existing ? { runtimeId: existing.id } : undefined)
    const runtime = agentService.createLocalRuntime({ name, settings: prepared })
    const defaultAgent = createDefaultAgent
      ? await ensureDefaultAgentForLocalRuntime(runtime.id, runtime.name, runtime.enabled)
      : undefined
    const affectedIds = agentProviderService.listBoundAgentIds(runtime.id, { activeOnly: true })
    await notifyLocalRuntimeBoundAgents(affectedIds, {
      enabled: runtime.enabled,
      wasEnabled,
      presetId: runtime.presetId
    })
    return { runtime, ...(defaultAgent ? { defaultAgent } : {}) }
  },
  'ai.local_runtimes.update': async ({ runtimeId, name, settings, createDefaultAgentIfEmpty = true }) => {
    const previous = agentProviderService.getRuntime(runtimeId, { includeDeleted: true })
    let previousResolved = previous
    if (previousResolved && settings.enabled === false) {
      try {
        previousResolved = resolveLocalAgentRequest(previousResolved, undefined, runtimeId)
      } catch {
        // Fallback when provider credentials cannot be read (e.g. unit tests without safeStorage).
      }
    }
    const wasEnabled = previous?.enabled === true
    const prepared = protectLocalAgentEnvironment(settings, { runtimeId })
    const updated = agentService.updateLocalRuntime(runtimeId, { name, settings: prepared })
    if (previousResolved && !updated.runtime.enabled) {
      invalidateLocalAgentCapabilities(previousResolved)
    }
    const defaultAgent =
      createDefaultAgentIfEmpty && updated.runtime.enabled
        ? await ensureDefaultAgentForLocalRuntime(updated.runtime.id, updated.runtime.name, updated.runtime.enabled)
        : undefined
    const affectedIds = [...new Set([...updated.affectedAgentIds, ...(defaultAgent ? [defaultAgent.id] : [])])]
    await notifyLocalRuntimeBoundAgents(affectedIds, {
      enabled: updated.runtime.enabled,
      wasEnabled,
      presetId: updated.runtime.presetId
    })
    return { runtime: updated.runtime, ...(defaultAgent ? { defaultAgent } : {}) }
  },
  'ai.local_runtimes.delete': async ({ runtimeId }) => {
    const previous = agentProviderService.getRuntime(runtimeId, { includeDeleted: true })
    let previousResolved = previous
    if (previousResolved) {
      try {
        previousResolved = resolveLocalAgentRequest(previousResolved, undefined, runtimeId)
      } catch {
        // Ignore credential resolution errors during delete.
      }
    }
    const result = agentService.deleteLocalRuntime(runtimeId)
    if (result.deleted) {
      if (previousResolved) invalidateLocalAgentCapabilities(previousResolved)
      await notifyLocalRuntimeBoundAgents(result.affectedAgentIds, {
        enabled: false,
        wasEnabled: previous?.enabled === true,
        presetId: previous?.presetId
      })
    }
    return { deleted: result.deleted, softDeleted: result.softDeleted }
  },
  'ai.local_runtimes.select_model': ({ runtimeId, nativeModel, ...selection }) =>
    selectLocalRuntimeModel(runtimeId, nativeModel, selection),
  'ai.local_agents.uninstall_components': ({ presetId, expectedPath }) =>
    application.get('LocalAgentInstallService').getUninstallComponents(presetId, expectedPath),
  'ai.local_agents.uninstall': ({ presetId, expectedPath, expectedComponents }) =>
    application.get('LocalAgentInstallService').uninstall(presetId, expectedPath, expectedComponents),
  'ai.local_agents.version': ({ presetId, latest, autoUpgrade }) =>
    application.get('LocalAgentInstallService').getVersion(presetId, latest, { autoUpgrade }),
  'ai.local_agents.install': ({ presetId, targetVersion, systemOnly }) =>
    application.get('LocalAgentInstallService').install(presetId, targetVersion, systemOnly),
  'ai.agent.create': async (input) => {
    const agent = await createAgent(input)
    if (agent.type === 'local') {
      const authService = application.get('LocalAgentAuthService')
      if (agent.localRuntime?.enabled) {
        authService.onLocalAgentEnabled(agent.id)
        application.get('LocalAgentInstallService').onLocalAgentEnabled(agent.localRuntime.presetId)
      } else authService.onLocalAgentDisabled(agent.id)
    }
    return agent
  },
  'ai.agent.preview_config_change': async ({ approvalId }) => previewAgentConfigChange(approvalId),
  'ai.agent.restore': async ({ agentId }) => {
    try {
      const agent = await application.get('AgentLifecycleService').restoreAgent(agentId)
      const authService = application.get('LocalAgentAuthService')
      if (agent.type === 'local' && agent.localRuntime?.enabled) {
        authService.onLocalAgentEnabled(agentId)
        application.get('LocalAgentInstallService').onLocalAgentEnabled(agent.localRuntime.presetId)
      } else authService.invalidateAgentSubscriptionUsage(agentId)
      return agent
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        throw new IpcError(aiErrorCodes.AI_AGENT_NOT_FOUND, error.message)
      }
      if (error instanceof BuiltinAgentAlreadyActiveError) {
        throw new IpcError(aiErrorCodes.AI_AGENT_BUILTIN_ALREADY_ACTIVE, error.message)
      }
      throw error
    }
  },
  'ai.agent.delete': async ({ agentId, deleteSessions, permanent }) => {
    const result = await exposeAgentSessionArchiveError(() =>
      permanent
        ? application.get('AgentLifecycleService').purgeAgent(agentId)
        : application.get('AgentLifecycleService').archiveAgent(agentId, { archiveSessions: deleteSessions })
    )
    application.get('LocalAgentAuthService').onLocalAgentDisabled(agentId)
    return {
      deleted: result.deleted,
      ...(result.deletedSessionIds ? { deletedSessionIds: result.deletedSessionIds } : {})
    }
  },
  'ai.agent.delete_permanently': async ({ agentId, deleteSessions }) => {
    const result = await exposeAgentSessionArchiveError(() =>
      application.get('AgentLifecycleService').deleteActiveAgentPermanently(agentId, deleteSessions)
    )
    application.get('LocalAgentAuthService').onLocalAgentDisabled(agentId)
    return {
      deleted: result.deleted,
      ...(result.deletedSessionIds ? { deletedSessionIds: result.deletedSessionIds } : {})
    }
  },
  'ai.agent.attachment_selections.list': ({ sessionId }) =>
    application.get('AttachmentPresenceService').list(sessionId),
  'ai.agent.sessions.delete': ({ agentId }) =>
    exposeAgentSessionArchiveError(() => application.get('AgentLifecycleService').archiveAgentSessions(agentId)),
  'ai.agent.assistant.add_back': ({ createSession }) =>
    application.get('AgentLifecycleService').addBackAssistant({ createSession }),
  'ai.agent.feedback_session.create': async () => ({
    sessionId: exposeAssistantMissing(() => createFeedbackSession()).id
  }),
  'ai.agent.assistant_session.create': async ({ workspace }) => {
    try {
      return { sessionId: exposeAssistantMissing(() => createBuiltinAssistantSession(workspace)).id }
    } catch (error) {
      if (isDataApiResourceNotFoundError(error, 'Workspace')) {
        throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_NOT_FOUND, error.message)
      }
      throw error
    }
  },
  'ai.agent.skill_session.create': async ({ skillId }) => ({
    sessionId: exposeAssistantMissing(() => createBuiltinSkillSession(skillId)).id
  }),
  'ai.agent.session.commands': async ({ sessionId, refresh }) => {
    if (refresh) await application.get('AgentSessionRuntimeService').refreshSessionCommands(sessionId)
  },
  'ai.agent.session.delete': async ({ sessionIds, permanent }) => {
    // Project the public shape: workspace cleanup details travel with the main-process
    // result for Empty Archive, but the strict output schema publishes deletedIds only.
    const result = await exposeAgentSessionArchiveError(() =>
      permanent
        ? application.get('AgentLifecycleService').purgeSessions(sessionIds)
        : application.get('AgentLifecycleService').archiveSessions(sessionIds)
    )
    return { deletedIds: result.deletedIds }
  },
  'ai.agent.session.workspace.set': async ({ sessionId, workspace }) => {
    try {
      return await exposeAiStreamAdmission(() =>
        application.get('AgentLifecycleService').setSessionWorkspace(sessionId, workspace)
      )
    } catch (error) {
      if (isDataApiResourceNotFoundError(error, 'Workspace'))
        throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_NOT_FOUND, error.message)
      if (isDataApiResourceNotFoundError(error, 'Session'))
        throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, error.message)
      if (
        isDataApiError(error) &&
        (error.code === ErrorCode.INVALID_OPERATION || error.code === ErrorCode.RESOURCE_LOCKED)
      )
        throw new IpcError(error.code, error.message)
      throw error
    }
  },
  'ai.agent.session.restore': ({ sessionId }) => restoreAgentSession(sessionId),
  'ai.agent.session.reassign': ({ sessionId, agentId }) => reassignAgentSession(sessionId, agentId),
  'ai.agent.session.delete_permanently': async ({ sessionIds }) => {
    const result = await exposeAgentSessionArchiveError(() =>
      application.get('AgentLifecycleService').deleteActiveSessionsPermanently(sessionIds)
    )
    return { deletedIds: result.deletedIds }
  },
  'ai.agent.session.reuse_or_create': (input) => application.get('AgentLifecycleService').reuseOrCreateSession(input),
  'ai.agent.session.fork.cancel': async ({ operationId }) =>
    application.get('AgentSessionRuntimeService').cancelSessionFork(operationId),
  'ai.agent.session.fork': async ({ sourceSessionId, messageId, targetEnvironment, operationId }) => {
    try {
      return {
        sessionId: await application
          .get('AgentSessionRuntimeService')
          .forkSession(sourceSessionId, messageId, targetEnvironment, operationId)
      }
    } catch (error) {
      logger.warn('Agent session fork failed', { sourceSessionId, messageId, error })
      const failure =
        error instanceof AgentSessionForkError || error instanceof AgentSessionForkSourceError
          ? error.reason
          : undefined
      const reason = isAgentSessionForkFailureReason(failure) ? failure : 'operation_failed'
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED, reason, { reason })
    }
  },
  'ai.agent.workspace.register': async ({ path, name, icon }) =>
    exposeWorkspaceInstallDirectoryError(() =>
      application.get('AgentWorkspaceStorageService').registerWorkspace(path, { name, icon })
    ),
  'ai.agent.workspace.get_create_defaults': () =>
    application.get('AgentWorkspaceStorageService').getWorkspaceCreateDefaults(),
  'ai.agent.workspace.create_empty': (input) =>
    exposeWorkspaceInstallDirectoryError(() =>
      application.get('AgentWorkspaceStorageService').createEmptyWorkspace(input)
    ),
  'ai.agent.workspace.delete': ({ workspaceId }) =>
    application.get('AgentLifecycleService').deleteWorkspace(workspaceId),

  'ai.agent.session.edit_target': ({ sessionId, messageId }) =>
    exposeAiStreamAdmission(() => application.get('AgentSessionRuntimeService').getEditTarget(sessionId, messageId)),
  'ai.agent.session.change_followups': async ({ topicId, change }, { senderId }) => {
    const sender = senderWebContents(senderId)
    if (!sender || sender.isDestroyed()) return false
    const editor = 'token' in change ? followupEditOwner(sender) : undefined
    return exposeAiStreamAdmission(() =>
      application.get('AgentSessionRuntimeService').changeFollowups(topicId, change, editor)
    )
  },
  'ai.agent.session.edit_resend': ({ sessionId, target, ...input }, { senderId }) =>
    exposeAiStreamAdmission(async () => {
      const wc = senderWebContents(senderId)
      if (!senderId || !wc) throw new Error('Edit and resend requires a managed window')
      try {
        return await application.get('AiStreamManager').dispatchCommand({
          ...input,
          trigger: 'edit-agent-message',
          topicId: buildAgentSessionTopicId(sessionId),
          editTarget: target,
          interactionWindowId: senderId
        })
      } catch (error) {
        if (error instanceof AgentSessionForkError) {
          if (error.reason === 'unsupported_checkpoint') {
            throw new AgentSessionEditError('checkpoint_unsupported')
          }
          const reason = isAgentSessionForkFailureReason(error.reason) ? error.reason : 'operation_failed'
          throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED, reason, { reason })
        }
        throw error
      }
    }),

  // ── Agent session runtime queries & commands. ──
  'ai.agent.session.compact': ({ sessionId, generation, instructions }) =>
    application.get('AgentSessionRuntimeService').compactSession(sessionId, generation, instructions),
  'ai.agent.session.refresh_goal': ({ sessionId }) =>
    application.get('AgentSessionRuntimeService').refreshSessionGoal(sessionId),
  'ai.agent.session.run_slash_command': ({ sessionId, text, generation, commandName, contextId }, { senderId }) =>
    application
      .get('AgentSessionRuntimeService')
      .runSlashCommand(sessionId, text, generation, senderId ?? undefined, commandName, contextId),
  'ai.agent.session.refresh_context_usage': async ({ sessionId }) => {
    application.get('AgentSessionRuntimeService').refreshContextUsageOnDemand(sessionId)
  },
  'ai.agent.session.stop_background_task': ({ sessionId, taskId }) =>
    application.get('AgentSessionRuntimeService').stopBackgroundTask(sessionId, taskId),
  'ai.agent.session.open_path': async ({ sessionId, path }) => {
    const workspacePath = getSessionWorkingDirectory(agentSessionService.getById(sessionId))
    await openRequestPath(path, AbsoluteFilePathSchema.safeParse(workspacePath).data, {
      channel: 'ai.agent.session.open_path'
    })
  },
  'ai.agent.session.get_transition_preview': async ({ sessionId, branchHeadId }) =>
    application.get('AgentSessionRuntimeService').getTransitionPreview(sessionId, branchHeadId),

  // ── Agent scheduled-task commands — thin delegation to the owning AgentJobsService. ──
  'ai.agent.task.create': ({ agentId, ...form }) =>
    exposeAgentTaskError(() => application.get('AgentJobsService').createTask(agentId, form)),
  'ai.agent.task.update': ({ agentId, taskId, patch }) =>
    exposeAgentTaskError(async () => {
      const updated = application.get('AgentJobsService').updateTask(agentId, taskId, patch)
      if (!updated) throw agentTaskNotFound(taskId)
      return updated
    }),
  'ai.agent.task.pause': async ({ agentId, taskId }) => {
    const paused = await application.get('AgentJobsService').pauseTask(agentId, taskId)
    if (!paused) throw agentTaskNotFound(taskId)
    return paused
  },
  'ai.agent.task.resume': async ({ agentId, taskId }) => {
    const resumed = application.get('AgentJobsService').resumeTask(agentId, taskId)
    if (!resumed) throw agentTaskNotFound(taskId)
    return resumed
  },
  'ai.agent.task.delete': async ({ agentId, taskId, deleteConversations }) => {
    const deleted = await exposeAgentSessionArchiveError(() =>
      application.get('AgentJobsService').deleteTask(agentId, taskId, { deleteConversations })
    )
    if (!deleted) throw agentTaskNotFound(taskId)
  },
  'ai.agent.task.run': async ({ agentId, taskId }) => {
    const fired = await application.get('AgentJobsService').runTask(agentId, taskId)
    if (!fired) throw agentTaskNotFound(taskId)
  },
  'ai.temporary_topic.create': async (dto) => temporaryChatService.createTopic(dto),
  'ai.temporary_topic.delete': async ({ id }) => {
    temporaryChatService.deleteTopic(id)
  },
  'ai.temporary_topic.persist': async ({ id }) => {
    temporaryChatService.persist(id)
  }
}
