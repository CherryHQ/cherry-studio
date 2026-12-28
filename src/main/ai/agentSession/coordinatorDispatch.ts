import { createHash, randomBytes } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'

import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import type { AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import type { ProvisionedForkEnvironment } from '@data/services/AgentSessionForkService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { activeAssignmentDeliveryTx, currentChildWorkTx, readAssignmentTx } from '@data/services/assistantAssignments'
import { recordProjectRuleProposal } from '@data/services/assistantPlaybookProposals'
import { assertProjectWorkAllowedTx, findProjectTx } from '@data/services/assistantProjects'
import {
  assistantPublicationService as publications,
  projectWorkTitleTx
} from '@data/services/AssistantPublicationService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { getCoordinatorModelTx, readSessionModelTx, selectablePiModelTx } from '@data/services/coordinatorModel'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { isCoordinatorAgentTx } from '@data/services/utils/coordinatorAgent'
import { loadBuiltinAgentEnsureInput } from '@main/ai/agents/ensureBuiltinAgent'
import {
  bindMaterialsTx,
  coordinatorAttachmentLabels,
  coordinatorMaterialPayload,
  describeSelectedMaterials,
  prepareMaterials,
  resolveMaterialSelections,
  scheduledDispatchAttachmentLabels
} from '@main/ai/messages/coordinatorAttachments'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId } from '@shared/data/types/model'
import type { PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'
import { KeyedMutex } from '@shared/utils/async'

import { publishCoordinatorDelivery } from './coordinatorEvents'
import { assertMaterialReader } from './coordinatorMaterialAccess'
import { selectedProjectTx, workQueryScopeTx } from './coordinatorProjects'
import { closeCancelledAssignment, latestProjectProgressTx, listParentAssignments } from './coordinatorReply'
import { assertCoordinatorTurn, assertScheduledDispatchTx, type TrustedTurn } from './paAccess'

export type WorkInput = {
  message: string
  attachments?: readonly string[]
  title?: string
  transfer?: boolean
  target_agent_id?: string
  target_session_id?: string
  workspace_id?: string
  environment?: string
  new_worktree?: boolean
  workRef?: string
  expectedRevision?: number
}

export type WorkReceipt = Pick<AssistantWorkRow, 'workRef' | 'revision' | 'sessionId' | 'deliveryId' | 'item'>

export function digest(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

export function workReceipt({ workRef, revision, sessionId, deliveryId, item }: AssistantWorkRow): WorkReceipt {
  return { workRef, revision, sessionId, deliveryId, item }
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the work and retry the intended revision.', 'Work')
}

function assertAvailable(origin: TrustedTurn) {
  const binding = pa.getCoordinatorBinding(origin.sessionId)
  const project = binding?.workspaceId
  assertCoordinatorTurn(origin, { interactiveOnly: !project && !origin.scheduledRun })
  if (project) assertProjectWorkAllowedTx(application.get('DbService').getDb(), project)
  if (
    application.get('AgentSessionDeliveryService').isWriteQuiesced ||
    application.get('AiStreamManager').isWriteQuiesced
  )
    throw DataApiErrorFactory.resourceLocked('Coordinator', origin.sessionId, 'paused delivery')
  return binding
}

export function assertSelectedWork(tx: DbOrTx, origin: TrustedTurn, ref?: string, revision?: number) {
  const selected = publications.selectionTx(tx, origin.sessionId, origin.sourceRef)
  if (selected && (selected.workRef !== ref || selected.expectedRevision !== revision)) conflict()
}

function currentWork(tx: DbOrTx, owner: string, ref: string, revision?: number) {
  const work = works.currentTx(tx, ref)
  if (!work || work.ownerSessionId !== owner) throw DataApiErrorFactory.notFound('Work')
  if (work.revision !== revision) conflict()
  return work
}

export function directoryIdentity(path: string) {
  const canonical = realpathSync(path)
  const info = statSync(canonical, { bigint: true })
  if (!info.isDirectory()) conflict()
  return [canonical, String(info.dev), String(info.ino)]
}

function projectHandoffTx(tx: DbOrTx, origin: TrustedTurn) {
  if (origin.scheduledRun) return
  const binding = pa.getCoordinatorBindingTx(tx, origin.sessionId)
  if (!binding?.workspaceId || pa.isProjectUserInputTx(tx, binding, origin.sourceRef)) return
  const parent = pa.readProjectHandoffTx(tx, origin.sessionId, origin.sourceRef)
  if (!parent) conflict()
  return parent
}

function scopedInput(tx: DbOrTx, origin: TrustedTurn, input: WorkInput): WorkInput {
  if (origin.scheduledRun) {
    const { dispatchWorkspaceId } = assertScheduledDispatchTx(tx, origin)
    if (
      input.target_agent_id !== undefined ||
      input.target_session_id !== undefined ||
      input.workRef !== undefined ||
      input.expectedRevision !== undefined ||
      input.environment !== undefined ||
      input.transfer !== undefined ||
      input.new_worktree !== undefined ||
      (input.workspace_id !== undefined && input.workspace_id !== dispatchWorkspaceId)
    )
      conflict()
    return { ...input, workspace_id: dispatchWorkspaceId }
  }
  const scope = selectedProjectTx(tx, origin)
  const parent = projectHandoffTx(tx, origin)
  if (
    parent &&
    (input.target_agent_id ||
      input.target_session_id ||
      input.transfer ||
      input.environment ||
      input.new_worktree ||
      (input.workRef && works.currentTx(tx, input.workRef)?.parentDeliveryId !== parent.deliveryId))
  )
    conflict()
  if (input.workRef && !parent) {
    const prior = works.currentTx(tx, input.workRef)
    if (!prior || prior.parentDeliveryId || !works.isPublicTx(tx, prior)) conflict()
  }
  if (!scope) return input
  if (input.workspace_id && input.workspace_id !== scope) conflict()
  return { ...input, workspace_id: scope }
}

function dispatchIntent(origin: TrustedTurn, input: WorkInput) {
  const title = (input.title ?? input.message.slice(0, 140)).trim()
  const message = input.message.trim()
  if (
    !message ||
    !title ||
    title.length > 140 ||
    (input.transfer && (!input.workRef || !input.target_session_id)) ||
    (input.new_worktree && (!input.workspace_id || input.workRef || input.environment || input.target_session_id)) ||
    (input.workRef === undefined) !== (input.expectedRevision === undefined) ||
    (input.environment && !input.workspace_id && !input.workRef && !input.target_session_id)
  )
    conflict()
  const attachments = resolveMaterialSelections(origin, input.attachments)
  const fingerprint = digest([
    message,
    title,
    input.target_agent_id,
    input.target_session_id,
    input.workspace_id,
    input.environment,
    input.workRef,
    input.expectedRevision,
    attachments ?? [],
    [], // Preserve the fingerprint of previously accepted message-only dispatches.
    ...(input.transfer ? [null, input.transfer] : []), // Preserve the original transfer fingerprint.
    ...(input.new_worktree ? ['new-worktree'] : [])
  ])
  function existing(tx: DbOrTx) {
    const parentId = input.workRef ? undefined : projectHandoffTx(tx, origin)?.deliveryId
    const row = works.findIntentTx(tx, origin.sessionId, origin.sourceRef, fingerprint, parentId)
    if (!row) return undefined
    works.verifyTx(tx, row, origin.sessionId, row.sessionId, false)
    return row
  }
  return { title, selection: { message, attachments }, fingerprint, existing }
}

/** Read the exact recipient and selected material using the original native input's authority. */
export function describeDispatchWork(origin: TrustedTurn, requested: WorkInput) {
  assertAvailable(origin)
  const tx = application.get('DbService').getDb()
  const input = scopedInput(tx, origin, requested)
  const entry = dispatchIntent(origin, input)
  const accepted = entry.existing(tx)
  if (accepted) {
    return {
      preview: { kind: 'work-receipt' as const },
      identity: digest(['work-receipt', origin.turnRef, accepted.deliveryId, accepted.fingerprint])
    }
  }
  assertSelectedWork(tx, origin, input.workRef, input.expectedRevision)
  const prior = input.workRef ? currentWork(tx, origin.sessionId, input.workRef, input.expectedRevision) : undefined
  const sessionId = input.transfer ? input.target_session_id : (prior?.sessionId ?? input.target_session_id)
  const target = sessionId
    ? works.resolveTargetTx(tx, origin.sessionId, sessionId, input.transfer ? undefined : prior)
    : undefined
  if (
    input.transfer &&
    (target?.purpose !== 'ordinary' ||
      prior?.workspaceId !== target.workspaceId ||
      prior.sessionId === sessionId ||
      readAssignmentTx(tx, prior.deliveryId))
  )
    conflict()
  if (
    (!prior && sessionId && target?.purpose !== 'ordinary') ||
    (prior && input.target_session_id && sessionId !== input.target_session_id)
  )
    conflict()
  if (
    (target && input.target_agent_id && target.agentId !== input.target_agent_id) ||
    (target && input.workspace_id && target.workspaceId !== input.workspace_id) ||
    (target && input.environment && target.environmentId !== input.environment)
  )
    conflict()

  if (prior) works.verifyTx(tx, prior, origin.sessionId, prior.sessionId)
  const destination = target?.workspaceId ?? input.workspace_id
  if (destination) {
    agentWorkspaceService.assertNotDeleting(destination)
    assertProjectWorkAllowedTx(tx, destination)
  }
  const agentId = target?.agentId ?? input.target_agent_id
  if (agentId && isCoordinatorAgentTx(tx, agentId)) conflict()
  const agent = agentId
    ? agentService.getAgent(agentId)
    : agentService.findBuiltinAgentByRoleTx(tx, BUILTIN_AGENT_ROLE.ASSISTANT)
  if ((agentId && !agent) || (agent && !runtimeDriverRegistry.getAgentSessionDriver(agent.type))) conflict()
  if (target?.purpose === 'ordinary') assertSessionModel(tx, target)
  if (!target && input.target_agent_id) assertAgentModel(tx, agent)
  const workspace = input.workspace_id && !sessionId ? agentWorkspaceService.getById(input.workspace_id) : undefined
  const environment =
    input.environment && !sessionId ? agentWorkspaceEnvironmentService.getById(input.environment) : undefined
  if (environment && (environment.releasedAt || environment.workspaceId !== workspace?.id)) conflict()
  const environmentId = environment?.id ?? target?.environmentId
  const session = sessionId && sessions.getById(sessionId)
  const material = describeSelectedMaterials(origin, entry.selection)
  const preview: Extract<PersonalAssistantApprovalPreview, { kind: 'dispatch-work' }> = {
    kind: 'dispatch-work',
    effect: input.new_worktree
      ? 'new-worktree'
      : input.transfer
        ? 'transfer'
        : prior
          ? 'revise'
          : target
            ? 'ordinary-conversation'
            : 'create',
    scope:
      target?.purpose === 'ordinary'
        ? 'ordinary'
        : workspace || environment || (session && session.workspace.type !== 'system')
          ? 'workspace'
          : 'private',
    agentName: agent?.name ?? 'Cherry Assistant',
    ...(input.target_agent_id && { agentLabel: input.target_agent_id.slice(-8) }),
    workTitle: prior?.title ?? entry.title,
    ...(prior && { revision: prior.revision, workRef: prior.workRef }),
    ...(target?.purpose === 'ordinary' && {
      conversationName: target.name,
      conversationLabel: target.sessionId.slice(-8)
    }),
    ...(session && (session.workspace.type !== 'system' || session.environment)
      ? { workingDirectory: getSessionWorkingDirectory(session) }
      : environment || workspace
        ? { workingDirectory: environment?.path ?? workspace!.path }
        : {}),
    instructions: material.instructions,
    attachments: material.attachments
  }
  return {
    preview,
    identity: digest([
      preview,
      environmentId && destination
        ? agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, environmentId, destination)
        : preview.workingDirectory && directoryIdentity(preview.workingDirectory),
      origin.sourceRef,
      origin.turnRef,
      { ...input, attachments: entry.selection.attachments },
      prior?.deliveryId,
      target?.sessionId,
      target?.workspaceId,
      target?.anchorId,
      agent?.id,
      workspace?.id,
      environment?.id,
      material.materialIdentity,
      destination && findProjectTx(tx, destination)?.revision
    ])
  }
}

// The database protects the receipt. Serialize checkout creation before touching Git.
const checkoutAdmissions = new KeyedMutex()
export async function dispatchWork(
  origin: TrustedTurn,
  requested: WorkInput,
  signal?: AbortSignal,
  approvedIdentity?: string
): Promise<WorkReceipt> {
  assertAvailable(origin)
  signal?.throwIfAborted()
  const db = application.get('DbService')
  const input = scopedInput(db.getDb(), origin, requested)
  const { title, selection, fingerprint, existing } = dispatchIntent(origin, input)
  const accepted = existing(db.getDb())
  if (accepted) return workReceipt(accepted)
  if (input.workRef) currentWork(db.getDb(), origin.sessionId, input.workRef, input.expectedRevision)
  const selectionIdentity =
    input.target_session_id && (!input.workRef || input.transfer)
      ? ordinaryTarget(db.getDb(), origin, input.target_session_id, input.workspace_id)
      : undefined
  if (selectionIdentity) assertSessionModel(db.getDb(), selectionIdentity)
  else if (!input.workRef && input.target_agent_id)
    assertAgentModel(db.getDb(), agentService.getAgent(input.target_agent_id))
  const materials = await prepareMaterials(origin, selection)
  signal?.throwIfAborted()
  const defaults =
    !input.workRef &&
    !input.target_session_id &&
    !input.target_agent_id &&
    !agentService.findBuiltinAgentByRoleTx(db.getDb(), BUILTIN_AGENT_ROLE.ASSISTANT)
      ? loadBuiltinAgentEnsureInput(BUILTIN_AGENT_ROLE.ASSISTANT)
      : undefined

  const reservedId = uuidv4()
  const approved = approvedIdentity ?? (input.new_worktree ? describeDispatchWork(origin, input).identity : undefined)
  const accept = (prepared?: ProvisionedForkEnvironment) =>
    db.withWriteTx((tx) => {
      signal?.throwIfAborted()
      assertAvailable(origin)
      scopedInput(tx, origin, input)
      const replay = existing(tx)
      if (replay) return { row: replay }
      const parent = projectHandoffTx(tx, origin)
      if (approved && describeDispatchWork(origin, input).identity !== approved) conflict()
      assertSelectedWork(tx, origin, input.workRef, input.expectedRevision)
      const previous = input.workRef
        ? currentWork(tx, origin.sessionId, input.workRef, input.expectedRevision)
        : undefined
      const existingId = input.transfer ? input.target_session_id : (previous?.sessionId ?? input.target_session_id)
      const sessionId = existingId ?? reservedId
      if (!!prepared !== !!input.new_worktree) conflict()
      const created =
        prepared && input.workspace_id
          ? agentWorkspaceEnvironmentService.createTx(tx, {
              workspaceId: input.workspace_id,
              pluginId: prepared.pluginId,
              provisionerId: prepared.provisionerId,
              path: prepared.path,
              name: prepared.name,
              provisionerStateJson: prepared.provisionerStateJson
            })
          : undefined
      if (existingId && application.getExisting('AgentLifecycleService')?.isAssignmentTargetLocked(existingId))
        conflict()
      const seeded = defaults ? agentService.ensureBuiltinAgentTx(tx, defaults) : undefined
      if (!existingId) {
        const agentId =
          input.target_agent_id ??
          seeded?.agent.id ??
          agentService.findBuiltinAgentByRoleTx(tx, BUILTIN_AGENT_ROLE.ASSISTANT)?.id
        if (!agentId) throw DataApiErrorFactory.notFound('Agent')
        // A fresh profile can have a seeded Assistant with no model. Keep the fallback local to this worker.
        const turnModel = messages.getSessionMessage(origin.sessionId, origin.turnRef).modelId
        const fallbackModel =
          !input.target_agent_id && !agentService.getAgent(agentId)?.model
            ? isUniqueModelId(turnModel)
              ? turnModel
              : getCoordinatorModelTx(tx)
            : undefined
        sessions.createTx(
          tx,
          sessionId,
          {
            agentId,
            // The sender's card title can mention other work in the same request.
            name: selection.message.slice(0, 140),
            ...(fallbackModel && { model: fallbackModel }),
            workspace: input.workspace_id ? { type: 'user', workspaceId: input.workspace_id } : { type: 'system' }
          },
          { type: 'conversation', purpose: 'worker' },
          Date.now(),
          null,
          null,
          created?.id ?? input.environment ?? null
        )
        if (created && prepared?.entityWrites?.length)
          pluginStorageService.applyEntityWriteIntentsTx(
            tx,
            {
              'created-session': sessionId,
              'created-workspace': input.workspace_id,
              'created-environment': created.id
            },
            prepared.entityWrites.map((intent) => ({ pluginId: created.pluginId, intent }))
          )
      }
      const target = works.resolveTargetTx(tx, origin.sessionId, sessionId, input.transfer ? undefined : previous)
      if (
        input.transfer &&
        (!previous ||
          previous.sessionId === sessionId ||
          previous.workspaceId !== target.workspaceId ||
          readAssignmentTx(tx, previous.deliveryId))
      )
        conflict()
      if (
        (existingId &&
          (!previous || input.transfer) &&
          (target.purpose !== 'ordinary' ||
            !selectionIdentity ||
            selectionIdentity.agentId !== target.agentId ||
            selectionIdentity.workspaceId !== target.workspaceId ||
            selectionIdentity.environmentId !== target.environmentId ||
            selectionIdentity.anchorId !== target.anchorId)) ||
        (input.target_session_id && input.target_session_id !== sessionId) ||
        (input.target_agent_id && input.target_agent_id !== target.agentId) ||
        (input.workspace_id && target.workspaceId !== input.workspace_id) ||
        (input.environment && input.environment !== target.environmentId) ||
        !runtimeDriverRegistry.getAgentSessionDriver(target.agentType)
      )
        conflict()

      if (target.purpose === 'ordinary' || (!existingId && input.target_agent_id)) assertSessionModel(tx, target)
      agentWorkspaceService.assertNotDeleting(target.workspaceId)
      assertProjectWorkAllowedTx(tx, target.workspaceId)
      if (input.attachments?.length) assertMaterialReader(sessionId, target.agentId)
      const prior = previous && works.verifyTx(tx, previous, origin.sessionId, previous.sessionId)
      const checkoutIdentity = target.environmentId
        ? agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, target.environmentId, target.workspaceId)
        : undefined
      if (selectionIdentity && selectionIdentity.checkoutIdentity !== checkoutIdentity) conflict()
      if (prior && !input.transfer && prior.envelope.checkoutIdentity !== checkoutIdentity) conflict()
      const anchor = input.transfer ? target.anchorId : (prior?.replyId ?? previous?.deliveryId ?? target.anchorId)
      const rawOverride = findProjectTx(tx, target.workspaceId)?.policyOverride?.permissionMode
      const supportedModes =
        target.agentType in AGENT_RUNTIME_CAPABILITIES
          ? AGENT_RUNTIME_CAPABILITIES[target.agentType as keyof typeof AGENT_RUNTIME_CAPABILITIES].permissionModes
          : undefined
      const permissionModeOverride =
        rawOverride && supportedModes?.some((mode) => mode === rawOverride) ? rawOverride : undefined
      const request = messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: origin.agentId,
        senderSessionId: origin.sessionId,
        senderMessageId: origin.turnRef,
        receiverSessionId: sessionId,
        receiverPurpose: target.purpose,
        checkoutIdentity,
        parentId: anchor,
        ...(permissionModeOverride && { permissionModeOverride }),
        ...coordinatorMaterialPayload(materials)
      })
      const row = works.recordTx(tx, {
        deliveryId: request.id,
        workRef: previous?.workRef ?? randomBytes(12).toString('base64url'),
        revision: (previous?.revision ?? 0) + 1,
        ownerSessionId: origin.sessionId,
        sourceId: origin.sourceRef,
        fingerprint,
        title,
        sessionId,
        agentId: target.agentId,
        workspaceId: target.workspaceId,
        environmentId: target.environmentId,
        parentDeliveryId: parent?.deliveryId
      })
      bindMaterialsTx(tx, request.id, materials)
      return { row, request, seeded }
    })

  const workspaceId = input.workspace_id
  const result =
    input.new_worktree && workspaceId
      ? await checkoutAdmissions.runExclusive(
          digest([origin.sessionId, origin.sourceRef, fingerprint]),
          async (): Promise<ReturnType<typeof accept>> => {
            signal?.throwIfAborted()
            assertAvailable(origin)
            const replay = existing(db.getDb())
            if (replay) return { row: replay }
            if (describeDispatchWork(origin, input).identity !== approved) conflict()
            return application
              .get('AgentSessionRuntimeService')
              .withDispatchWorktree(origin.sessionId, workspaceId, reservedId, accept, signal)
          }
        )
      : accept()
  if (result.request) {
    if (input.new_worktree)
      application
        .get('IpcApiService')
        .broadcast('agent.workspace.environment.changed', { workspaceId: result.row.workspaceId })
    if (result.seeded?.created || result.seeded?.restored) agentService.emitAgentCreated(result.seeded.agent)
    messages.publishDeliveryChanges([result.request])
    publishCoordinatorDelivery('input', result.request)
  }
  return workReceipt(result.row)
}

