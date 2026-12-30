import { randomUUID } from 'node:crypto'

import { dialog } from 'electron'

import { application } from '@application'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { AgentSessionForkSourceError } from '@data/services/AgentSessionForkService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { recordProjectRuleProposal } from '@data/services/assistantPlaybookProposals'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { deletePaEventSubscriptionState } from '@data/services/paQuietHours'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { loggerService } from '@logger'
import { previewAgentConfigChange } from '@main/ai/agents/agentConfigTool'
import { AgentSessionArchiveBusyError } from '@main/ai/agents/AgentLifecycleService'
import { createAgent } from '@main/ai/agents/createAgent'
import { createBuiltinAssistantSession } from '@main/ai/agents/createBuiltinAssistantSession'
import { createBuiltinSkillSession } from '@main/ai/agents/createBuiltinSkillSession'
import { createBuiltinSupportSession } from '@main/ai/agents/createBuiltinSupportSession'
import { applyPaPlanChange } from '@main/ai/agents/paScheduleManagement'
import { childTimelines } from '@main/ai/agentSession/childTimelines'
import { createManagedProject } from '@main/ai/agentSession/coordinatorProjects'
import { coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { assertOrdinarySessionTopic, assertSessionAccess, ordinarySessionAccess } from '@main/ai/agentSession/paAccess'
import {
  createPaWorktreePr,
  inspectPaWorktreeRelease,
  mergePaWorktree,
  releasePaWorktree,
  summarizePaWorktree
} from '@main/ai/agentSession/paWorktreeLifecycle'
import { readToolResult } from '@main/ai/messages/toolResultRead'
import { generateProfileStarters } from '@main/ai/profileStarters'
import { extractAgentMessageText } from '@main/ai/runtime/agentUserContent'
import { AgentSessionForkError } from '@main/ai/runtime/fork'
import { checkLocalAgent, listLocalAgentModels } from '@main/ai/runtime/LocalRuntimeDriver'
import { AiStreamAdmissionError, type MainDispatchRequest, type StreamListener } from '@main/ai/streamManager'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { t } from '@main/i18n'
import {
  assertPersonalAssistantUploadTx,
  openRequestPath,
  requirePersonalAssistantSender,
  claimPersonalAssistantWorkspaceFiles,
  selectPersonalAssistantWorkspaceFile
} from '@main/services/file'
import { protectLocalAgentEnvironment, resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import { detectLocalAgents, openLocalAgentTerminal, selectLocalAgentModel } from '@main/services/localRuntime'
import { isAgentSessionForkFailureReason } from '@shared/ai/agentSessionFork'
import { isCoordinatorCommandAllowed, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { LocalAgentAccount, LocalAgentConfiguration } from '@shared/ai/localAgent'
import type { ProjectionNotification } from '@shared/ai/messageProjection'
import { ErrorCode, isDataApiError, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import type { CoordinatorQuery } from '@shared/data/api/schemas/personalAssistant'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryMeta } from '@shared/data/types/uiParts'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { aiRequestSchemas } from '@shared/ipc/schemas/ai'
import type { IpcHandlersFor, WindowId } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { exposeAiError } from './exposeAiError'

const logger = loggerService.withContext('ipc/ai')

function resolveLocalAgentRequest<T extends LocalAgentConfiguration>(
  draft: T,
  agentId?: string
): T & { account?: LocalAgentAccount } {
  if (!agentId) return draft
  const saved = agentProviderService.getBinding(agentId)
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

function assertOrdinarySession(sessionId: string): void {
  assertSessionAccess(sessionId, ordinarySessionAccess)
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

const personalAssistantSubscriber: StreamListener = {
  id: 'personal-assistant',
  onChunk() {},
  onDone() {},
  onPaused() {},
  onError() {},
  isAlive: () => false
}

function activeCoordinatorSession(coordinatorWorkspaceId?: string) {
  const tx = application.get('DbService').getDb()
  const binding = personalAssistantService.getScopeBindingTx(tx, coordinatorWorkspaceId)
  if (
    coordinatorWorkspaceId !== undefined &&
    binding &&
    personalAssistantService.resolveProject(coordinatorWorkspaceId).state !== 'active'
  )
    return
  return binding?.mainSessionId
}

function assertRuntimeQueryAccess(
  sessionId: string,
  coordinator: CoordinatorQuery | undefined,
  senderId: WindowId | null
) {
  if (!coordinator) return assertOrdinarySession(sessionId)
  requirePersonalAssistantSender(senderId)
  if (activeCoordinatorSession(coordinator.coordinatorWorkspaceId) !== sessionId)
    throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND)
}

function unavailableCoordinatorCommand() {
  return {
    mode: 'command',
    accepted: false,
    notice: { severity: 'warning', title: t('common.agent_command_unavailable') }
  } as const
}

function currentPersonalAssistantApproval(approvalId: string, sessionId: string) {
  const pending = toolApprovalRegistry.peekCoordinatorApproval(approvalId)
  if (!pending || sessionId !== pending.ownerSessionId) return
  if (pending.worker) {
    if (pending.worker.isCurrent()) return pending
    toolApprovalRegistry.withdraw(approvalId, 'The original work is no longer active')
    return
  }
  const runtime = application.get('AgentSessionRuntimeService')
  const interaction = runtime.getInteractionState(pending.sessionId, pending.contextId)
  if (
    interaction.currentTurn !== 'interactive' ||
    interaction.userResponse !== 'stream' ||
    runtime.getLiveAssistantMessageId(pending.sessionId) !== pending.turnRef
  )
    return
  return pending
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
    if (e instanceof Error && (e as { code?: string }).code === JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID) {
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
  'ai.agent.delegation.read': async ({ originSessionId, requestId }) => {
    assertOrdinarySession(originSessionId)
    return application.get('AgentDelegationService').read(originSessionId, requestId)
  },
  'ai.agent.delegation.cancel': ({ originSessionId, requestId }) => {
    assertOrdinarySession(originSessionId)
    return application.get('AgentDelegationService').cancel(originSessionId, requestId)
  },
  'ai.agent.delegation.respond': async ({ originSessionId, requestId, approvalId, ...decision }, { senderId }) => {
    if (!senderId) return false
    assertOrdinarySession(originSessionId)
    return application.get('AgentDelegationService').respond(originSessionId, requestId, approvalId, decision)
  },
  'ai.agent.session.predict_prompt': (input) => {
    assertOrdinarySession(input.sessionId)
    return application.get('AgentSessionRuntimeService').predictPrompt(input)
  },
  'ai.agent.session.abort_prediction': async ({ sessionId, requestId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').abortPromptPrediction(sessionId, requestId)
  },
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
    if (target.kind === 'topic') assertOrdinarySessionTopic(target.topicId)
    else assertOrdinarySession(target.sessionId)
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
  'ai.agent.child.message': ({ sessionId, contextId, text }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').messageChild(sessionId, contextId, text)
  },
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
  'ai.personal_assistant.restore_session': async ({ workspaceId }, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return application.get('AgentLifecycleService').restoreCoordinatorSession(workspaceId)
  },
  'ai.personal_assistant.projects.create': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return createManagedProject(input)
  },
  'ai.pa.schedule.change': async (input, { senderId }) => {
    const { sender } = requirePersonalAssistantSender(senderId)
    try {
      return applyPaPlanChange(
        input,
        (tx, plan) =>
          !sender.isDestroyed() &&
          personalAssistantService.getGlobalBindingTx(tx)?.mainSessionId === plan.originSessionId
      )
    } catch (error) {
      if (isDataApiError(error)) {
        throw new IpcError(error.code === ErrorCode.VALIDATION_ERROR ? IpcErrorCode.VALIDATION_FAILED : error.code)
      }
      if (error instanceof Error && 'code' in error && error.code === JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID)
        throw new IpcError(IpcErrorCode.VALIDATION_FAILED)
      throw error
    }
  },
  'ai.personal_assistant.workspace_file.select': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return selectPersonalAssistantWorkspaceFile(input, senderId).catch(() => {
      throw new IpcError(IpcErrorCode.INTERNAL)
    })
  },
  'ai.personal_assistant.submit': async ({ userMessageParts, commandName, ...selection }, { senderId }) => {
    const { windowId } = requirePersonalAssistantSender(senderId)
    const files = application.get('FileManager')
    const parts: CherryMessagePart[] = []
    const retention: ReturnType<typeof files.retainTemporaryEntry>[] = []
    let workspaceFiles: ReturnType<typeof claimPersonalAssistantWorkspaceFiles> | undefined
    let accepted = false
    try {
      const textParts = userMessageParts.filter((part) => part.type === 'text')
      const text = extractAgentMessageText(textParts)
      const command = parseAgentSlashCommand(text)
      if (command && !isCoordinatorCommandAllowed(command.name)) return unavailableCoordinatorCommand()
      // Generated reply buttons share this route. Only a matching composer intent can run a command.
      if (commandName || command?.name === 'compact') {
        if (!commandName || commandName !== command?.name || textParts.length !== userMessageParts.length)
          return unavailableCoordinatorCommand()
        const { coordinatorWorkspaceId, workspaceId } = selection
        const sessionId = activeCoordinatorSession(coordinatorWorkspaceId)
        if (!sessionId || (coordinatorWorkspaceId && workspaceId && coordinatorWorkspaceId !== workspaceId))
          return { mode: 'blocked', reason: 'binding-unavailable' }
        const result = await exposeAiStreamAdmission(() =>
          application
            .get('AgentSessionRuntimeService')
            .runSlashCommand(sessionId, text, undefined, windowId, commandName)
        )
        return { mode: 'command', accepted: result.accepted, ...(result.notice && { notice: result.notice }) }
      }

      try {
        for (const part of userMessageParts) {
          if (part.type === 'text') {
            parts.push(part)
            continue
          }
          if (part.type === 'workspace-file') continue
          const id = part.fileEntryId
          const file = assertPersonalAssistantUploadTx(application.get('DbService').getDb(), windowId, id)
          retention.push(files.retainTemporaryEntry(id))
          const metadata = await files.getMetadata(id)
          if (metadata.kind !== 'file') return { mode: 'blocked', reason: 'attachment-unavailable' }
          parts.push(
            withCherryMeta(
              {
                type: 'file',
                url: files.getUrl(id),
                mediaType: metadata.mime,
                filename: file.ext ? `${file.name}.${file.ext}` : file.name
              },
              { fileEntryId: id, ...(part.composerFileKind && { composerFileKind: part.composerFileKind }) }
            )
          )
        }
        const ids = userMessageParts.flatMap((part) => (part.type === 'workspace-file' ? [part.id] : []))
        if (ids.length) {
          if (selection.workRef) return { mode: 'blocked', reason: 'attachment-unavailable' }
          workspaceFiles = claimPersonalAssistantWorkspaceFiles(
            windowId,
            selection.coordinatorWorkspaceId ?? selection.workspaceId,
            ids
          )
        }
      } catch {
        return { mode: 'blocked', reason: 'attachment-unavailable' }
      }
      requirePersonalAssistantSender(windowId)
      const result = await exposeAiStreamAdmission(() =>
        coordinatorService.submit(
          { userMessageParts: parts, ...selection, ...(workspaceFiles && { workspaceFiles: workspaceFiles.files }) },
          personalAssistantSubscriber,
          windowId
        )
      )
      accepted = result.mode !== 'blocked'
      return result.mode === 'blocked' ? { mode: result.mode, reason: result.reason } : { mode: 'accepted' }
    } catch (error) {
      if (
        isDataApiResourceNotFoundError(error, 'Personal Assistant upload') ||
        isDataApiResourceNotFoundError(error, 'Personal Assistant workspace file')
      )
        return { mode: 'blocked', reason: 'attachment-unavailable' }
      if (
        selection.workRef &&
        ['Assistant request', 'Work', 'Work revision', 'Work selection'].some((resource) =>
          isDataApiResourceNotFoundError(error, resource)
        )
      ) {
        return { mode: 'blocked', reason: 'work-unavailable' }
      }
      if (isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED)
        return { mode: 'blocked', reason: 'paused' }
      if (isDataApiError(error) && (error.code === ErrorCode.NOT_FOUND || error.code === ErrorCode.CONFLICT))
        return { mode: 'blocked', reason: 'binding-unavailable' }
      if (error instanceof IpcError) throw error
      logger.warn('Personal Assistant submission failed', { error })
      throw new IpcError(IpcErrorCode.INTERNAL)
    } finally {
      workspaceFiles?.finish(accepted)
      for (const hold of retention) hold.dispose()
    }
  },
  'ai.personal_assistant.approvals.list': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    const sessionId = activeCoordinatorSession(input?.coordinatorWorkspaceId)
    if (!sessionId) return []
    return toolApprovalRegistry.listCoordinatorApprovalIds(sessionId).flatMap((approvalId) => {
      const pending = currentPersonalAssistantApproval(approvalId, sessionId)
      return pending
        ? [
            {
              approvalId,
              createdAt: pending.createdAt,
              preview: pending.preview,
              ...(pending.worker && { source: pending.worker.source })
            }
          ]
        : []
    })
  },
  'ai.personal_assistant.approvals.respond': async (
    { approvalId, approved, reason, updatedInput, coordinatorWorkspaceId },
    { senderId }
  ) => {
    requirePersonalAssistantSender(senderId)
    const sessionId = activeCoordinatorSession(coordinatorWorkspaceId)
    const pending = sessionId && currentPersonalAssistantApproval(approvalId, sessionId)
    if (!pending) return { ok: false, reason: 'rejected' }
    if (pending.preview.kind === 'question') {
      if (approved !== !!updatedInput) return { ok: false, reason: 'rejected' }
      if (updatedInput) {
        const { answers, annotations } = updatedInput
        const questions = new Set(pending.preview.questions.map((item) => item.question))
        if (
          !Object.values(answers).some((answer) => answer.trim()) ||
          Object.keys(answers).some((key) => !questions.has(key)) ||
          Object.keys(annotations ?? {}).some((key) => !Object.hasOwn(answers, key))
        )
          return { ok: false, reason: 'rejected' }
      }
      const answered = toolApprovalRegistry.dispatchWorkerQuestion(
        approvalId,
        updatedInput ? { approved: true, updatedInput } : { approved: false, reason, reasonSource: 'user' }
      )
      return answered ? { ok: true } : { ok: false, reason: 'rejected' }
    }
    if (updatedInput || (approved && !pending.canApprove())) return { ok: false, reason: 'rejected' }
    const result = application.get('AgentSessionRuntimeService').respondToolApproval(approvalId, { approved, reason })
    if (result.ok !== false && !approved && reason?.trim() && pending.worker) {
      try {
        const work = assistantWorkService.byDeliveryTx(application.get('DbService').getDb(), pending.worker.deliveryId)
        if (work?.workspaceId) {
          recordProjectRuleProposal({
            workspaceId: work.workspaceId,
            source: 'approval_denied',
            proposedRule: reason.trim(),
            workRef: pending.worker.source.workRef
          })
        }
      } catch {
        // Proposal capture is best-effort and must not disrupt approval handling.
      }
    }
    return result
  },
  'ai.personal_assistant.worktree.summary': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return summarizePaWorktree(input)
  },
  'ai.personal_assistant.worktree.merge': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return mergePaWorktree(input)
  },
  'ai.personal_assistant.worktree.create_pr': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return createPaWorktreePr(input)
  },
  'ai.personal_assistant.worktree.inspect_release': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return inspectPaWorktreeRelease(input)
  },
  'ai.personal_assistant.worktree.release': async (input, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    return releasePaWorktree(input)
  },
  'ai.personal_assistant.event_subscriptions.unsubscribe': async ({ subscriptionId }, { senderId }) => {
    requirePersonalAssistantSender(senderId)
    const dbService = application.get('DbService')
    const binding = personalAssistantService.getGlobalBindingTx(dbService.getDb(), 'empty')
    if (!binding) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Event subscription "${subscriptionId}" was not found`)
    }
    const removed = application
      .get('McpEventSubscriptionService')
      .deleteSubscription(subscriptionId, { agentId: binding.agentId })
    if (!removed) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Event subscription "${subscriptionId}" was not found`)
    }
    deletePaEventSubscriptionState(dbService, subscriptionId)
  },
  'ai.stream.open': async (request, { senderId }) => {
    if (!senderId) throw new Error('ai.stream.open requires a managed window')
    const wc = senderWebContents(senderId)
    if (!wc) throw new Error('ai.stream.open requires a managed window')
    assertOrdinarySessionTopic(request.topicId)
    const dispatchRequest: MainDispatchRequest = { ...request, interactionWindowId: senderId }
    return exposeAiStreamAdmission(() => application.get('AiStreamManager').dispatchCommand(dispatchRequest))
  },
  'ai.stream.attach': async (request, { senderId }) => {
    const wc = senderWebContents(senderId)
    if (!wc) throw new Error('ai.stream.attach requires a managed window')
    assertOrdinarySessionTopic(request.topicId)
    return application.get('AiStreamManager').attach(wc, request)
  },
  'ai.stream.detach': async (request, { senderId }) => {
    // Best-effort: a gone window has no listener to remove, so a missing WebContents is a no-op.
    const wc = senderWebContents(senderId)
    if (wc) application.get('AiStreamManager').detach(wc, request)
  },
  'ai.stream.abort': async ({ topicId }) => {
    assertOrdinarySessionTopic(topicId)
    await application.get('AiStreamManager').abortAndDrain(topicId, 'user-requested')
  },

  // ── Composer follow-up queue — main memory is the authority; windows are editors/viewers. ──
  'ai.followups.enqueue': async (input, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.enqueue requires a managed window')
    assertOrdinarySessionTopic(input.topicId)
    return application.get('ComposerFollowupQueueService').enqueue(input, senderId)
  },
  'ai.followups.remove': async ({ topicId, id }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.remove requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').remove(topicId, id)
  },
  'ai.followups.reorder': async ({ topicId, before, after }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.reorder requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').reorder(topicId, before, after)
  },
  'ai.followups.set_paused': async ({ topicId, paused }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.set_paused requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').setPaused(topicId, paused)
  },
  'ai.followups.send': ({ topicId, id }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.send requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').send(topicId, id)
  },
  'ai.followups.begin_edit': async ({ topicId, id, outgoing }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.begin_edit requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').beginEdit(topicId, id, senderId, outgoing)
  },
  'ai.followups.release_edit': async ({ topicId, id, consume }, { senderId }) => {
    if (!senderId) throw new Error('ai.followups.release_edit requires a managed window')
    assertOrdinarySessionTopic(topicId)
    return application.get('ComposerFollowupQueueService').releaseEdit(topicId, id, senderId, { consume })
  },

  // ── Tool calls — deferred output lookup + approval decisions. ──
  'ai.tool.get_result': (request) => {
    assertOrdinarySessionTopic(request.topicId)
    return readToolResult(request)
  },
  // The continuation dispatch streams to the caller window, so it needs that window's WebContents.
  'ai.tool.respond_approval': async (payload, { senderId }) => {
    // A linked ordinary session may be executing PA work. Only the originating PA entry can answer it.
    if (toolApprovalRegistry.peekCoordinatorApproval(payload.approvalId)?.worker)
      return { ok: false, reason: 'rejected' }
    const pending = toolApprovalRegistry.peek(payload.approvalId)
    if (pending) assertOrdinarySession(pending.sessionId)
    if (payload.topicId) assertOrdinarySessionTopic(payload.topicId)
    return application.get('AiService').respondToolApproval(payload, senderWebContents(senderId))
  },

  // ── Agent creation + session warm-connection lifecycle. ──
  'ai.local_agents.select_session_model': ({ sessionId, modelId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').selectLocalSessionModel(sessionId, modelId)
  },
  'ai.local_agents.set_config_option': ({ sessionId, configId, value }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').setLocalConfigOption(sessionId, configId, value)
  },
  'ai.local_agents.set_thought_level': ({ sessionId, configId, value, modelId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').setLocalThoughtLevel(sessionId, configId, value, modelId)
  },
  'ai.local_agents.session_info': async ({ sessionId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').getLocalSessionView(sessionId)
  },
  'ai.local_agents.set_session_interactive': async ({ sessionId, active }, { senderId }) => {
    assertOrdinarySession(sessionId)
    if (senderId)
      await application.get('AgentSessionRuntimeService').setLocalSessionInteractive(senderId, sessionId, active)
  },
  'ai.local_agents.detect': detectLocalAgents,
  'ai.local_agents.web_start': ({ agentId, ...config }) =>
    application.get('LocalAgentWebUiService').start(resolveLocalAgentRequest(config, agentId)),
  'ai.local_agents.web_stop': ({ presetId }) => application.get('LocalAgentWebUiService').stop(presetId),
  'ai.local_agents.web_open': ({ presetId }) => application.get('LocalAgentWebUiService').openUrl(presetId),
  'ai.codebuddy_web.status': () => application.get('CodeBuddyWebUiService').getStatus(),
  'ai.codebuddy_web.start': ({ agentId, ...config }) =>
    application.get('CodeBuddyWebUiService').start(resolveLocalAgentRequest(config, agentId)),
  'ai.codebuddy_web.stop': () => application.get('CodeBuddyWebUiService').stop(),
  'ai.local_agents.open_terminal': ({ agentId, ...config }) =>
    openLocalAgentTerminal(resolveLocalAgentRequest(config, agentId)),
  'ai.local_agents.check': async ({ agentId, ...config }) => {
    if (agentId) application.get('LocalAgentAuthService').invalidateAgentSubscriptionUsage(agentId)
    return checkLocalAgent(resolveLocalAgentRequest(config, agentId))
  },
  'ai.local_agents.models': async ({ agentId, ...config }) => {
    if (agentId) application.get('LocalAgentAuthService').invalidateAgentSubscriptionUsage(agentId)
    return listLocalAgentModels(resolveLocalAgentRequest(config, agentId))
  },
  'ai.local_agents.subscription_usage': ({ agentId, sessionId, force }) =>
    application.get('LocalAgentAuthService').readSubscriptionUsage(agentId, sessionId, { force }),
  'ai.local_agents.read_account': ({ agentId, ...config }) =>
    application.get('LocalAgentAuthService').readAccount(resolveLocalAgentRequest(config, agentId)),
  'ai.local_agents.authenticate': ({ requestId, agentId, config, methodId, secret, provider }, { senderId }) =>
    application
      .get('LocalAgentAuthService')
      .authenticate(requestId, config, methodId, { secret, provider }, senderId, agentId),
  'ai.local_agents.cancel_auth': ({ requestId }, { senderId }) =>
    application.get('LocalAgentAuthService').cancel(requestId, senderId),
  'ai.local_agents.respond_auth_consent': async ({ requestId, promptId, decision }, { senderId }) =>
    application.get('LocalAgentAuthService').respondToBrowserConsent(requestId, promptId, decision, senderId),
  'ai.local_agents.logout': ({ agentId, ...config }) =>
    application.get('LocalAgentAuthService').logout(resolveLocalAgentRequest(config, agentId), agentId),
  'ai.local_agents.select_model': ({ agentId, nativeModel, ...selection }) =>
    selectLocalAgentModel(agentId, nativeModel, selection),
  'ai.local_agents.update_settings': async ({ agentId, name, settings }) => {
    const wasEnabled = agentService.getAgent(agentId)?.localRuntime?.enabled === true
    const { encryptedEnv, ...localRuntime } = protectLocalAgentEnvironment(settings, agentId)
    const agent = agentService.updateAgent(agentId, { name, localRuntime }, { encryptedLocalEnv: encryptedEnv })
    if (!agent) throw new IpcError(aiErrorCodes.AI_AGENT_NOT_FOUND, 'Local Agent not found')
    const authService = application.get('LocalAgentAuthService')
    if (agent.localRuntime?.enabled === false) {
      authService.onLocalAgentDisabled(agentId)
    } else if (!wasEnabled && agent.localRuntime?.enabled === true) {
      authService.onLocalAgentEnabled(agentId)
    } else {
      authService.invalidateAgentSubscriptionUsage(agentId)
    }
    return agent
  },
  'ai.local_agents.uninstall_components': ({ presetId, expectedPath }) =>
    application.get('LocalAgentInstallService').getUninstallComponents(presetId, expectedPath),
  'ai.local_agents.uninstall': ({ presetId, expectedPath, expectedComponents }) =>
    application.get('LocalAgentInstallService').uninstall(presetId, expectedPath, expectedComponents),
  'ai.local_agents.version': ({ presetId, latest }) =>
    application.get('LocalAgentInstallService').getVersion(presetId, latest),
  'ai.local_agents.install': ({ presetId, targetVersion, systemOnly }) =>
    application.get('LocalAgentInstallService').install(presetId, targetVersion, systemOnly),
  'ai.agent.create': async (input) => {
    const agent = await createAgent(input)
    if (agent.type === 'local') {
      const authService = application.get('LocalAgentAuthService')
      if (agent.localRuntime?.enabled) authService.onLocalAgentEnabled(agent.id)
      else authService.onLocalAgentDisabled(agent.id)
    }
    return agent
  },
  'ai.agent.preview_config_change': async ({ approvalId }) => previewAgentConfigChange(approvalId),
  'ai.agent.restore': async ({ agentId, launchSettings }) => {
    try {
      const agent = await application.get('AgentLifecycleService').restoreAgent(agentId, launchSettings)
      const authService = application.get('LocalAgentAuthService')
      if (agent.type === 'local' && agent.localRuntime?.enabled) authService.onLocalAgentEnabled(agentId)
      else authService.invalidateAgentSubscriptionUsage(agentId)
      return agent
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        throw new IpcError(aiErrorCodes.AI_AGENT_NOT_FOUND, error.message)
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
  'ai.agent.attachment_selections.list': ({ sessionId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AttachmentPresenceService').list(sessionId)
  },
  'ai.agent.sessions.delete': ({ agentId }) =>
    exposeAgentSessionArchiveError(() => application.get('AgentLifecycleService').archiveAgentSessions(agentId)),
  'ai.agent.support_session.create': async () => ({ sessionId: createBuiltinSupportSession().id }),
  'ai.agent.assistant_session.create': async ({ workspace }) => {
    try {
      return { sessionId: createBuiltinAssistantSession(workspace).id }
    } catch (error) {
      if (isDataApiResourceNotFoundError(error, 'Workspace')) {
        throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_NOT_FOUND, error.message)
      }
      throw error
    }
  },
  'ai.agent.skill_session.create': async ({ skillId }) => ({ sessionId: createBuiltinSkillSession(skillId).id }),
  'ai.agent.session.commands': async ({ sessionId, refresh, coordinator }, { senderId }) => {
    assertRuntimeQueryAccess(sessionId, coordinator, senderId)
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
      assertOrdinarySession(sourceSessionId)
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
          : isDataApiResourceNotFoundError(error, 'Session')
            ? 'source_missing'
            : undefined
      const reason = isAgentSessionForkFailureReason(failure) ? failure : 'operation_failed'
      throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED, reason, { reason })
    }
  },
  'ai.agent.workspace.register': async ({ path, name, icon }) =>
    application.get('AgentWorkspaceStorageService').registerWorkspace(path, { name, icon }),
  'ai.agent.workspace.get_create_defaults': () =>
    application.get('AgentWorkspaceStorageService').getWorkspaceCreateDefaults(),
  'ai.agent.workspace.create_empty': (input) =>
    application.get('AgentWorkspaceStorageService').createEmptyWorkspace(input),
  'ai.agent.workspace.delete': ({ workspaceId }) =>
    application.get('AgentLifecycleService').deleteWorkspace(workspaceId),

  'ai.agent.session.edit_target': ({ sessionId, messageId }) => {
    assertOrdinarySession(sessionId)
    return exposeAiStreamAdmission(() =>
      application.get('AgentSessionRuntimeService').getEditTarget(sessionId, messageId)
    )
  },
  'ai.agent.session.change_followups': async ({ topicId, change }, { senderId }) => {
    const sender = senderWebContents(senderId)
    if (!sender || sender.isDestroyed()) return false
    assertOrdinarySessionTopic(topicId)
    const editor = 'token' in change ? followupEditOwner(sender) : undefined
    return exposeAiStreamAdmission(() =>
      application.get('AgentSessionRuntimeService').changeFollowups(topicId, change, editor)
    )
  },
  'ai.agent.session.edit_resend': ({ sessionId, target, ...input }, { senderId }) =>
    exposeAiStreamAdmission(async () => {
      const wc = senderWebContents(senderId)
      if (!senderId || !wc) throw new Error('Edit and resend requires a managed window')
      assertOrdinarySession(sessionId)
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
  'ai.agent.session.compact': ({ sessionId, generation, instructions }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').compactSession(sessionId, generation, instructions)
  },
  'ai.agent.session.refresh_goal': ({ sessionId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').refreshSessionGoal(sessionId)
  },
  'ai.agent.session.run_slash_command': ({ sessionId, text, generation, commandName, contextId }, { senderId }) => {
    assertOrdinarySession(sessionId)
    return application
      .get('AgentSessionRuntimeService')
      .runSlashCommand(sessionId, text, generation, senderId ?? undefined, commandName, contextId)
  },
  'ai.agent.session.refresh_context_usage': async ({ sessionId, coordinator }, { senderId }) => {
    assertRuntimeQueryAccess(sessionId, coordinator, senderId)
    application.get('AgentSessionRuntimeService').refreshContextUsageOnDemand(sessionId)
  },
  'ai.agent.session.stop_background_task': ({ sessionId, taskId }) => {
    assertOrdinarySession(sessionId)
    return application.get('AgentSessionRuntimeService').stopBackgroundTask(sessionId, taskId)
  },
  'ai.agent.session.open_path': async ({ sessionId, path }) => {
    assertOrdinarySession(sessionId)
    const workspacePath = getSessionWorkingDirectory(agentSessionService.getById(sessionId))
    await openRequestPath(path, AbsoluteFilePathSchema.safeParse(workspacePath).data, {
      channel: 'ai.agent.session.open_path'
    })
  },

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
