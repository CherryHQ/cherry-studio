/**
 * Job handler for `agent.task-run-retention`, the daily retention sweep of
 * scheduled task runs.
 *
 * A completed run's session is deleted right after the run
 * (`AgentJobsService.releaseRunSession`). The sweep deletes the ones that
 * deletion missed (a crash, a busy session), the sessions of runs that did not
 * complete once they are older than {@link RETAINED_RUN_SESSION_MS}, and audit
 * records older than {@link AGENT_TASK_RUN_AUDIT_RETENTION_MS}. Sessions go
 * through the permanent session deletion path, one at a time, so a busy one
 * waits for the next sweep without holding back the rest.
 */

import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { loggerService } from '@logger'
import type { JobHandlerFor } from '@main/core/job/types'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'agent.task-run-retention': Record<string, never>
  }
}

const logger = loggerService.withContext('agentTaskRunRetentionJobHandler')

const DAY_MS = 86_400_000

export const AGENT_TASK_RUN_RETENTION_JOB = 'agent.task-run-retention'

/** How long the session of a run that did not complete stays readable from its run record. */
export const RETAINED_RUN_SESSION_MS = 7 * DAY_MS

/** Grace window before an unlinked background task run session is reaped as an orphan. */
export const ORPHAN_RUN_SESSION_GRACE_MS = 60 * 60 * 1000

/** How long an audit record is kept. */
export const AGENT_TASK_RUN_AUDIT_RETENTION_MS = 180 * DAY_MS

const SESSION_BATCH_SIZE = 50
const AUDIT_BATCH_SIZE = 500

/**
 * Permanently delete one run session once its stream has settled. Pass the run that links the
 * session so its record stops offering the session's process.
 *
 * @returns false when the session is still busy or deletion failed; the next sweep retries it.
 */
export async function deleteRunSession(sessionId: string, run?: { taskId: string; runId: string }): Promise<boolean> {
  try {
    await application.get('AiStreamManager').whenTerminalDispatchSettled(buildAgentSessionTopicId(sessionId))
    const { deletedIds } = await application.get('AgentLifecycleService').deleteRunSessionsPermanently([sessionId])
    if (deletedIds.length === 0) return false
    if (run) agentTaskService.notifyRunChange(run.taskId, run.runId, 'projection')
    return true
  } catch (error) {
    logger.warn('Run session deletion deferred to the next retention sweep', { sessionId, error })
    return false
  }
}

export const agentTaskRunRetentionJobHandler: JobHandlerFor<'agent.task-run-retention'> = {
  recovery: 'retry',
  defaultConcurrency: 1,

  async execute(ctx) {
    const now = Date.now()
    let deletedSessions = 0
    let deferredSessions = 0
    let afterRunId: string | undefined
    for (;;) {
      ctx.signal.throwIfAborted()
      const batch = agentTaskRunService.listExpiredRunSessions(now - RETAINED_RUN_SESSION_MS, {
        afterRunId,
        limit: SESSION_BATCH_SIZE
      })
      for (const { sessionId, ...run } of batch) {
        if (await deleteRunSession(sessionId, run)) deletedSessions++
        else deferredSessions++
      }
      if (batch.length < SESSION_BATCH_SIZE) break
      afterRunId = batch[batch.length - 1].runId
    }

    let afterOrphanSessionId: string | undefined
    for (;;) {
      ctx.signal.throwIfAborted()
      const orphans = agentTaskRunService.listOrphanedRunSessions(now - ORPHAN_RUN_SESSION_GRACE_MS, {
        afterSessionId: afterOrphanSessionId,
        limit: SESSION_BATCH_SIZE
      })
      for (const sessionId of orphans) {
        if (await deleteRunSession(sessionId)) deletedSessions++
        else deferredSessions++
      }
      if (orphans.length < SESSION_BATCH_SIZE) break
      afterOrphanSessionId = orphans[orphans.length - 1]
    }

    let purgedRecords = 0
    for (;;) {
      ctx.signal.throwIfAborted()
      const purged = application
        .get('DbService')
        .withWriteTx((tx) =>
          agentTaskRunService.purgeExpiredTx(tx, now - AGENT_TASK_RUN_AUDIT_RETENTION_MS, AUDIT_BATCH_SIZE)
        )
      purgedRecords += purged.length
      for (const { id, taskId } of purged) agentTaskService.notifyRunChange(taskId, id, 'membership')
      if (purged.length < AUDIT_BATCH_SIZE) break
    }

    logger.info('Task run retention sweep complete', { deletedSessions, deferredSessions, purgedRecords })
    return { deletedSessions, deferredSessions, purgedRecords }
  }
}