/** Stop only the original delivery while holding its recipient's topic lock. */
export async function cancelWork(origin: TrustedTurn, deliveryId: string): Promise<void> {
  if (origin.scheduledRun) throw DataApiErrorFactory.notFound('Work')
  assertAvailable(origin)
  const db = application.get('DbService').getDb()
  const work = works.byDeliveryTx(db, deliveryId)
  if (!work || work.ownerSessionId !== origin.sessionId) throw DataApiErrorFactory.notFound('Work')
  const { sessionId } = work
  let stopChildren = false
  await application.get('AiStreamManager').withDispatchLock(buildAgentSessionTopicId(sessionId), async () => {
    const binding = assertAvailable(origin)
    const scope = selectedProjectTx(db, origin)
    if (
      (scope && work.workspaceId !== scope) ||
      work.parentDeliveryId !== null ||
      !works.isPublicTx(db, work) ||
      (binding?.workspaceId &&
        (!pa.isProjectUserInputTx(db, binding, origin.sourceRef) ||
          !pa.isProjectUserInputTx(db, binding, work.sourceId)))
    )
      conflict()
    assertSelectedWork(db, origin, work.workRef, work.revision)
    works.verifyTx(db, work, origin.sessionId, sessionId)
    const request = messages.getSessionMessage(sessionId, deliveryId)
    const delivery = request.delivery
    if (readAssignmentTx(db, deliveryId)) {
      closeCancelledAssignment(origin, work)
      if (readAssignmentTx(db, deliveryId)?.outcome !== 'cancelled') return
      stopChildren = true
      const active = activeAssignmentDeliveryTx(db, work)
      if (active?.turnRef)
        await application.get('AgentSessionRuntimeService').interruptDelivery(sessionId, active.turnRef)
      if (delivery?.status === 'accepted')
        messages.failSessionDelivery(request, {
          code: 'CANCELLED',
          message: 'Project assignment cancelled before start'
        })
      return
    }
    if (delivery?.status === 'accepted') {
      const reply = messages.failSessionDelivery(request, { code: 'CANCELLED', message: 'Work cancelled before start' })
      if (reply) publishCoordinatorDelivery('receipt', reply)
      return
    }
    if (delivery?.status !== 'delivering') return
    if (
      !delivery.turnRef ||
      !(await application.get('AgentSessionRuntimeService').interruptDelivery(sessionId, delivery.turnRef))
    )
      throw DataApiErrorFactory.resourceLocked('Work', work.workRef, 'unconfirmed turn ownership')
  })
  if (!stopChildren) return
  // A parent lock is never held while waiting for a child topic.
  for (const child of currentChildWorkTx(db, deliveryId)) {
    await application.get('AiStreamManager').withDispatchLock(buildAgentSessionTopicId(child.sessionId), async () => {
      if (
        readAssignmentTx(db, deliveryId)?.outcome !== 'cancelled' ||
        works.currentTx(db, child.workRef)?.deliveryId !== child.deliveryId
      )
        return
      const request = messages.getSessionMessage(child.sessionId, child.deliveryId)
      if (request.delivery?.status === 'accepted')
        messages.failSessionDelivery(request, { code: 'CANCELLED', message: 'Project assignment cancelled' })
      if (request.delivery?.status === 'delivering' && request.delivery.turnRef)
        await application.get('AgentSessionRuntimeService').interruptDelivery(child.sessionId, request.delivery.turnRef)
    })
  }
}

