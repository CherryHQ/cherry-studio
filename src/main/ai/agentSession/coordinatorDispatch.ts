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
import {
  activeAssignmentDeliveryTx,
  currentChildWorkTx,
  MAX_WORK_ITEMS,
  readAssignmentTx,
  readJointWorkTx
} from '@data/services/assistantAssignments'
import { projectWorkTitleTx } from '@data/services/assistantMaterials'
import { assertProjectWorkAllowedTx, findProjectTx, readProjectTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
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
  scheduledDispatchAttachmentLabels
} from '@main/ai/messages/coordinatorAttachments'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'
import { KeyedMutex } from '@shared/utils/async'

import { assertMaterialReader } from './coordinatorMaterialAccess'
import { selectedProjectTx } from './coordinatorProjects'
import { closeCancelledAssignment, listParentAssignments } from './coordinatorReply'
import {
  assertCoordinatorTurn,
  assertScheduledDispatchTx,
  coordinatorInputRef,
  coordinatorRef,
  readScheduledCoordinateTx,
  type TrustedTurn
} from './paAccess'

export type WorkInput = {
  message: string
  attachments?: readonly string[]
  source_excerpts?: readonly string[]
  title?: string
  item?: number
  group?: { items: string[] }
  transfer?: boolean
  target_agent_id?: string
  target_session_id?: string
  workspace_id?: string
  environment?: string
  new_worktree?: boolean
  workRef?: string
  expectedRevision?: number
}

export type WorkReceipt = Pick<AssistantWorkRow, 'workRef' | 'revision' | 'sessionId' | 'deliveryId'>

