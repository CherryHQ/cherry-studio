import { application } from '@application'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import {
  cancelQuietHoursFlushTimer,
  flushQuietHoursBriefsTx,
  isWithinQuietHours,
  listArmedQuietHoursTimerSessionIds,
  listBufferedQuietHoursSessionIdsTx,
  scheduleQuietHoursFlush
} from '@data/services/paQuietHours'
import { readPaQuietHoursTx } from '@data/services/paSettings'
import { loggerService } from '@logger'
import { publishPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import type { PaQuietHours } from '@shared/data/api/schemas/paSettings'

const logger = loggerService.withContext('paQuietHoursRuntime')

/** Arm a single main-process timer for the next quiet-hours end boundary on one session. */
export function schedulePaQuietHoursFlush(sessionId: string, quietHours?: PaQuietHours): void {
  const db = application.getExisting('DbService')
  const effective = quietHours ?? (db ? readPaQuietHoursTx(db.getDb()) : undefined)
  if (!effective) return
  scheduleQuietHoursFlush(sessionId, effective, () => {
    reconcilePaQuietHoursRuntime(sessionId)
  })
}

/**
 * Reconcile buffered Quiet Hours items against current wall-clock time and settings.
 * Owns timer re-arming, overdue Morning Brief commits, and desktop/IM notifications outside DataApi.
 */
export function reconcilePaQuietHoursRuntime(targetSessionId?: string): boolean {
  try {
    const db = application.getExisting('DbService')
    if (!db) return false
    const quietHours = readPaQuietHoursTx(db.getDb())
    const bufferedSessions = listBufferedQuietHoursSessionIdsTx(db.getDb())

    for (const sid of listArmedQuietHoursTimerSessionIds()) {
      if ((targetSessionId === undefined || sid === targetSessionId) && !bufferedSessions.includes(sid)) {
        cancelQuietHoursFlushTimer(sid)
      }
    }

    const candidates = targetSessionId ? bufferedSessions.filter((sid) => sid === targetSessionId) : bufferedSessions

    if (quietHours.enabled && isWithinQuietHours(quietHours, Date.now())) {
      for (const sid of candidates) {
        schedulePaQuietHoursFlush(sid, quietHours)
      }
      return false
    }

    let anyFlushed = false
    for (const sid of candidates) {
      const flushed = db.withWriteTx((tx) => flushQuietHoursBriefsTx(tx, sid, readPaQuietHoursTx(tx)))
      cancelQuietHoursFlushTimer(sid)
      if (flushed) {
        anyFlushed = true
        publishPaOutput(sid)
      }
    }
    if (anyFlushed) {
      publications.notify()
    }
    return anyFlushed
  } catch (error) {
    logger.warn('Quiet hours runtime reconciliation failed', { targetSessionId, error })
    return false
  }
}
