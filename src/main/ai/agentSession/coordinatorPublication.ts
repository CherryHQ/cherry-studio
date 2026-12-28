import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { listWorkTargets } from './coordinatorDispatch'
import { assertCoordinatorTurn, type TrustedTurn } from './paAccess'

export { requestPlanDelivery } from '../agents/paScheduleSettlement'

export type ResultAttachment = { delivery_id: string; file_entry_id: string }

export type UserMessage = {
  message: string
  kind?: 'answer' | 'progress' | 'notice'
  work_id?: string
  expected_revision?: number
  covered_delivery_ids?: string[]
}

// Pi commits the result beside the tool input. No second public copy of the text is written.
export function declareUserText(
  origin: TrustedTurn,
  input: UserMessage,
  options?: { quietHoursOverrideSubscriptionId?: string }
) {
  assertCoordinatorTurn(origin)
  if (origin.scheduledRun || !input.message.trim()) throw DataApiErrorFactory.notFound('Assistant request')
  if (application.get('AiStreamManager').isWriteQuiesced)
    throw DataApiErrorFactory.resourceLocked('Coordinator', origin.sessionId, 'paused delivery')
  if ((input.work_id === undefined) !== (input.expected_revision === undefined))
    throw DataApiErrorFactory.notFound('Work')
  const work = input.work_id ? listWorkTargets(origin).work(input.work_id, input.expected_revision) : undefined
  const kind = input.kind ?? 'answer'
  const id = uuidv7()
  const target = publications.authorizeDeclarationTx(
    application.get('DbService').getDb(),
    origin.sessionId,
    origin.sourceRef,
    { kind, work, covered: input.covered_delivery_ids }
  )
  return {
    message_id: id,
    pa: {
      id,
      sourceId: origin.sourceRef,
      kind,
      createdAt: Date.now(),
      ...target,
      ...(options?.quietHoursOverrideSubscriptionId
        ? { quietHoursOverrideSubscriptionId: options.quietHoursOverrideSubscriptionId }
        : {})
    }
  }
}

/** Missing responses get one durable chance to correct the same authenticated input. */
export function claimMissingResponses(origins: readonly TrustedTurn[]): string[] {
  if (!origins.length || application.get('AiStreamManager').isWriteQuiesced) return []
  return application.get('DbService').withWriteTx((tx) =>
    origins.flatMap((origin) => {
      if (origin.scheduledRun) return []
      assertCoordinatorTurn(origin)
      return publications.claimMissingTx(tx, origin.sessionId, origin.sourceRef) ? [origin.sourceRef] : []
    })
  )
}