export function digest(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

function receipt({ workRef, revision, sessionId, deliveryId }: AssistantWorkRow): WorkReceipt {
  return { workRef, revision, sessionId, deliveryId }
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the work and retry the intended revision.', 'Work')
}

function assertAvailable(origin: TrustedTurn) {
  const project = pa.getCoordinatorBinding(origin.sessionId)?.workspaceId
  assertCoordinatorTurn(origin, { interactiveOnly: !project && !origin.scheduledRun })
  if (project) assertProjectWorkAllowedTx(application.get('DbService').getDb(), project)
  if (
    application.get('AgentSessionDeliveryService').isWriteQuiesced ||
    application.get('AiStreamManager').isWriteQuiesced
  )
    throw DataApiErrorFactory.resourceLocked('Coordinator', origin.sessionId, 'paused delivery')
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
    const { plan } = assertScheduledDispatchTx(tx, origin)
    if (
      input.target_agent_id !== undefined ||
      input.target_session_id !== undefined ||
      input.workRef !== undefined ||
      input.expectedRevision !== undefined ||
      input.environment !== undefined ||
      input.transfer !== undefined ||
      input.new_worktree !== undefined ||
      (input.workspace_id !== undefined && input.workspace_id !== plan.workspaceId)
    )
      conflict()
    return { ...input, workspace_id: plan.workspaceId }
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
  if (!scope) return input
  if (input.workRef && !parent && works.currentTx(tx, input.workRef)?.parentDeliveryId) conflict()
  if (input.workspace_id && input.workspace_id !== scope) conflict()
  return { ...input, workspace_id: scope }
}

function dispatchIntent(origin: TrustedTurn, input: WorkInput) {
  const item = input.item ?? 1
  const title = (input.title ?? input.message.slice(0, 140)).trim()
  const message = input.message.trim()
  if (
    !message ||
    !title ||
    title.length > 140 ||
    !Number.isSafeInteger(item) ||
    item < 1 ||
    item > MAX_WORK_ITEMS ||
    (input.transfer && (!input.workRef || !input.target_session_id)) ||
    (input.new_worktree && (!input.workspace_id || input.workRef || input.environment || input.target_session_id)) ||
    (input.workRef === undefined) !== (input.expectedRevision === undefined) ||
    (input.environment && !input.workspace_id && !input.workRef && !input.target_session_id)
  )
    conflict()
  const fingerprint = digest([
    message,
    title,
    input.target_agent_id,
    input.target_session_id,
    input.workspace_id,
    input.environment,
    input.workRef,
    input.expectedRevision,
    input.attachments ?? [],
    input.source_excerpts ?? [],
    ...(input.group || input.transfer ? [input.group?.items, input.transfer] : []),
    ...(input.new_worktree ? ['new-worktree'] : [])
  ])
  function existing(tx: DbOrTx) {
    const parentId = input.workRef ? undefined : projectHandoffTx(tx, origin)?.deliveryId
    const row = works.findIntentTx(tx, origin.sessionId, origin.sourceRef, item, parentId)
    if (!row) return undefined
    if (row.fingerprint !== fingerprint) conflict()
    works.verifyTx(tx, row, origin.sessionId, row.sessionId, false)
    return row
  }
  return { item, title, message, fingerprint, existing }
}

/** Read the exact recipient and selected material using the original native input's authority. */
export function describeDispatchWork(origin: TrustedTurn, requested: WorkInput) {
  assertAvailable(origin)
  const tx = application.get('DbService').getDb()
  const input = scopedInput(tx, origin, requested)
  const accepted = dispatchIntent(origin, input).existing(tx)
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
    (!target?.grantId ||
      prior?.workspaceId !== target.workspaceId ||
      prior.sessionId === sessionId ||
      readAssignmentTx(tx, prior.deliveryId))
  )
    conflict()
  if (
    (!prior && sessionId && !target?.grantId) ||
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
  if (destination) assertProjectWorkAllowedTx(tx, destination)
  const agentId = target?.agentId ?? input.target_agent_id
  if (agentId && isCoordinatorAgentTx(tx, agentId)) conflict()
  const agent = agentId
    ? agentService.getAgent(agentId)
    : agentService.findBuiltinAgentByRoleTx(tx, BUILTIN_AGENT_ROLE.ASSISTANT)
  if ((agentId && !agent) || (agent && !runtimeDriverRegistry.getAgentSessionDriver(agent.type))) conflict()
  const workspace = input.workspace_id && !sessionId ? agentWorkspaceService.getById(input.workspace_id) : undefined
  const environment =
    input.environment && !sessionId ? agentWorkspaceEnvironmentService.getById(input.environment) : undefined
  if (environment && (environment.releasedAt || environment.workspaceId !== workspace?.id)) conflict()
  const environmentId = environment?.id ?? target?.environmentId
  const session = sessionId && sessions.getById(sessionId)
  const scopedTarget =
    input.target_session_id ||
    input.target_agent_id ||
    input.workspace_id ||
    prior?.grantId ||
    (prior && !works.isDefaultPrivateTargetTx(tx, prior))
  const hasFiles =
    !origin.scheduledRun &&
    messages.getSessionMessage(origin.sessionId, origin.sourceRef).data.parts?.some((part) => part.type === 'file')
  const material =
    origin.scheduledRun || scopedTarget || input.attachments?.length || input.source_excerpts?.length || hasFiles
      ? describeSelectedMaterials(origin, {
          attachments: input.attachments,
          source_excerpts: input.source_excerpts?.length ? input.source_excerpts : [input.message.trim()]
        })
      : undefined
  const preview: Extract<PersonalAssistantApprovalPreview, { kind: 'dispatch-work' }> = {
    kind: 'dispatch-work',
    effect: input.new_worktree
      ? 'new-worktree'
      : input.transfer
        ? 'transfer'
        : prior
          ? 'revise'
          : target
            ? 'linked-conversation'
            : 'create',
    scope:
      target?.purpose === 'ordinary'
        ? 'linked'
        : workspace || environment || (session && session.workspace.type !== 'system')
          ? 'workspace'
          : 'private',
    agentName: agent?.name ?? 'Cherry Assistant',
    ...(input.target_agent_id && { agentLabel: input.target_agent_id.slice(-8) }),
    workTitle: prior?.title ?? (input.title ?? input.message.slice(0, 140)).trim(),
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
    excerpts: material?.excerpts ?? [],
    attachments: material?.attachments ?? []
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
      input,
      prior?.deliveryId,
      target?.sessionId,
      target?.grantId,
      target?.anchorId,
      agent?.id,
      workspace?.id,
      environment?.id,
      material?.materialIdentity,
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
  const { item, title, message, fingerprint, existing } = dispatchIntent(origin, input)
  const accepted = existing(db.getDb())
  if (accepted) return receipt(accepted)
  const priorWork = input.workRef
    ? currentWork(db.getDb(), origin.sessionId, input.workRef, input.expectedRevision)
    : undefined
  const scopedTarget =
    input.target_session_id ||
    input.target_agent_id ||
    input.workspace_id ||
    priorWork?.grantId ||
    (priorWork && !works.isDefaultPrivateTargetTx(db.getDb(), priorWork))
  const selected =
    origin.scheduledRun ||
    scopedTarget ||
    input.attachments?.length ||
    input.source_excerpts?.length ||
    messages.getSessionMessage(origin.sessionId, origin.sourceRef).data.parts?.some((part) => part.type === 'file')
  const linked = input.target_session_id
    ? works.linkedTx(db.getDb(), origin.sessionId, input.target_session_id)
    : undefined
  const materials = selected
    ? await prepareMaterials(origin, {
        attachments: input.attachments,
        source_excerpts: input.source_excerpts?.length ? input.source_excerpts : [message]
      })
    : []
  signal?.throwIfAborted()
  const payload = materials.length ? coordinatorMaterialPayload(materials) : { content: message }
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
        const fallbackModel =
          !input.target_agent_id && !agentService.getAgent(agentId)?.model
            ? (sessions.getById(origin.sessionId).model ?? agentService.getAgent(origin.agentId)?.model)
            : undefined
        sessions.createTx(
          tx,
          sessionId,
          {
            agentId,
            name: materials.length ? '' : title,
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
        (existingId && (!previous || input.transfer) && (!target.grantId || linked?.grantId !== target.grantId)) ||
        (input.target_session_id && input.target_session_id !== sessionId) ||
        (input.target_agent_id && input.target_agent_id !== target.agentId) ||
        (input.workspace_id && target.workspaceId !== input.workspace_id) ||
        (input.environment && input.environment !== target.environmentId) ||
        !runtimeDriverRegistry.getAgentSessionDriver(target.agentType)
      )
        conflict()

      assertProjectWorkAllowedTx(tx, target.workspaceId)
      if (input.attachments?.length) assertMaterialReader(sessionId, target.agentId)
      const prior = previous && works.verifyTx(tx, previous, origin.sessionId, previous.sessionId)
      const checkoutIdentity = target.environmentId
        ? agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, target.environmentId, target.workspaceId)
        : undefined
      if (prior && !input.transfer && prior.envelope.checkoutIdentity !== checkoutIdentity) conflict()
      const anchor = input.transfer ? target.anchorId : (prior?.replyId ?? previous?.deliveryId ?? target.anchorId)
      const request = messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: origin.agentId,
        senderSessionId: origin.sessionId,
        senderMessageId: origin.turnRef,
        receiverSessionId: sessionId,
        receiverPurpose: target.purpose,
        checkoutIdentity,
        parentId: anchor,
        ...payload
      })
      const row = works.recordTx(tx, {
        deliveryId: request.id,
        workRef: previous?.workRef ?? randomBytes(12).toString('base64url'),
        revision: (previous?.revision ?? 0) + 1,
        ownerSessionId: origin.sessionId,
        sourceId: origin.sourceRef,
        item,
        fingerprint,
        title,
        sessionId,
        agentId: target.agentId,
        workspaceId: target.workspaceId,
        environmentId: target.environmentId,
        grantId: target.grantId,
        parentDeliveryId: parent?.deliveryId,
        jointItems: input.group?.items
      })
      if (materials.length) bindMaterialsTx(tx, request.id, materials)
      return { row, request, seeded }
    })

  const workspaceId = input.workspace_id
  const result =
    input.new_worktree && workspaceId
      ? await checkoutAdmissions.runExclusive(
          digest([origin.sessionId, origin.sourceRef, item]),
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
    application.get('AgentSessionDeliveryService').kick(result.row.sessionId)
  }
  return receipt(result.row)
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
    assertAvailable(origin)
    if (work.parentDeliveryId !== (projectHandoffTx(db, origin)?.deliveryId ?? null)) conflict()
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
      if (reply) application.get('AgentSessionDeliveryService').kick(reply.sessionId)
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

