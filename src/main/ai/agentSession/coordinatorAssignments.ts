import { randomBytes } from 'node:crypto'

import { application } from '@application'
import { assistantAssignmentTable as assignments, type AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { MAX_WORK_ITEMS, readAssignmentTx } from '@data/services/assistantAssignments'
import { readMaterialSourcePartsTx } from '@data/services/assistantMaterials'
import { assertProjectWorkAllowedTx, readProjectTx } from '@data/services/assistantProjects'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import {
  bindMaterialsTx,
  coordinatorMaterialPayload,
  describeSelectedMaterials,
  prepareMaterials
} from '@main/ai/messages/coordinatorAttachments'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'

import {
  assertSelectedWork,
  digest,
  directoryIdentity,
  dispatchWork,
  type WorkInput,
  type WorkReceipt
} from './coordinatorDispatch'
import { assertMaterialReader } from './coordinatorMaterialAccess'
import { selectedProjectTx } from './coordinatorProjects'
import { assertCoordinatorTurn, assertScheduledDispatchTx, type TrustedTurn } from './paAccess'

export { readJointWorkTx } from '@data/services/assistantAssignments'

export type CoordinateProjectInput = Pick<
  WorkInput,
  'message' | 'attachments' | 'source_excerpts' | 'title' | 'item' | 'group' | 'workRef' | 'expectedRevision'
> & {
  project: string
  acceptance: string
}
export type AssignmentReceipt = { assignmentRef: string; revision: number; deliveryId: string }

// An overdue assignment becomes reviewable. This never authorizes an automatic repeat.
const REVIEW_AFTER_MS = 24 * 60 * 60 * 1000

function receipt({ workRef, revision, deliveryId }: AssistantWorkRow): AssignmentReceipt {
  return { assignmentRef: workRef, revision, deliveryId }
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the assignment and its original project.', 'Project assignment')
}

export function assertProjectActive(tx: DbOrTx, workspaceId: string, expectedRevision: number) {
  const project = readProjectTx(tx, workspaceId)
  assertProjectWorkAllowedTx(tx, workspaceId)
  if (project.revision !== expectedRevision) conflict()
  return project
}

function intent(origin: TrustedTurn, input: CoordinateProjectInput) {
  const { project, workRef, expectedRevision } = input
  const item = input.item ?? 1
  const title = (input.title ?? input.message.slice(0, 140)).trim()
  const message = input.message.trim()
  const acceptance = input.acceptance.trim()
  if (
    !project ||
    !message ||
    !title ||
    title.length > 140 ||
    !acceptance ||
    !Number.isSafeInteger(item) ||
    item < 1 ||
    item > MAX_WORK_ITEMS ||
    (workRef === undefined) !== (expectedRevision === undefined)
  )
    conflict()
  const selection = {
    source_excerpts: [...new Set([...(input.source_excerpts?.length ? input.source_excerpts : [message]), acceptance])],
    attachments: input.attachments
  }
  const fingerprint = digest([
    'coordinate_project',
    project,
    message,
    title,
    acceptance,
    workRef,
    expectedRevision,
    selection,
    input.group?.items
  ])
  function assertScope(tx: DbOrTx) {
    if (pa.getGlobalBindingTx(tx)?.mainSessionId !== origin.sessionId) conflict()
    if (origin.scheduledRun) {
      const { plan } = assertScheduledDispatchTx(tx, origin)
      if (plan.workspaceId !== project || workRef !== undefined || expectedRevision !== undefined) conflict()
      return
    }
    const scope = selectedProjectTx(tx, origin)
    if (scope && scope !== project) conflict()
  }
  function existing(tx: DbOrTx) {
    if (origin.scheduledRun) assertScope(tx)
    const row = works.findIntentTx(tx, origin.sessionId, origin.sourceRef, item)
    if (!row) return
    if (row.fingerprint !== fingerprint || !readAssignmentTx(tx, row.deliveryId)) conflict()
    works.verifyTx(tx, row, origin.sessionId, row.sessionId, false)
    return row
  }
  function check(tx: DbOrTx) {
    assertScope(tx)
    assertProjectWorkAllowedTx(tx, project)
    assertSelectedWork(tx, origin, workRef, expectedRevision)
    const prior = workRef ? works.currentTx(tx, workRef) : undefined
    if (workRef) {
      if (
        !prior ||
        prior.workspaceId !== project ||
        prior.revision !== expectedRevision ||
        !readAssignmentTx(tx, prior.deliveryId)
      )
        conflict()
      works.verifyTx(tx, prior, origin.sessionId, prior.sessionId)
    }
    return { prior, record: readProjectTx(tx, project) }
  }
  return { existing, check, selection, item, title, fingerprint, acceptance }
}

function assertAvailable(origin: TrustedTurn) {
  assertCoordinatorTurn(origin, { interactiveOnly: !origin.scheduledRun })
  if (
    application.get('AgentSessionDeliveryService').isWriteQuiesced ||
    application.get('AiStreamManager').isWriteQuiesced
  )
    conflict()
}

export function describeProjectAssignment(origin: TrustedTurn, input: CoordinateProjectInput) {
  assertAvailable(origin)
  const tx = application.get('DbService').getDb()
  const entry = intent(origin, input)
  const accepted = entry.existing(tx)
  if (accepted)
    return {
      preview: { kind: 'work-receipt' as const },
      identity: digest(['work-receipt', origin.turnRef, accepted.deliveryId, accepted.fingerprint])
    }
  const { prior, record } = entry.check(tx)
  const material = describeSelectedMaterials(origin, entry.selection)
  const workspace = workspaces.getById(record.workspaceId)
  const preview: Extract<PersonalAssistantApprovalPreview, { kind: 'dispatch-work' }> = {
    kind: 'dispatch-work',
    effect: 'coordinate-project',
    scope: 'workspace',
    agentName: record.scope.name,
    workTitle: entry.title,
    ...(prior && { revision: prior.revision, workRef: prior.workRef }),
    workingDirectory: workspace.path,
    excerpts: material.excerpts,
    attachments: material.attachments
  }
  return {
    preview,
    identity: digest([
      preview,
      directoryIdentity(workspace.path),
      entry.fingerprint,
      entry.item,
      origin.sourceRef,
      origin.turnRef,
      record.revision,
      record.mainSessionId,
      record.agentId,
      material.materialIdentity
    ])
  }
}

/** A none delivery starts the project. Its transport can settle long before its final report. */
export async function coordinateProject(
  origin: TrustedTurn,
  input: CoordinateProjectInput,
  signal?: AbortSignal,
  approvedIdentity?: string
): Promise<AssignmentReceipt> {
  assertAvailable(origin)
  signal?.throwIfAborted()
  const db = application.get('DbService')
  const entry = intent(origin, input)
  const accepted = entry.existing(db.getDb())
  if (accepted) return receipt(accepted)
  const initial = entry.check(db.getDb()).record
  const materials = await prepareMaterials(origin, entry.selection)
  signal?.throwIfAborted()
  assertAvailable(origin)
  const duplicate = entry.existing(db.getDb())
  if (duplicate) return receipt(duplicate)
  if (approvedIdentity && describeProjectAssignment(origin, input).identity !== approvedIdentity) conflict()
  assertProjectActive(db.getDb(), input.project, initial.revision)
  const binding = pa.ensureProjectCoordinator(input.project)
  const result = db.withWriteTx((tx) => {
    assertAvailable(origin)
    const replay = entry.existing(tx)
    if (replay) return { row: replay }
    const { prior, record } = entry.check(tx)
    const { agentId, mainSessionId } = binding
    if (
      record.revision !== initial.revision ||
      record.mainSessionId !== mainSessionId ||
      record.agentId !== agentId ||
      record.scope.binding !== 'bound'
    )
      conflict()
    if (application.getExisting('AgentLifecycleService')?.isAssignmentTargetLocked(mainSessionId)) conflict()
    if (input.attachments?.length) assertMaterialReader(mainSessionId, agentId)
    const request = messages.acceptCoordinatorNoticeTx(tx, {
      senderAgentId: origin.agentId,
      senderSessionId: origin.sessionId,
      senderMessageId: origin.turnRef,
      receiverSessionId: mainSessionId,
      ...coordinatorMaterialPayload(materials)
    })
    const row = works.recordTx(tx, {
      deliveryId: request.id,
      workRef: prior?.workRef ?? randomBytes(12).toString('base64url'),
      revision: (prior?.revision ?? 0) + 1,
      ownerSessionId: origin.sessionId,
      sourceId: origin.sourceRef,
      item: entry.item,
      fingerprint: entry.fingerprint,
      title: entry.title,
      sessionId: mainSessionId,
      agentId,
      workspaceId: record.workspaceId,
      jointItems: input.group?.items
    })
    tx.insert(assignments)
      .values({
        deliveryId: request.id,
        acceptance: entry.acceptance,
        projectRevision: record.revision,
        replyAnchor: origin.turnRef,
        deadlineAt: Date.now() + REVIEW_AFTER_MS
      })
      .run()
    bindMaterialsTx(tx, request.id, materials)
    return { row, request }
  })
  if (result.request) {
    messages.publishDeliveryChanges([result.request])
    application.get('AgentSessionDeliveryService').kick(result.row.sessionId)
  }
  return receipt(result.row)
}

/** Only the newly authorized input goes to the explicit recipient. Never copy the previous thread. */
export async function transferWork(
  origin: TrustedTurn,
  workRef: string,
  expectedRevision: number,
  targetSessionId: string
): Promise<WorkReceipt> {
  if (origin.scheduledRun) conflict()
  assertAvailable(origin)
  const tx = application.get('DbService').getDb()
  const excerpts = readMaterialSourcePartsTx(tx, origin).flatMap((part) =>
    part.type === 'text' && part.text.trim() ? [part.text.trim()] : []
  )
  if (!excerpts.length) conflict()
  return dispatchWork(origin, {
    workRef,
    expectedRevision,
    target_session_id: targetSessionId,
    message: excerpts[0],
    source_excerpts: excerpts,
    transfer: true
  })
}
