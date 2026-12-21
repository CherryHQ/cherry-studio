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
  attachments?: readonly ResultAttachment[]
}

/** Only the local UI is an outlet. The caller never provides a recipient address. */
export async function publishToUser(origin: TrustedTurn, input: UserMessage): Promise<{ messageId: string }> {
  assertCoordinatorTurn(origin)
  const { sessionId, sourceRef } = origin
  if (application.get('AiStreamManager').isWriteQuiesced)
    throw DataApiErrorFactory.resourceLocked('Coordinator', sessionId, 'paused delivery')
  const messageId = application.get('DbService').withWriteTx((tx) => {
    if ((input.work_id === undefined) !== (input.expected_revision === undefined))
      throw DataApiErrorFactory.notFound('Work')
    const targets = input.work_id || input.attachments?.length ? listWorkTargets(origin) : undefined
    const work = targets?.work(input.work_id, undefined, input.expected_revision)
    if (input.attachments?.length && !work) throw DataApiErrorFactory.notFound('Work')
    const attachments = targets && work ? input.attachments?.map((ref) => targets.file(ref, work)) : undefined
    return publications.publishTx(tx, sessionId, sourceRef, {
      text: input.message,
      kind: input.kind ?? 'answer',
      work,
      attachments
    })
  })
  publications.notify()
  return { messageId }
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
