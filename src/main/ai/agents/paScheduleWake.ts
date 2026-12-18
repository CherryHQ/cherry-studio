import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { startAgentSessionRun, type StreamListener } from '../streamManager'
import {
  assertOwnerScheduleWakeTx,
  claimOwnerScheduleWakeTx,
  PA_SCHEDULE_WAKE_INPUT,
  pendingOwnerScheduleWakesTx
} from './paScheduleAwareness'
import { holdOrRetireScheduleInput } from './paScheduleRecovery'

const logger = loggerService.withContext('paScheduleWake')

type WakeReplay = { inputMessageId: string; assistantMessageId: string }

export async function startOwnerScheduleWake(input: {
  sessionId: string
  runId: string
  subscriber: StreamListener
  stillNext: (tx: DbOrTx) => boolean
  replay?: WakeReplay
}): Promise<boolean> {
  const { sessionId, runId, subscriber, replay } = input
  const db = application.get('DbService').getDb()
  let agentId: string
  try {
    agentId = assertOwnerScheduleWakeTx(db, sessionId, runId, replay).agentId
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return false
    throw error
  }
  const result = await startAgentSessionRun({
    sessionId,
    managedScheduleRunId: runId,
    managedScheduleWake: true,
    managedScheduleReplay: replay,
    readonlyEventTurn: true,
    trustedNotifyChannels: [],
    requireIdle: { expectedAgentId: agentId },
    headless: true,
    listeners: [subscriber],
    userParts: replay ? [] : [{ type: 'text', text: PA_SCHEDULE_WAKE_INPUT }],
    beforePersist: (tx) => {
      if (!tx || !input.stillNext(tx))
        throw DataApiErrorFactory.resourceLocked('Scheduled run status', runId, 'a higher priority input')
      assertOwnerScheduleWakeTx(tx, sessionId, runId, replay)
    },
    ...(!replay && { onPersist: (tx, refs) => claimOwnerScheduleWakeTx(tx, sessionId, runId, refs) })
  })
  return result.mode === 'started'
}

/** Reuse the reserved owner input or let native recovery finish the input it already owns. */
export async function reconcileOwnerScheduleWake(
  sessionId: string,
  subscriber: StreamListener,
  canReplay: (tx: DbOrTx) => boolean
): Promise<boolean> {
  const db = application.get('DbService').getDb()
  for (const pending of pendingOwnerScheduleWakesTx(db, sessionId)) {
    if (await reconcileWake(sessionId, pending, subscriber, canReplay)) return true
  }
  return false
}

async function reconcileWake(
  sessionId: string,
  pending: WakeReplay & { runId: string },
  subscriber: StreamListener,
  canReplay: (tx: DbOrTx) => boolean
): Promise<boolean> {
  const runtime = application.get('AgentSessionRuntimeService')
  const db = application.get('DbService').getDb()
  if (runtime.isSessionBusy(sessionId) || runtime.isDeliverySettlementPending(sessionId, pending.assistantMessageId))
    return true
  if (await holdOrRetireScheduleInput({ sessionId, ...pending, wake: true })) return false
  if (messages.inputBinding(sessionId, pending.inputMessageId)) {
    try {
      const released = await runtime.releaseUnacceptedScheduleInput(
        sessionId,
        pending.inputMessageId,
        pending.assistantMessageId
      )
      if (!released) {
        await runtime.recoverPendingReplies({ sessionId, runId: pending.assistantMessageId })
        return runtime.resumeBoundScheduleInput(sessionId, pending.inputMessageId, pending.assistantMessageId)
      }
    } catch (error) {
      logger.warn('Scheduled owner status remains pending native recovery', { sessionId, runId: pending.runId, error })
      return false
    }
  }
  try {
    assertOwnerScheduleWakeTx(db, sessionId, pending.runId, pending)
  } catch (error) {
    if (!isDataApiError(error) || error.code !== ErrorCode.NOT_FOUND) throw error
    messages.markAssistantMessageTerminalError(sessionId, pending.assistantMessageId)
    return false
  }
  if (!canReplay(db)) return false
  return startOwnerScheduleWake({ sessionId, runId: pending.runId, replay: pending, subscriber, stillNext: canReplay })
}