/** Send a mid-flight course correction to a live worker delivery while holding its topic lock. */
export async function steerWork(
  origin: TrustedTurn,
  deliveryId: string,
  message: string
): Promise<{ steered: boolean; delivery_id: string; reason?: string }> {
  const trimmed = message.trim()
  if (!trimmed) conflict()
  if (origin.scheduledRun) throw DataApiErrorFactory.notFound('Work')
  assertAvailable(origin)
  const db = application.get('DbService').getDb()
  const work = works.byDeliveryTx(db, deliveryId)
  if (!work || work.ownerSessionId !== origin.sessionId) throw DataApiErrorFactory.notFound('Work')
  const { sessionId } = work
  return application.get('AiStreamManager').withDispatchLock(buildAgentSessionTopicId(sessionId), async () => {
    const binding = assertAvailable(origin)
    const scope = selectedProjectTx(db, origin)
    if (
      (scope && work.workspaceId !== scope) ||
      work.parentDeliveryId !== null ||
      !works.isPublicTx(db, work) ||
      (binding?.workspaceId &&
        (!pa.isProjectUserInputTx(db, binding, origin.sourceRef) ||
          !pa.isProjectUserInputTx(db, binding, work.sourceId)))
    )
      conflict()
    assertSelectedWork(db, origin, work.workRef, work.revision)
    works.verifyTx(db, work, origin.sessionId, sessionId)
    const request = messages.getSessionMessage(sessionId, deliveryId)
    const delivery = request.delivery
    if (delivery?.status !== 'delivering' || !delivery.turnRef) {
      return {
        steered: false,
        delivery_id: deliveryId,
        reason: delivery?.status && delivery.status !== 'delivering' ? delivery.status : 'not-running'
      }
    }
    const result = await application
      .get('AgentSessionRuntimeService')
      .steerDelivery(sessionId, delivery.turnRef, trimmed)
    if (result.steered) {
      try {
        recordProjectRuleProposal({
          workspaceId: work.workspaceId,
          source: 'steer',
          proposedRule: trimmed,
          workRef: work.workRef
        })
      } catch {
        // Proposal capture is best-effort and must not fail a steered turn.
      }
    }
    return {
      steered: result.steered,
      delivery_id: deliveryId,
      ...(result.reason !== undefined && { reason: result.reason })
    }
  })
}

