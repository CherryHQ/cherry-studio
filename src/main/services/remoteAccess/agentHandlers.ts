import { randomUUID } from 'node:crypto'

import { application } from '@application'
import {
  type AgentInteraction,
  type AgentMethod,
  type TaskMethod,
  interactionFormSchema
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError, type RemoteRpcServer } from '@cherrystudio/remote-transport'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { remoteCommandService } from '@data/services/RemoteCommandService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'

import { createAttentionHandlers } from './agentAttentionHandlers'
import {
  describeRegistryInteraction,
  projectRegistryInteraction,
  registryInteractionExecutionId
} from './agentAttentionQueries'
import { createControlHandlers, resolveInitialEffortControlId } from './agentControlHandlers'
import { createFollowupHandlers } from './agentFollowupHandlers'
import {
  type AgentAccess,
  type AgentHandlerMap,
  createAgentHandlerContext,
  registerHandlerMap
} from './agentHandlerContext'
import type { RemoteAgentHub } from './agentJournal'
import { pageOf, queryPage } from './agentPagination'
import {
  buildSessionSummaries,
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
  sliceContent
} from './agentQueries'
import { createSessionManagementHandlers } from './agentSessionManagementHandlers'
import type { AgentSubscriptions } from './agentSubscriptions'
import { createTaskMutationHandlers } from './agentTaskMutations'
import { getTask, getTaskRun, listTasks, listTaskRuns, readTaskContent } from './agentTaskQueries'
import {
  computeInteractionDigest,
  resolveInteractionSubmission,
  resolveLegacyInteractionResponse
} from './interactionProjection'
import { readRemoteAgentAvatar } from './localAgentAvatars'
import { isLocalNativeProviderId, verifyLocalNativeModel, type VerifiedLocalNativeModel } from './localAgentModels'
import type { RemoteCatalogTracker } from './RemoteCatalogTracker'

export type { AgentAccess } from './agentHandlerContext'

