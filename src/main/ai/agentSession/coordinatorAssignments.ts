import { randomBytes } from 'node:crypto'

import { application } from '@application'
import { assistantAssignmentTable as assignments } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { readAssignmentTx } from '@data/services/assistantAssignments'
import { assertProjectWorkAllowedTx, findProjectTx, readProjectTx } from '@data/services/assistantProjects'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import {
  bindMaterialsTx,
  coordinatorMaterialPayload,
  describeSelectedMaterials,
  prepareMaterials,
  releasePreparedMaterials,
  resolveMaterialSelections
} from '@main/ai/messages/coordinatorAttachments'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'

import {
  assertSelectedWork,
  digest,
  directoryIdentity,
  workReceipt,
  type WorkInput,
  type WorkReceipt
} from './coordinatorDispatch'
import { publishCoordinatorDelivery } from './coordinatorEvents'
import { assertMaterialReader } from './coordinatorMaterialAccess'
import { selectedProjectTx } from './coordinatorProjects'
import { assertCoordinatorTurn, assertScheduledDispatchTx, type TrustedTurn } from './paAccess'

export type CoordinateProjectInput = Pick<WorkInput, 'attachments' | 'title' | 'workRef' | 'expectedRevision'> & {
  project: string
  message?: string
  acceptance: string
}

// An overdue assignment becomes reviewable. This never authorizes an automatic repeat.
const REVIEW_AFTER_MS = 24 * 60 * 60 * 1000

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the assignment and its original project.', 'Project assignment')
}

function intent(origin: TrustedTurn, input: CoordinateProjectInput) {
  const { project, workRef, expectedRevision } = input
  const message = input.message?.trim()
  const acceptance = input.acceptance.trim()
  const title = (input.title ?? (message ?? acceptance).slice(0, 140)).trim()
  if (
    !project ||
    message === '' ||
    !title ||
    title.length > 140 ||
    !acceptance ||
    (workRef === undefined) !== (expectedRevision === undefined)
  )
    conflict()
  const selection = { message, acceptance, attachments: resolveMaterialSelections(origin, input.attachments) }
  // Keep the trailing null in fingerprints of previously accepted project assignments.
  const fingerprint = digest(['coordinate_project', project, title, workRef, expectedRevision, selection, null])
  function assertScope(tx: DbOrTx) {
    if (pa.getGlobalBindingTx(tx)?.mainSessionId !== origin.sessionId) conflict()
    if (origin.scheduledRun) {
      const { plan } = assertScheduledDispatchTx(tx, origin)
      if (plan.workspaceId !== project || workRef !== undefined || expectedRevision !== undefined) conflict()
      return
    }
    const scope = selectedProjectTx(tx, origin)
    if (scope && scope !== project) conflict()
    return scope
  }
  function existing(tx: DbOrTx) {
    assertScope(tx)
    const row = works.findIntentTx(tx, origin.sessionId, origin.sourceRef, fingerprint)
    if (!row) return
    if (!readAssignmentTx(tx, row.deliveryId)) conflict()
    works.verifyTx(tx, row, origin.sessionId, row.sessionId, false)
    return row
  }
  function check(tx: DbOrTx) {
    const selected = assertScope(tx)
    assertProjectWorkAllowedTx(tx, project)
    assertSelectedWork(tx, origin, workRef, expectedRevision)
    const prior = workRef ? works.currentTx(tx, workRef) : undefined
    if (workRef) {
      if (
        !prior ||
        prior.workspaceId !== project ||
        !works.isPublicTx(tx, prior) ||
        prior.revision !== expectedRevision ||
        !readAssignmentTx(tx, prior.deliveryId)
      )
        conflict()
      works.verifyTx(tx, prior, origin.sessionId, prior.sessionId)
    }
    workspaces.assertNotDeleting(project)
    const workspace = workspaces.getByIdTx(tx, project)
    const record = findProjectTx(tx, project)
    if (!record && (prior || origin.scheduledRun || selected)) conflict()
    return { prior, record, workspace }
  }
  return { existing, check, selection, title, fingerprint, acceptance }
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
  const { prior, record, workspace } = entry.check(tx)
  const material = describeSelectedMaterials(origin, entry.selection)
  const preview: Extract<PersonalAssistantApprovalPreview, { kind: 'dispatch-work' }> = {
    kind: 'dispatch-work',
    effect: 'coordinate-project',
    scope: 'workspace',
    agentName: workspace.name,
    workTitle: entry.title,
    ...(prior && { revision: prior.revision, workRef: prior.workRef }),
    workingDirectory: workspace.path,
    instructions: material.instructions,
    attachments: material.attachments
  }
  return {
    preview,
    identity: digest([
      preview,
      directoryIdentity(workspace.path),
      entry.fingerprint,
      origin.sourceRef,
      origin.turnRef,
      record?.revision,
      record?.mainSessionId,
      record?.agentId,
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
): Promise<WorkReceipt> {
  assertAvailable(origin)
  signal?.throwIfAborted()
  const db = application.get('DbService')
  const entry = intent(origin, input)
  const accepted = entry.existing(db.getDb())
  if (accepted) return workReceipt(accepted)
  const initial = entry.check(db.getDb()).record
  const materials = await prepareMaterials(origin, entry.selection)
  try {
    signal?.throwIfAborted()
    assertAvailable(origin)
    const duplicate = entry.existing(db.getDb())
    if (duplicate) return workReceipt(duplicate)
    if (approvedIdentity && describeProjectAssignment(origin, input).identity !== approvedIdentity) conflict()
    const result = db.withWriteTx((tx) => {
      assertAvailable(origin)
      const replay = entry.existing(tx)
      if (replay) return { row: replay }
      const { prior, record: current } = entry.check(tx)
      // Another first use may have provisioned the empty project while materials were prepared.
      if (initial && current?.revision !== initial.revision) conflict()
      if (!initial && current && (current.revision !== 1 || current.instructions)) conflict()
      const { binding, notifyCreated } = pa.ensureProjectCoordinatorTx(tx, input.project)
      const { agentId, mainSessionId } = binding
      const record = readProjectTx(tx, input.project)
      if (record.mainSessionId !== mainSessionId || record.agentId !== agentId || record.scope.binding !== 'bound')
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
        fingerprint: entry.fingerprint,
        title: entry.title,
        sessionId: mainSessionId,
        agentId,
        workspaceId: record.workspaceId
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
      return { row, request, notifyCreated }
    })
    if (result.request) {
      result.notifyCreated()
      messages.publishDeliveryChanges([result.request])
      publishCoordinatorDelivery('input', result.request)
    }
    return workReceipt(result.row)
  } finally {
    await releasePreparedMaterials(materials)
  }
}