function hasDispatchModel(tx: DbOrTx, type: string, model: string | null | undefined) {
  return type === 'local' || (type === 'pi-durable' ? selectablePiModelTx(tx, model) : isUniqueModelId(model))
}

function assertAgentModel(tx: DbOrTx, agent: { type: string; model?: string | null } | null) {
  if (!agent || !hasDispatchModel(tx, agent.type, agent.model)) throw DataApiErrorFactory.notFound('Agent')
}

function assertSessionModel(tx: DbOrTx, target: ReturnType<typeof works.resolveTargetTx>) {
  const model = target.agentType === 'local' ? null : readSessionModelTx(tx, target.sessionId).model
  if (!hasDispatchModel(tx, target.agentType, model)) throw DataApiErrorFactory.notFound('Session')
}

// Stable IDs also resolve for plans and accepted receipts. Only discovery and new dispatch need a model.
function ordinaryTarget(tx: DbOrTx, origin: TrustedTurn, sessionId: string, scope?: string) {
  const target = works.resolveTargetTx(tx, origin.sessionId, sessionId)
  if (
    target.purpose !== 'ordinary' ||
    (scope && target.workspaceId !== scope) ||
    !runtimeDriverRegistry.getAgentSessionDriver(target.agentType) ||
    application.getExisting('AgentLifecycleService')?.isAssignmentTargetLocked(sessionId)
  )
    throw DataApiErrorFactory.notFound('Session')
  assertProjectWorkAllowedTx(tx, target.workspaceId)
  const checkoutIdentity = target.environmentId
    ? agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, target.environmentId, target.workspaceId)
    : undefined
  return { ...target, checkoutIdentity }
}