export function registerAgentMethods(
  rpc: RemoteRpcServer<void>,
  access: AgentAccess,
  hub: RemoteAgentHub,
  subscriptions: AgentSubscriptions,
  catalogTracker: RemoteCatalogTracker = hub.catalogTracker
): () => void {
  const ctx = createAgentHandlerContext(access, hub, subscriptions)
  const presence = application.get('AttachmentPresenceService')
  const generation = presence.connection()
  const attentionHandlers = createAttentionHandlers(ctx, catalogTracker)

  const taskHandlers: AgentHandlerMap<TaskMethod> = {
    'agent.tasks.list': listTasks,
    'agent.tasks.get': ({ taskId }) => ({ task: getTask(taskId) }),
    'agent.tasks.runs.list': listTaskRuns,
    'agent.tasks.runs.get': ({ taskId, runId }) => ({ run: getTaskRun(taskId, runId) }),
    'agent.tasks.content.read': readTaskContent,
    ...createTaskMutationHandlers(ctx)
  }

  const allHandlers = {
    ...taskHandlers,
    ...createControlHandlers(ctx),
    ...createSessionManagementHandlers(ctx),
    ...attentionHandlers,
    ...createFollowupHandlers(ctx),
    'agent.agents.list': async ({ cursor, limit }) => {
      const page = await listAgents(cursor, limit)
      access.requireAgent()
      return page
    },
    'agent.avatars.read': async ({ digest }) => {
      const avatar = await readRemoteAgentAvatar(digest)
      access.requireAgent()
      if (!avatar) throw new RemoteRpcError('NOT_FOUND', 'Avatar not found')
      return avatar
    },
    'agent.models.list': async (params) => {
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
    },
    'agent.workspaces.list': ({ agentId, cursor, limit }) => listWorkspaces(agentId, cursor, limit),
    'agent.sessions.list': (params) =>
      queryPage((attemptLimit) => {
        const page = listSessions({ ...params, limit: attemptLimit })
        return {
          items: buildSessionSummaries(page.items, (sessionId) =>
            params.inTrash ? undefined : hub.activeExecutionId(sessionId)
          ),
          nextCursor: page.nextCursor
        }
      }, params.limit),
    'agent.sessions.get': ({ sessionId }) => ({ session: ctx.summaryOf(sessionId) }),
    'agent.sessions.create': async (params, auth) => {
      const method = 'agent.sessions.create' as const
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
      const { receipt, applied } = await ctx.applyCommand(auth, method, params, undefined, (tx) => {
        const sessionId = randomUUID()
        createSessionTx(tx, sessionId, params, { cloudRefreshFailed, verifiedLocalNative })
        return { status: 'applied', sessionId, result: { sessionId } }
      })
      if (receipt.status === 'applied' && receipt.sessionId) {
        if (params.effort) {
          const runtime = application.get('AgentSessionRuntimeService')
          const shouldPersistEffort = applied || !runtime.getLocalSessionEffortOverride?.(receipt.sessionId)
          if (shouldPersistEffort) {
            const modelId =
              params.effort.modelId ??
              (params.model && isLocalNativeProviderId(params.model.providerId) ? params.model.modelId : undefined)
            const configId = resolveInitialEffortControlId(params.agentId, params.effort.controlId, modelId)
            runtime.saveLocalSessionEffortOverride?.(receipt.sessionId, {
              configId,
              value: params.effort.value,
              ...(modelId ? { modelId } : {})
            })
          }
        }
        if (applied) {
          agentSessionService.notifyReadModelChange([receipt.sessionId], 'membership')
        }
      }
      return receipt
    },
    'agent.messages.list': ({ sessionId, historyRevision, cursor, limit, partsMode }) =>
      listMessages(sessionId, historyRevision, cursor, limit, partsMode),
    'agent.parts.list': ({ sessionId, messageId, messageRevision, cursor, limit }) =>
      listParts(sessionId, messageId, messageRevision, cursor, limit),
    'agent.content.read': async ({ sessionId, contentId, revision, offset, maxBytes }) => {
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
    },
    'agent.attachments.present': (params, auth) => {
      getSession(params.sessionId)
      return presence.present(hub.uploads.scope(auth), auth, generation, params)
    },
    'agent.uploads.prepare': (params, auth) => hub.uploads.prepare(auth, params),
    'agent.uploads.get': ({ uploadId }, auth) => hub.uploads.get(auth, uploadId),
    'agent.uploads.resume': (params, auth) => hub.uploads.resume(auth, params),
    'agent.uploads.complete': (params, auth) => hub.uploads.complete(auth, params),
    'agent.uploads.cancel': ({ uploadId }, auth) => hub.uploads.cancel(auth, uploadId),
    'agent.messages.send': (params, auth) =>
      ctx.command(auth, 'agent.messages.send', params, params.sessionId, async () => {
        if (params.attachmentDraft)
          throw new RemoteRpcError('NOT_FOUND', 'Previous attachment draft is no longer available; prepare a new send')
        const scope = hub.uploads.scope(auth)
        const submittedSequence = presence.submitting(scope, params.selectionId, params.commandId)
        try {
          return await hub.uploads.withFiles(auth, params.attachments ?? [], async (attachments) => {
            const started = await hub.journal(params.sessionId).startRun(
              params.text,
              ctx.summaryOf(params.sessionId).agentId,
              (tx, reservation) => {
                remoteCommandService.reserveExecutionTx(tx, { ...auth, commandId: params.commandId }, reservation)
              },
              () => {
                access.requireAgent()
                if (ctx.summaryOf(params.sessionId).idleRevision !== params.expectedIdleRevision)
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
          if (submittedSequence !== undefined) {
            presence.submitting(scope, params.selectionId, params.commandId, submittedSequence)
          }
        }
      }),
    'agent.executions.cancel': (params, auth) => {
      getSession(params.sessionId)
      return ctx.command(auth, 'agent.executions.cancel', params, params.sessionId, async () => {
        const topicId = buildAgentSessionTopicId(params.sessionId)
        const manager = application.get('AiStreamManager')
        await manager.abortAndDrain(topicId, 'remote-cancel', () => {
          if (typeof manager.getActiveStreamRunId === 'function') {
            if (manager.getActiveStreamRunId(topicId) !== params.expectedExecutionId)
              throw new RemoteRpcError('CONFLICT', 'Execution is not active')
            return
          }
          if (hub.journal(params.sessionId).activeExecutionId !== params.expectedExecutionId)
            throw new RemoteRpcError('CONFLICT', 'Execution is not active')
        })
        return {
          status: 'applied',
          executionId: params.expectedExecutionId,
          result: { executionId: params.expectedExecutionId, disposition: 'cancelled' }
        }
      })
    },
    'agent.interactions.list': ({ sessionId, cursor, limit }) => {
      getSession(sessionId)
      return pageOf(ctx.interactionsOf(sessionId, false), cursor, limit)
    },
    'agent.interactions.get': ({ sessionId, interactionId }) => {
      getSession(sessionId)
      const interaction = ctx.interactionsOf(sessionId).find((item) => item.interactionId === interactionId)
      if (!interaction) throw new RemoteRpcError('NOT_FOUND', 'Interaction not found')
      return { interaction }
    },
    'agent.interactions.respond': (params, auth) => {
      getSession(params.sessionId)
      return ctx.command(auth, 'agent.interactions.respond', params, params.sessionId, async () => {
        const existingJournal = hub.peekJournal(params.sessionId)
        const livePending = toolApprovalRegistry
          .listPending({ excludePresentations: ['application'] })
          .find((entry) => entry.sessionId === params.sessionId && entry.approvalId === params.interactionId)
        let interaction: AgentInteraction | undefined
        if (existingJournal) {
          interaction = ctx.interactionsOf(params.sessionId).find((item) => item.interactionId === params.interactionId)
        } else {
          interaction = listPersistedInteractions(params.sessionId, true).find(
            (item) => item.interactionId === params.interactionId
          )
          if (!interaction && livePending) {
            interaction = projectRegistryInteraction(
              livePending,
              registryInteractionExecutionId(livePending),
              undefined,
              true
            )
          }
          if (!interaction) {
            interaction = ctx
              .interactionsOf(params.sessionId)
              .find((item) => item.interactionId === params.interactionId)
          }
        }
        const response = 'response' in params ? params.response : { kind: params.decision }
        const matchesExact =
          interaction !== undefined &&
          interaction.revision === params.expectedRevision &&
          interaction.executionId === params.expectedExecutionId
        const matchesUnsubscribedRegistry =
          livePending !== undefined &&
          params.expectedRevision === String(livePending.requestedAt) &&
          params.expectedExecutionId === registryInteractionExecutionId(livePending)
        if (
          !interaction ||
          interaction.status !== 'pending' ||
          (!matchesExact && !matchesUnsubscribedRegistry) ||
          interaction.inputDigest !== params.inputDigest
        ) {
          return { status: 'rejected', error: { reason: 'CONFLICT', message: 'Interaction changed since it was read' } }
        }
        const journal = hub.peekJournal(params.sessionId)
        const anchorId = journal?.liveInteraction(params.interactionId)?.messageId ?? interaction.executionId
        const readResource = ({ contentId, revision }: { contentId: string; revision: string }): unknown => {
          const bytes =
            journal?.pins.get(`${contentId}:${revision}`) ?? readPersistedContent(params.sessionId, contentId, revision)
          if (!bytes) throw new RemoteRpcError('CONFLICT', 'Interaction content changed since it was read')
          return JSON.parse(new TextDecoder().decode(bytes))
        }
        const rawInput: unknown =
          'text' in interaction.input
            ? JSON.parse(interaction.input.text)
            : livePending && !journal?.pins.has(`${interaction.input.ref.contentId}:${interaction.input.ref.revision}`)
              ? livePending.input
              : readResource(interaction.input.ref)
        if (computeInteractionDigest(interaction.interactionId, interaction.status, rawInput) !== params.inputDigest)
          throw new RemoteRpcError('CONFLICT', 'Interaction changed since it was read')
        const form = interaction.form
        const resolvedForm =
          form && !('version' in form)
            ? livePending && !journal?.pins.has(`${form.ref.contentId}:${form.ref.revision}`)
              ? describeRegistryInteraction(livePending, interaction.executionId).form
              : interactionFormSchema.parse(readResource(form.ref))
            : form
        const decision =
          response.kind === 'submit'
            ? resolveInteractionSubmission(resolvedForm, rawInput, response)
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
        journal?.markInteraction(params.interactionId, appliedApproval ? 'approved' : 'denied')
        return {
          status: 'applied',
          executionId: interaction.executionId,
          result: { interactionId: params.interactionId, decision: appliedApproval ? 'approve' : 'deny' }
        }
      })
    },
    'agent.commands.get': ({ commandId }, auth) => {
      const receipt = remoteCommandService.get({ deviceId: auth.deviceId, grantId: auth.grantId, commandId })
      if (!receipt) throw new RemoteRpcError('NOT_FOUND', 'Command not found')
      return receipt
    },
    'agent.sessions.subscribe': (params) => {
      getSession(params.sessionId)
      return subscriptions.subscribe(params)
    },
    'agent.checkpoints.read': (params) => subscriptions.readCheckpoint(params),
    'agent.subscriptions.activate': (params) => {
      const activation = subscriptions.activate(params)
      access.afterReply(activation.commit)
      return activation.result
    },
    'agent.subscriptions.ack': (params) => subscriptions.ack(params),
    'agent.subscriptions.close': ({ subscriptionId }) => {
      subscriptions.close(subscriptionId)
      return { closed: true as const }
    }
  } satisfies AgentHandlerMap<AgentMethod>

  registerHandlerMap(rpc, access, allHandlers)
  return () => presence.disconnect(generation)
}
