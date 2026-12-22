import { randomUUID } from 'node:crypto'

import { application } from '@application'
import type { RemoteFailure } from '@cherrystudio/remote-protocol'
import {
  type AgentInteraction,
  type AgentMethod,
  agentMethods,
  type AgentMutation,
  type AgentParams,
  type AgentResult,
  type CommandReceipt,
  type TaskMethod,
  interactionFormSchema,
  encodeAgentCommand
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError, type RemoteRpcServer } from '@cherrystudio/remote-transport'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { remoteCommandService, type RemoteCommandOutcome } from '@data/services/RemoteCommandService'
import { loggerService } from '@logger'
import { serializeError } from '@main/ai/utils/serializeError'
import { AgentImageLimitError } from '@shared/ai/agentImageLimits'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'

import type { RemoteAgentHub } from './agentJournal'
import { pageOf, queryPage } from './agentPagination'
import {
  createSessionTx,
  getSession,
  listAgents,
  listMessages,
  listModels,
  listParts,
  listPersistedInteractions,
  listSessions,
  listWorkspaces,
  readManagedFileContent,
  readPersistedContent,
  readPersistedFileContent,
  sha256,
  sliceContent,
  toSessionSummary
} from './agentQueries'
import type { AgentSubscriptions } from './agentSubscriptions'
import { getTask, getTaskRun, listTasks, listTaskRuns, readTaskContent } from './agentTaskQueries'
import {
  computeInteractionDigest,
  resolveInteractionSubmission,
  resolveLegacyInteractionResponse
} from './interactionProjection'
import { readRemoteAgentAvatar } from './localAgentAvatars'
import { isLocalNativeProviderId, verifyLocalNativeModel, type VerifiedLocalNativeModel } from './localAgentModels'
import type { UploadOwner } from './RemoteUploads'

const logger = loggerService.withContext('RemoteAgentHandlers')

export interface AgentAccess {
  requireAgent(): UploadOwner
  /** Runs after the pending reply has been queued to the wire, so activation never leaks events ahead of its response. */
  afterReply(fn: () => void): void
}

type Auth = ReturnType<AgentAccess['requireAgent']>

