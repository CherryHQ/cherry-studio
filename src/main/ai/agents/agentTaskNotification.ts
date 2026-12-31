import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { t } from '@main/i18n'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import {
  AGENT_TASK_RUN_TIMEOUT_REASON,
  type AgentTaskRunStatus,
  parseAgentTaskTimeoutMinutes
} from '@shared/data/api/schemas/agentTaskRuns'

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

function formatTaskFailureSummary(run: { reasonCode: string | null; reason: string | null }): string | undefined {
  if (run.reasonCode === AGENT_TASK_RUN_TIMEOUT_REASON) {
    const timeoutMinutes = parseAgentTaskTimeoutMinutes(run.reason)
    return timeoutMinutes !== undefined
      ? t('notification.result.timeout', { minutes: timeoutMinutes })
      : t('notification.result.timeout_generic')
  }
  return run.reason ? toExecutionFailure({ name: null, stack: null, message: run.reason }).message : undefined
}

export async function publishScheduledTaskResult(runId: string): Promise<boolean> {
  const run = agentTaskRunService.getById(runId)
  const status = run && notifiedStatus(run.status)
  if (!run || !status || run.finishedAt === null) return false
  const schedule = jobScheduleService.getById(run.taskId)
  if (!schedule) return false
  const errorSummary = formatTaskFailureSummary(run)
  return application.get('NotificationService').publishTaskResult({
    resultId: run.id,
    source: 'scheduled-task',
    status,
    name: schedule.name || t('notification.result.failed'),
    finishedAt: run.finishedAt,
    ...(run.startedAt !== null ? { durationMs: Math.max(0, run.finishedAt - run.startedAt) } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    target: { kind: 'scheduled-task', taskId: run.taskId, runId: run.id }
  })
}
