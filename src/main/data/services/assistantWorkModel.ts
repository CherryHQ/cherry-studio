import { and, eq } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { UpdateWorkModel, WorkModel } from '@shared/data/api/schemas/personalAssistant'
import { isUniqueModelId } from '@shared/data/types/model'

import { agentSessionService as sessions } from './AgentSessionService'
import { assertProjectWorkAllowedTx } from './assistantProjects'
import { assistantPublicationService as publications } from './AssistantPublicationService'
import { assistantWorkService as works } from './AssistantWorkService'
import { readSessionModelTx, selectablePiModelTx } from './coordinatorModel'
import { personalAssistantService as pa } from './PersonalAssistantService'

export function readWorkModelTx(
  tx: DbOrTx,
  ref: string,
  query: Pick<UpdateWorkModel, 'workspaceId' | 'expectedRevision'>
) {
  const card = publications.work(ref, query.workspaceId, tx)
  const work = works.currentTx(tx, ref)
  if (!work || card.blocker === 'unavailable' || card.revision !== query.expectedRevision)
    throw DataApiErrorFactory.notFound('Work revision')
  const { sessionId, agentId, ownerSessionId } = work
  const request = works.verifyTx(tx, work, ownerSessionId, sessionId)
  const owner = pa.getCoordinatorBindingTx(tx, ownerSessionId)
  const session = readSessionModelTx(tx, sessionId)
  if (!owner || session.agentId !== agentId) throw DataApiErrorFactory.notFound('Work target')
  const { purpose, agentType } = session
  const recorded =
    request.replyId &&
    tx
      .select({ model: messages.modelId })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.id, request.replyId), eq(messages.role, 'assistant')))
      .get()
  const model: WorkModel = {
    source: agentType === 'local' ? 'external' : purpose,
    model: agentType === 'local' ? null : session.model,
    ...(recorded && isUniqueModelId(recorded.model) && { recordedModel: recorded.model })
  }
  // A delegated child is a preview, even when the user can open its project.
  if (
    purpose === 'worker' &&
    agentType === 'pi-durable' &&
    !work.parentDeliveryId &&
    (query.workspaceId === undefined || card.continuation) &&
    (!owner.workspaceId || pa.isProjectUserInputTx(tx, owner, work.sourceId))
  ) {
    assertProjectWorkAllowedTx(tx, work.workspaceId)
    model.version = JSON.stringify([session.updatedAt, session.override, session.agentUpdatedAt, session.agentModel])
    model.overridden = !!session.override
    model.canReset = selectablePiModelTx(tx, session.agentModel)
  } else if (purpose === 'worker') model.source = 'external'
  return { model, sessionId }
}

export function updateWorkModel(ref: string, input: UpdateWorkModel) {
  const sessionId = application.get('DbService').withWriteTx((tx) => {
    const { model, sessionId } = readWorkModelTx(tx, ref, input)
    if (!model.version || input.expectedVersion !== model.version)
      throw DataApiErrorFactory.concurrentModification('Work', ref)
    if (input.model === null ? !model.canReset : !selectablePiModelTx(tx, input.model))
      throw DataApiErrorFactory.notFound('Model')
    if (!sessions.updateTx(tx, sessionId, { model: input.model }).row) throw DataApiErrorFactory.notFound('Work target')
    return sessionId
  })
  sessions.notifySessionUpdated(sessionId, false)
  notifyDataApiDataChange([{ endpoint: '/pa/works/:id/model' }])
}
