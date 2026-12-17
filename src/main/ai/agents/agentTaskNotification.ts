import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { t } from '@main/i18n'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import type { AgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'

// No default branch: a new run status must decide here whether it notifies.
function notifiedStatus(status: AgentTaskRunStatus): 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | null {
  switch (status) {
    case 'completed':
      return 'succeeded'
    case 'failed':
    case 'cancelled':
    case 'interrupted':
      return status
    // Skipped, coalesced and missed runs stay quiet; queued and running ones have not settled.
    case 'skipped':
    case 'coalesced':
    case 'missed':
    case 'queued':
    case 'running':
      return null
  }
}

export async function publishScheduledTaskResult(runId: string): Promise<boolean> {
  const run = agentTaskRunService.getById(runId)
  const status = run && notifiedStatus(run.status)
  if (!run || run.planRevision != null || !status || run.finishedAt === null) return false
  const schedule = jobScheduleService.getById(run.taskId)
  if (!schedule) return false
  return application.get('NotificationService').publishTaskResult({
    resultId: run.id,
    source: 'scheduled-task',
    status,
    name: schedule.name || t('notification.result.failed'),
    finishedAt: run.finishedAt,
    ...(run.startedAt !== null ? { durationMs: Math.max(0, run.finishedAt - run.startedAt) } : {}),
    ...(run.reason
      ? { errorSummary: toExecutionFailure({ name: null, stack: null, message: run.reason }).message }
      : {}),
    target: { kind: 'scheduled-task', taskId: run.taskId, runId: run.id }
  })
}