function resolve<T>(entries: Map<string, T>, ref?: string) {
  if (ref === undefined) return undefined
  const entry = entries.get(ref)
  if (entry === undefined) throw DataApiErrorFactory.notFound('Current work reference')
  return entry
}

/** References expire with this input and revision. They only select an entry, never authorize a write. */
export function listWorkTargets(origin: TrustedTurn) {
  assertCoordinatorTurn(origin)
  const key = (type: string, ...parts: unknown[]) => coordinatorRef(type, origin.sessionId, origin.sourceRef, ...parts)
  const current = new Map<string, AssistantWorkRow>()
  const files = new Map<string, { deliveryId: string; fileEntryId: string }>()
  const db = application.get('DbService').getDb()
  const scheduled = origin.scheduledRun ? readScheduledCoordinateTx(db, origin) : undefined
  const scope = scheduled ? scheduled.plan.workspaceId : selectedProjectTx(db, origin)
  const project = scope ? readProjectTx(db, scope).scope : undefined
  const binding = pa.getCoordinatorBindingTx(db, origin.sessionId)
  const asProject = binding?.workspaceId !== undefined
  const projectTurn = asProject ? pa.projectTurnTx(db, origin.sessionId, origin.sourceRef, origin.turnRef) : undefined
  const projectUser = binding && asProject && pa.isProjectUserInputTx(db, binding, origin.sourceRef)
  const privateSource = scheduled
    ? { sourceId: origin.sourceRef }
    : projectTurn && !works.isPublicTx(db, projectTurn.parent)
      ? { sourceId: projectTurn.parent.sourceId, parentDeliveryId: projectTurn.parent.deliveryId }
      : undefined
  const work = works.listCurrent(origin.sessionId, db, scope, privateSource).flatMap(({ work, status, delivery }) => {
    if (asProject && !scheduled && work.parentDeliveryId !== (projectTurn?.parent.deliveryId ?? null)) return []
    const assignment = readAssignmentTx(db, work.deliveryId)
    let card: ReturnType<typeof publications.work> | undefined
    try {
      if (!privateSource && (assignment || (status === 'consumed' && delivery?.outcome === 'success'))) {
        card = publications.work(work.workRef, scope)
        if (card.revision !== work.revision || card.blocker === 'unavailable') return []
      } else {
        works.verifyTx(db, work, origin.sessionId, work.sessionId)
      }
    } catch (error) {
      if (isDataApiError(error)) return []
      throw error
    }
    const ref = key('w', work.workRef, work.revision)
    const joint = readJointWorkTx(db, work.deliveryId)
    current.set(ref, work)
    const results = card?.artifacts.map(({ fileEntryId, name }) => {
      const ref = key('r', work.workRef, work.revision, fileEntryId)
      files.set(ref, { deliveryId: work.deliveryId, fileEntryId })
      return { ref, name }
    })
    const assignmentStatus = assignment?.outcome ? 'consumed' : status === 'accepted' ? 'accepted' : 'delivering'
    return [
      {
        ref,
        title: card?.title ?? (scope ? projectWorkTitleTx(db, work) : work.title),
        status: assignment ? (card?.status === 'blocked' ? 'blocked' : assignmentStatus) : status,
        outcome: assignment ? assignment.outcome : delivery?.outcome,
        ...(assignment && card?.blocker && { blocker: card.blocker }),
        ...(assignment && { projectAssignment: true }),
        ...(joint && { joint: { ready: joint.ready, missing: joint.missing } }),
        ...(results?.length ? { results } : {})
      }
    ]
  })
  const agents = new Map<string, string>()
  const linked = new Map<string, string>()
  const workspace = new Map<string, string>()
  const env = new Map<string, string>()
  function choice(map: Map<string, string>, kind: string, row: { id: string; name: string }, version?: string) {
    const ref = key(kind, row.id, version)
    map.set(ref, row.id)
    return { ref, name: row.name }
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
      ? works.listCurrent(global.mainSessionId, db, scope).flatMap(({ work }) => {
          if (readAssignmentTx(db, work.deliveryId)) return []
          try {
            const card = publications.work(work.workRef, scope)
            return [{ title: card.title, status: card.status }]
          } catch (error) {
            if (isDataApiError(error)) return []
            throw error
          }
        })
      : undefined
  const visible = {
    ...(project && {
      project: {
        ref: key('p', scope, undefined),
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
    requests: (privateSource ? [origin.sourceRef] : (origin.sourceRefs ?? [origin.sourceRef])).map((id) =>
      coordinatorInputRef(origin.sessionId, id)
    ),
    work,
    agents:
      scheduled || (asProject && !projectUser)
        ? []
        : agentService
            .listAgents()
            .agents.filter(
              (a) =>
                runtimeDriverRegistry.getAgentSessionDriver(a.type) && (a.type !== 'local' || a.localRuntime?.enabled)
            )
            .map((a) => choice(agents, 'a', a)),
    sessions:
      scheduled || (asProject && !projectUser)
        ? []
        : works
            .listLinked(origin.sessionId)
            .filter((s) => !scope || s.workspaceId === scope)
            .map((s) => choice(linked, 's', s, s.grantId)),
    workspaces: locations.workspaces
      .filter((w) => !scope || w.id === scope)
      .map((w) => ({
        ...choice(workspace, 'p', w),
        ...(projects.has(w.id) && { project: projects.get(w.id)!.state }),
        environments:
          scheduled || (asProject && !projectUser)
            ? []
            : locations.environments.filter((e) => e.workspaceId === w.id).map((e) => choice(env, 'e', e))
      }))
  }
  return {
    visible,
    work: (ref?: string, item?: number) => {
      if (!privateSource && ref && item && !current.has(ref)) {
        const replay = works.findIntentTx(db, origin.sessionId, origin.sourceRef, item)
        if (replay && replay.revision > 1 && key('w', replay.workRef, replay.revision - 1) === ref)
          return { ...replay, revision: replay.revision - 1 }
      }
      return resolve(current, ref)
    },
    file: (ref: string, work: AssistantWorkRow) => {
      const file = files.get(ref)
      if (!file) throw DataApiErrorFactory.notFound('Work file')
      if (file.deliveryId !== work.deliveryId) {
        const joint = readJointWorkTx(db, work.deliveryId)
        if (!joint?.ready || !joint.members.some((member) => member.deliveryId === file.deliveryId))
          throw DataApiErrorFactory.notFound('Work file')
      }
      return file.fileEntryId
    },
    agent: (ref?: string) => resolve(agents, ref),
    session: (ref?: string) => resolve(linked, ref),
    workspace: (ref?: string) => resolve(workspace, ref),
    environment: (ref?: string) => resolve(env, ref),
    referenceFor: (workRef: string) => Array.from(current).find(([, row]) => row.workRef === workRef)?.[0]
  }
}
