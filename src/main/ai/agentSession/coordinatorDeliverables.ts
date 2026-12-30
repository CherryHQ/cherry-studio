import { v7 as uuidv7 } from 'uuid'
import * as z from 'zod'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import {
  artifactMessageTx,
  assignmentDraftTx,
  recordCoordinatorArtifactsTx,
  unavailableMaterial
} from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { withCoordinatorArtifactSnapshots } from '@main/ai/messages/coordinatorAttachments'
import { reportArtifactsInputSchema } from '@shared/ai/builtinTools'

import { listWorkTargets } from './coordinatorDispatch'
import { publishPaOutput } from './coordinatorEvents'
import { assertCoordinatorTurn, type TrustedTurn } from './paAccess'

const id = z.string().min(1).max(256)
export const declarationInputId = id
  .optional()
  .describe('Required when multiple inputs share this turn. Use the input_id from list_work.')
export const coordinatorArtifactsSchema = z.strictObject({
  input_id: declarationInputId,
  work_id: id.optional().describe('Use with expected_revision to identify the work.'),
  expected_revision: z.int().positive().optional(),
  artifacts: z
    .array(
      z.union([
        reportArtifactsInputSchema.shape.artifacts.element.strict(),
        z.strictObject({ delivery_id: id, file_entry_id: id })
      ])
    )
    .min(1)
    .describe('Finished workspace files or verified results from list_work.'),
  summary: reportArtifactsInputSchema.shape.summary
})

function assertAvailable(origin: TrustedTurn) {
  assertCoordinatorTurn(origin)
  if (origin.scheduledRun || application.get('AiStreamManager').isWriteQuiesced) throw unavailableMaterial()
}

export function declareCoordinatorView(origin: TrustedTurn, text: string) {
  assertAvailable(origin)
  const target = publications.authorizeDeclarationTx(
    application.get('DbService').getDb(),
    origin.sessionId,
    origin.sourceRef,
    { kind: 'answer' }
  )
  const result = {
    pa: { id: uuidv7(), sourceId: origin.sourceRef, kind: 'answer', createdAt: Date.now(), ...target },
    text
  }
  publishPaOutput(origin.sessionId)
  return result
}

export async function declareCoordinatorArtifacts(
  origin: TrustedTurn,
  args: Record<string, unknown>,
  signal: AbortSignal
) {
  const input = coordinatorArtifactsSchema.parse(args)
  const { sessionId, sourceRef, turnRef } = origin
  const { work_id, expected_revision, artifacts } = input
  const own = artifacts.filter((artifact) => 'path' in artifact)
  const results = artifacts.filter((artifact) => 'delivery_id' in artifact)
  if (
    (input.input_id !== undefined && input.input_id !== sourceRef) ||
    (work_id === undefined) !== (expected_revision === undefined) ||
    new Set(results.map((result) => result.file_entry_id)).size !== results.length
  )
    throw unavailableMaterial()
  const id = uuidv7()
  const assignment = (tx: DbOrTx) => pa.projectTurnTx(tx, sessionId, sourceRef, turnRef)
  assertAvailable(origin)
  const parent = assignment(application.get('DbService').getDb())?.parent
  if (parent && (work_id || results.length)) throw unavailableMaterial()
  const check = (tx: DbOrTx) => {
    assertAvailable(origin)
    if (parent) {
      const live = assignment(tx)
      if (live?.mode !== 'active' || live.parent.deliveryId !== parent.deliveryId) throw unavailableMaterial()
    }
  }

  const result = await withCoordinatorArtifactSnapshots(sessionId, own, signal, check, (tx, prepared) => {
    if (prepared.length !== own.length) throw unavailableMaterial()
    if (parent) {
      const draft = assignmentDraftTx(tx, parent)
      if (!draft) throw unavailableMaterial()
      recordCoordinatorArtifactsTx(
        tx,
        draft,
        prepared.map((file) => ({ ...file, path: parent.deliveryId + '/' + id + '/' + file.path }))
      )
      return {
        text: 'Files saved privately. Select attachments in reply to send them to the assigning coordinator.',
        attachments: prepared.map((file) => ({ delivery_id: parent.deliveryId, file_entry_id: file.fileEntryId }))
      }
    }

    const targets = work_id || results.length ? listWorkTargets(origin) : undefined
    const initial = targets?.visible.work.find((item) => item.delivery_id === results[0]?.delivery_id)
    const work = targets?.work(work_id ?? initial?.work_id, expected_revision ?? initial?.revision)
    if (results.length && (!work || !targets)) throw unavailableMaterial()
    let index = 0
    const files = artifacts.map((file) =>
      'path' in file
        ? { fileEntryId: prepared[index++].fileEntryId }
        : { deliveryId: targets!.file(file), fileEntryId: file.file_entry_id }
    )
    const { previous, ...target } = publications.authorizeDeclarationTx(tx, sessionId, sourceRef, {
      kind: 'answer',
      work,
      files
    })
    if (prepared.length)
      recordCoordinatorArtifactsTx(
        tx,
        artifactMessageTx(tx, sessionId, sourceRef),
        prepared.map((file) => ({ ...file, path: id + '/' + file.path }))
      )
    if (previous && previous.text !== (input.summary ?? '')) throw unavailableMaterial()
    return {
      pa: {
        id: previous?.id ?? id,
        sourceId: sourceRef,
        kind: 'answer',
        createdAt: previous?.createdAt ?? Date.now(),
        files,
        ...target
      }
    }
  })
  if ('pa' in result) publishPaOutput(sessionId)
  return result
}