export function registerAgentMethods(
  rpc: RemoteRpcServer<void>,
  access: AgentAccess,
  hub: RemoteAgentHub,
  subscriptions: AgentSubscriptions
): () => void {
  const on = <M extends AgentMethod>(
    name: M,
    handler: (params: AgentParams<M>, auth: Auth) => AgentResult<M> | Promise<AgentResult<M>>
  ) =>
    rpc.addMethod<AgentParams<M>, AgentResult<M>>(name, agentMethods[name] as never, (params) =>
      Promise.resolve().then(() => handler(params, access.requireAgent()))
    )

  const taskHandlers: { [M in TaskMethod]: (params: AgentParams<M>) => AgentResult<M> } = {
    'agent.tasks.list': listTasks,
    'agent.tasks.get': ({ taskId }) => ({ task: getTask(taskId) }),
    'agent.tasks.runs.list': listTaskRuns,
    'agent.tasks.runs.get': ({ taskId, runId }) => ({ run: getTaskRun(taskId, runId) }),
    'agent.tasks.content.read': readTaskContent
  }
  const registerTask = <M extends TaskMethod>(name: M) => on(name, taskHandlers[name])
  for (const name of Object.keys(taskHandlers) as TaskMethod[]) registerTask(name)

  const summaryOf = (sessionId: string) => {
    const summary = toSessionSummary(getSession(sessionId), hub.activeExecutionId(sessionId))
    if (!summary) throw new RemoteRpcError('NOT_FOUND', 'Session not found')
    return summary
  }

  const interactionsOf = (sessionId: string, includeForm = true): AgentInteraction[] => {
    const journal = hub.journal(sessionId)
    const interactions = new Map(journal.interactions(includeForm).map((item) => [item.interactionId, item]))
    const seen = new Set<string>()
    for (const item of listPersistedInteractions(sessionId, includeForm)) {
      if (seen.has(item.interactionId)) continue
      seen.add(item.interactionId)
      const live = interactions.get(item.interactionId)
      if (
        !live ||
        live.executionId !== journal.activeExecutionId ||
        (live.status === 'pending' && item.status !== 'pending')
      )
        interactions.set(item.interactionId, item)
    }
    return [...interactions.values()]
  }

  /** Same device + grant + commandId with the same body returns the recorded receipt; the owner runs at most once. */
  const command = async <M extends AgentMutation>(
    auth: Auth,
    method: M,
    params: AgentParams<M>,
    sessionId: string | undefined,
    run: () => Promise<RemoteCommandOutcome>
  ): Promise<CommandReceipt> => {
    const key = { deviceId: auth.deviceId, grantId: auth.grantId, commandId: params.commandId }
    const admission = remoteCommandService.admit(key, {
      method,
      identityDigest: sha256(encodeAgentCommand(method, params)),
      sessionId
    })
    if (admission.kind === 'exhausted')
      throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Command receipt capacity reached for this device or desktop')
    if (admission.kind === 'conflict')
      throw new RemoteRpcError('IDEMPOTENCY_CONFLICT', 'Command body differs from the recorded command')
    if (admission.kind === 'existing') return admission.receipt
    let outcome: RemoteCommandOutcome
    try {
      outcome = await run()
    } catch (error) {
      if (error instanceof RemoteRpcError) outcome = { status: 'rejected', error: error.data as RemoteFailure }
      else if (error instanceof AgentSessionDeliveryRoutingError && error.code === 'TARGET_UNAVAILABLE') {
        outcome = {
          status: 'rejected',
          error: { reason: 'TARGET_UNAVAILABLE', message: toExecutionFailure(serializeError(error)).message }
        }
      } else if (error instanceof AgentImageLimitError) {
        // Capability-driven multi-image guard (#20030): the outcome is known —
        // the turn exceeds the model's image cap — so record a rejection with
        // the typed limit instead of interrupted/INTERNAL.
        outcome = {
          status: 'rejected',
          error: {
            reason: 'CONFLICT',
            message: error.message,
            details: {
              limit: error.limit,
              count: error.count,
              ...(error.runtime ? { runtime: error.runtime } : {}),
              ...(error.sent ? { sent: true } : {})
            }
          }
        }
      } else {
        logger.error('Remote command failed before settling', error as Error)
        outcome = {
          status: 'interrupted',
          error: { reason: 'INTERNAL', message: 'Command failed before its outcome was known' }
        }
      }
    }
    return remoteCommandService.settle(key, outcome)
  }

  on('agent.agents.list', async ({ cursor, limit }) => {
    const page = await listAgents(cursor, limit)
    access.requireAgent()
    return page
  })
  on('agent.avatars.read', async ({ digest }) => {
    const avatar = await readRemoteAgentAvatar(digest)
    access.requireAgent()
    if (!avatar) throw new RemoteRpcError('NOT_FOUND', 'Avatar not found')
    return avatar
  })
  on('agent.models.list', async (params) => {
    if (!params.cursor) {
      // A cloud refresh failure still leaves locally configured models available.
      await application
        .get('CherryCloudService')
        .syncEntitledModelsIfStale()
        .catch(() => undefined)
      access.requireAgent()
    }
    const result = await listModels(params)
    access.requireAgent()
    return result
  })
  on('agent.workspaces.list', ({ agentId, cursor, limit }) => listWorkspaces(agentId, cursor, limit))
  on('agent.sessions.list', (params) =>
    queryPage((attemptLimit) => {
      const page = listSessions({ ...params, limit: attemptLimit })
      return {
        items: page.items.flatMap((session) => toSessionSummary(session, hub.activeExecutionId(session.id)) ?? []),
        nextCursor: page.nextCursor
      }
    }, params.limit)
  )
  on('agent.sessions.get', ({ sessionId }) => ({ session: summaryOf(sessionId) }))
  on('agent.sessions.create', async (params, auth) => {
    const method = 'agent.sessions.create'
    const key = { ...auth, commandId: params.commandId }
    let cloudRefreshFailed = false
    let verifiedLocalNative: VerifiedLocalNativeModel | undefined
    if (params.model && !remoteCommandService.get(key)) {
      if (isLocalNativeProviderId(params.model.providerId)) {
        verifiedLocalNative = await verifyLocalNativeModel(params.agentId, params.model)
        access.requireAgent()
      } else if (isManagedCherryCloudModel(params.model.providerId)) {
        try {
          await application.get('CherryCloudService').syncEntitledModelsIfStale()
        } catch {
          cloudRefreshFailed = true
        }
        access.requireAgent()
      }
    }
    let admission
    try {
      admission = remoteCommandService.apply(
        key,
        {
          method,
          identityDigest: sha256(encodeAgentCommand(method, params))
        },
        (tx) => {
          const sessionId = randomUUID()
          createSessionTx(tx, sessionId, params, { cloudRefreshFailed, verifiedLocalNative })
          return { status: 'applied', sessionId, result: { sessionId } }
        }
      )
    } catch (error) {
      return command(auth, method, params, undefined, async () => {
        throw error
      })
    }
    if (admission.kind === 'exhausted')
      throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Command receipt capacity reached for this device or desktop')
    if (admission.kind === 'conflict')
      throw new RemoteRpcError('IDEMPOTENCY_CONFLICT', 'Command body differs from the recorded command')
    if (admission.kind === 'accepted' && admission.receipt.sessionId)
      agentSessionService.notifyReadModelChange([admission.receipt.sessionId], 'membership')
    return admission.receipt
  })
  on('agent.messages.list', ({ sessionId, historyRevision, cursor, limit, partsMode }) =>
    listMessages(sessionId, historyRevision, cursor, limit, partsMode)
  )
  on('agent.parts.list', ({ sessionId, messageId, messageRevision, cursor, limit }) =>
    listParts(sessionId, messageId, messageRevision, cursor, limit)
  )
  on('agent.content.read', async ({ sessionId, contentId, revision, offset, maxBytes }) => {
    getSession(sessionId)
    const journal = hub.journal(sessionId)
    const liveFile = journal.liveFile(contentId, revision)
    if (liveFile) {
      const file = await readManagedFileContent(liveFile.fileEntryId, liveFile.remoteAttachment, {
        sessionId,
        contentId,
        revision,
        offset,
        maxBytes
      })
      access.requireAgent()
      return file
    }
    const bytes =
      journal.readPin(contentId, revision) ??
      subscriptions.readContent(sessionId, contentId, revision) ??
      readPersistedContent(sessionId, contentId, revision)
    const file = !bytes?.length
      ? await readPersistedFileContent({ sessionId, contentId, revision, offset, maxBytes })
      : undefined
    if (file) {
      access.requireAgent()
      return file
    }
    if (!bytes) throw new RemoteRpcError('NOT_FOUND', 'Content not found')
    return { contentId, revision, ...sliceContent(bytes, offset, maxBytes) }
  })
  const presence = application.get('AttachmentPresenceService')
  const generation = presence.connection()
  on('agent.attachments.present', (params, auth) => {
    getSession(params.sessionId)
    return presence.present(hub.uploads.scope(auth), auth, generation, params)
  })
  on('agent.uploads.prepare', (params, auth) => hub.uploads.prepare(auth, params))
  on('agent.uploads.get', ({ uploadId }, auth) => hub.uploads.get(auth, uploadId))
  on('agent.uploads.resume', (params, auth) => hub.uploads.resume(auth, params))
  on('agent.uploads.complete', (params, auth) => hub.uploads.complete(auth, params))
  on('agent.uploads.cancel', ({ uploadId }, auth) => {
    return hub.uploads.cancel(auth, uploadId)
  })
  on('agent.messages.send', (params, auth) => {
    return command(auth, 'agent.messages.send', params, params.sessionId, async () => {
      if (params.attachmentDraft)
        throw new RemoteRpcError('NOT_FOUND', 'Previous attachment draft is no longer available; prepare a new send')
      const scope = hub.uploads.scope(auth)
      presence.submitting(scope, params.selectionId, params.commandId)
      try {
        return await hub.uploads.withFiles(auth, params.attachments ?? [], async (attachments) => {
          const started = await hub.journal(params.sessionId).startRun(
            params.text,
            summaryOf(params.sessionId).agentId,
            (tx, reservation) => {
              remoteCommandService.reserveExecutionTx(tx, { ...auth, commandId: params.commandId }, reservation)
            },
            () => {
              access.requireAgent()
              if (summaryOf(params.sessionId).idleRevision !== params.expectedIdleRevision)
                throw new RemoteRpcError('CONFLICT', 'Session is not idle at the expected revision')
            },
            attachments
          )
          if (!started.started)
            return {
              status: 'rejected',
              error:
                started.reason === 'busy'
                  ? { reason: 'CONFLICT', message: 'Session is busy' }
                  : { reason: 'NOT_FOUND', message: 'Session is not available' }
            }
          return { status: 'applied', executionId: started.executionId }
        })
      } finally {
        presence.submitting(scope, params.selectionId, params.commandId)
      }
    })
  })
  on('agent.executions.cancel', (params, auth) => {
    getSession(params.sessionId)
    return command(auth, 'agent.executions.cancel', params, params.sessionId, async () => {
      await application
        .get('AiStreamManager')
        .abortAndDrain(buildAgentSessionTopicId(params.sessionId), 'remote-cancel', () => {
          if (hub.journal(params.sessionId).activeExecutionId !== params.expectedExecutionId)
            throw new RemoteRpcError('CONFLICT', 'Execution is not active')
        })
      return {
        status: 'applied',
        executionId: params.expectedExecutionId,
        result: { executionId: params.expectedExecutionId, disposition: 'cancelled' }
      }
    })
  })
  on('agent.interactions.list', ({ sessionId, cursor, limit }) => {
    getSession(sessionId)
    return pageOf(interactionsOf(sessionId, false), cursor, limit)
  })
  on('agent.interactions.get', ({ sessionId, interactionId }) => {
    getSession(sessionId)
    const interaction = interactionsOf(sessionId).find((item) => item.interactionId === interactionId)
    if (!interaction) throw new RemoteRpcError('NOT_FOUND', 'Interaction not found')
    return { interaction }
  })
  on('agent.interactions.respond', (params, auth) => {
    getSession(params.sessionId)
    return command(auth, 'agent.interactions.respond', params, params.sessionId, async () => {
      const journal = hub.journal(params.sessionId)
      const interaction = interactionsOf(params.sessionId).find((item) => item.interactionId === params.interactionId)
      const response = 'response' in params ? params.response : { kind: params.decision }
      if (
        !interaction ||
        interaction.status !== 'pending' ||
        interaction.revision !== params.expectedRevision ||
        interaction.executionId !== params.expectedExecutionId ||
        interaction.inputDigest !== params.inputDigest
      ) {
        return { status: 'rejected', error: { reason: 'CONFLICT', message: 'Interaction changed since it was read' } }
      }
      const anchorId = journal.liveInteraction(params.interactionId)?.messageId ?? interaction.executionId
      const readResource = ({ contentId, revision }: { contentId: string; revision: string }): unknown => {
        const bytes =
          journal.pins.get(`${contentId}:${revision}`) ?? readPersistedContent(params.sessionId, contentId, revision)
        if (!bytes) throw new RemoteRpcError('CONFLICT', 'Interaction content changed since it was read')
        return JSON.parse(new TextDecoder().decode(bytes))
      }
      const rawInput: unknown =
        'text' in interaction.input ? JSON.parse(interaction.input.text) : readResource(interaction.input.ref)
      if (computeInteractionDigest(interaction.interactionId, interaction.status, rawInput) !== params.inputDigest)
        throw new RemoteRpcError('CONFLICT', 'Interaction changed since it was read')
      const form = interaction.form
      const decision =
        response.kind === 'submit'
          ? resolveInteractionSubmission(
              form && !('version' in form) ? interactionFormSchema.parse(readResource(form.ref)) : form,
              rawInput,
              response
            )
          : resolveLegacyInteractionResponse(interaction.kind, rawInput, response)
      const runtime = application.get('AgentSessionRuntimeService')
      const settled =
        interaction.kind === 'question' && decision.approved
          ? runtime.respondToolApproval(params.interactionId, decision, anchorId)
          : runtime.respondToolApproval(
              params.interactionId,
              decision,
              anchorId,
              buildAgentSessionTopicId(params.sessionId)
            )
      if (!settled.ok && interaction.kind === 'question' && decision.approved) {
        const message = 'The session stopped before receiving your answer'
        agentSessionMessageService.retireAbandonedApproval(params.sessionId, params.interactionId, message)
        return {
          status: 'rejected',
          error: { reason: 'NOT_FOUND', message }
        }
      }
      if (!settled.ok && settled.reason !== 'undelivered') {
        return { status: 'rejected', error: { reason: 'NOT_FOUND', message: 'Interaction is no longer pending' } }
      }
      const appliedApproval = decision.approved && (!settled.ok || settled.approved !== false)
      journal.markInteraction(params.interactionId, appliedApproval ? 'approved' : 'denied')
      return {
        status: 'applied',
        executionId: interaction.executionId,
        result: { interactionId: params.interactionId, decision: appliedApproval ? 'approve' : 'deny' }
      }
    })
  })
  on('agent.commands.get', ({ commandId }, auth) => {
    const receipt = remoteCommandService.get({ deviceId: auth.deviceId, grantId: auth.grantId, commandId })
    if (!receipt) throw new RemoteRpcError('NOT_FOUND', 'Command not found')
    return receipt
  })
  on('agent.sessions.subscribe', (params) => {
    getSession(params.sessionId)
    return subscriptions.subscribe(params)
  })
  on('agent.checkpoints.read', (params) => subscriptions.readCheckpoint(params))
  on('agent.subscriptions.activate', (params) => {
    const activation = subscriptions.activate(params)
    access.afterReply(activation.commit)
    return activation.result
  })
  on('agent.subscriptions.ack', (params) => subscriptions.ack(params))
  on('agent.subscriptions.close', ({ subscriptionId }) => {
    subscriptions.close(subscriptionId)
    return { closed: true as const }
  })
  return () => presence.disconnect(generation)
}