function recentTargets(tx: DbOrTx, origin: TrustedTurn, scope?: string) {
  const limit = 20
  const available: { session_id: string; name: string; agent_id: string; workspace_id: string }[] = []
  // Runtime and checkout availability can only be checked after the SQL eligibility filter.
  for (let offset = 0; available.length < limit; offset += limit) {
    const page = works.recentSessionIdsTx(tx, scope, limit, offset)
    for (const { id } of page) {
      try {
        const target = ordinaryTarget(tx, origin, id, scope)
        assertSessionModel(tx, target)
        available.push({
          session_id: id,
          name: target.name,
          agent_id: target.agentId,
          workspace_id: target.workspaceId
        })
        if (available.length === limit) break
      } catch (error) {
        if (!isDataApiError(error)) throw error
      }
    }
    if (page.length < limit) break
  }
  return available
}

function choice(ids: Set<string>, id?: string) {
  if (id !== undefined && !ids.has(id)) throw DataApiErrorFactory.notFound('Work target')
  return id
}

function workIdentity(work: AssistantWorkRow) {
  return {
    work_id: work.workRef,
    revision: work.revision,
    session_id: work.sessionId,
    delivery_id: work.deliveryId,
    created_at: work.createdAt
  }
}

/** IDs locate objects. Only the current source, binding and persisted work authorize their use. */
export function listWorkTargets(origin: TrustedTurn, workId?: string, queryWorkspaceId?: string) {
  const current = new Map<string, AssistantWorkRow>()
  const files = new Map<string, Set<string>>()
  const db = application.get('DbService').getDb()
  const { scheduled, project } = workQueryScopeTx(db, origin, queryWorkspaceId)
  const scope = project?.workspaceId
  const binding = pa.getCoordinatorBindingTx(db, origin.sessionId)
  const asProject = binding?.workspaceId !== undefined
  const projectTurn = asProject ? pa.projectTurnTx(db, origin.sessionId, origin.sourceRef, origin.turnRef) : undefined
  const projectUser = binding && asProject && pa.isProjectUserInputTx(db, binding, origin.sourceRef)
  const interactive =
    !scheduled && (asProject ? projectUser : pa.isCoordinatorUserInput(origin.sessionId, origin.sourceRef, db))
  const privateSource = scheduled
    ? { sourceId: origin.sourceRef }
    : projectTurn && !works.isPublicTx(db, projectTurn.parent)
      ? { sourceId: projectTurn.parent.sourceId, parentDeliveryId: projectTurn.parent.deliveryId }
      : undefined
  const reader = publications.workReaderTx(db)
  const work = works
    .listCurrent(origin.sessionId, db, scope, privateSource, workId)
    .flatMap(({ work, status, delivery }) => {
      if (asProject && !scheduled && work.parentDeliveryId !== (projectTurn?.parent.deliveryId ?? null)) return []
      const assignment = readAssignmentTx(db, work.deliveryId)
      let card: ReturnType<typeof publications.work> | undefined
      let delivered: boolean | undefined
      try {
        if (!privateSource) {
          const currentWork = reader.resolve(work.workRef, scope)
          card = currentWork.card
          if (workId && !work.parentDeliveryId) delivered = currentWork.delivered()
          if (card.revision !== work.revision || card.blocker === 'unavailable') return []
        } else {
          works.verifyTx(db, work, origin.sessionId, work.sessionId)
        }
      } catch (error) {
        if (isDataApiError(error)) return []
        throw error
      }
      current.set(work.workRef, work)
      const results = card?.artifacts.map(({ fileEntryId, name }) => ({
        delivery_id: work.deliveryId,
        file_entry_id: fileEntryId,
        name
      }))
      if (results?.length) files.set(work.deliveryId, new Set(results.map((file) => file.file_entry_id)))
      const receipt = workId ? publications.workReceiptTx(db, work) : undefined
      const progress =
        workId && assignment && !assignment.outcome && !privateSource ? latestProjectProgressTx(db, work) : undefined
      const assignmentStatus = assignment?.outcome ? 'consumed' : status === 'accepted' ? 'accepted' : 'delivering'
      const blocked = card?.status === 'blocked'
      const outcome = assignment ? assignment.outcome : card?.status === 'cancelled' ? 'interrupted' : delivery?.outcome
      return [
        {
          ...workIdentity(work),
          ...(progress && { progress }),
          ...(receipt && {
            receipt: { message_id: receipt.messageId, outcome: receipt.outcome, message: receipt.message, delivered }
          }),
          title: card?.title ?? (scope ? projectWorkTitleTx(db, work) : work.title),
          status: blocked ? 'blocked' : assignment ? assignmentStatus : status,
          outcome: blocked && (!assignment || outcome === 'success') ? null : outcome,
          ...(card?.blocker && { blocker: card.blocker }),
          ...(card?.stalled && { stalled: true }),
          ...(assignment && { project_assignment: true }),
          item: work.item,
          ...(results?.length ? { results } : {})
        }
      ]
    })
  const agents = new Set<string>()
  const workspace = new Set<string>()
  const env = new Set<string>()
  function register(ids: Set<string>, id: string) {
    ids.add(id)
    return id
  }
  const locations = scheduled
    ? { workspaces: project ? [{ id: project.workspaceId, name: project.name }] : [], environments: [] }
    : works.locations()
  const projects = new Map(
    (scheduled ? (project ? [project] : []) : pa.listProjects()).map((item) => [item.workspaceId, item])
  )
  const global = !privateSource && asProject && scope ? pa.getGlobalBindingTx(db, 'empty') : undefined
  const previousWork =
    global && scope
      ? works.listCurrent(global.mainSessionId, db, scope, undefined, workId).flatMap(({ work }) => {
          if (readAssignmentTx(db, work.deliveryId)) return []
          try {
            const card = reader.resolve(work.workRef, scope).card
            return [{ ...workIdentity(work), title: card.title, status: card.status }]
          } catch (error) {
            if (isDataApiError(error)) return []
            throw error
          }
        })
      : undefined
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const visible = {
    ...(project && {
      project: {
        workspace_id: project.workspaceId,
        name: project.name,
        revision: project.revision,
        state: project.state,
        instructions: project.instructions
      }
    }),
    ...(!scheduled && asProject && { assignments: listParentAssignments(origin), previousWork }),
    materials: scheduled
      ? scheduledDispatchAttachmentLabels(db, origin)
      : coordinatorAttachmentLabels(
          messages.getSessionMessage(
            origin.sessionId,
            pa.readProjectHandoffTx(db, origin.sessionId, origin.sourceRef)?.deliveryId ?? origin.sourceRef
          ).data.parts
        ),
    requests: privateSource ? [origin.sourceRef] : (origin.sourceRefs ?? [origin.sourceRef]),
    work,
    agents: interactive
      ? agentService
          .listAgents()
          .agents.filter(
            (a) =>
              runtimeDriverRegistry.getAgentSessionDriver(a.type) && (a.type !== 'local' || a.localRuntime?.enabled)
          )
          .flatMap((a) => {
            // A session with its own model can still name its agent, even if it cannot start a fresh worker.
            agents.add(a.id)
            return hasDispatchModel(db, a.type, a.model) ? [{ agent_id: a.id, name: a.name }] : []
          })
      : [],
    sessions: interactive && workId === undefined ? recentTargets(db, origin, scope) : [],
    workspaces: locations.workspaces
      .filter((w) => !scope || w.id === scope)
      .map((w) => {
        const projectRow = projects.get(w.id)
        const activeTurns = runtime?.activeWorkspaceTurnCounts?.(w.id)
        return {
          workspace_id: register(workspace, w.id),
          name: w.name,
          ...(projectRow && {
            project: projectRow.state,
            has_instructions: Boolean(projectRow.instructions.trim())
          }),
          ...(activeTurns && activeTurns.ordinary + activeTurns.worker > 0 && { active_turns: activeTurns }),
          environments: interactive
            ? locations.environments
                .filter((e) => e.workspaceId === w.id)
                .map((e) => ({ environment_id: register(env, e.id), name: e.name }))
            : []
        }
      })
      .sort((a, b) => Number(b.project === 'active') - Number(a.project === 'active'))
  }
  if (workId !== undefined && !work.length && !previousWork?.length) throw DataApiErrorFactory.notFound('Work')
  return {
    visible,
    work: (id?: string, expectedRevision?: number) => {
      if (id === undefined) return
      const selected = current.get(id)
      if (!selected) throw DataApiErrorFactory.notFound('Work')
      if (expectedRevision !== undefined && selected.revision !== expectedRevision) conflict()
      return selected
    },
    delivery: (id?: string) => {
      if (id === undefined) return
      const original = works.byDeliveryTx(db, id)
      const selected = original && current.get(original.workRef)
      if (
        !original ||
        !selected ||
        original.ownerSessionId !== origin.sessionId ||
        original.parentDeliveryId !== selected.parentDeliveryId
      )
        throw DataApiErrorFactory.notFound('Work')
      if (original.deliveryId !== selected.deliveryId) {
        // A retry still names the pre-edit delivery. Dispatch checks the exact fingerprint and holder.
        const replay = works.byRevisionTx(db, original.workRef, original.revision + 1)
        if (
          !replay ||
          replay.sourceId !== origin.sourceRef ||
          replay.ownerSessionId !== origin.sessionId ||
          replay.parentDeliveryId !== selected.parentDeliveryId
        )
          conflict()
      }
      return original
    },
    file: ({ delivery_id, file_entry_id }: { delivery_id: string; file_entry_id: string }) => {
      if (!files.get(delivery_id)?.has(file_entry_id)) throw DataApiErrorFactory.notFound('Work file')
      return delivery_id
    },
    agent: (id?: string) => choice(agents, id),
    session: (id?: string) => {
      if (id === undefined) return
      if (!interactive) throw DataApiErrorFactory.notFound('Session')
      assertCoordinatorTurn(origin, { interactiveOnly: true })
      return ordinaryTarget(db, origin, id, selectedProjectTx(db, origin)).sessionId
    },
    workspace: (id?: string) => choice(workspace, id),
    environment: (id?: string) => choice(env, id)
  }
}
