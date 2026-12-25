import type { AgentTaskRunReportState, AgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'

export type ScheduleAwareness = 'lookup' | 'next_turn' | 'wake'

interface AwarenessOccurrence {
  operationKind: 'initialize' | 'manual' | null
  finishedAt: number | null
  ownerAwarenessInputId: string | null
}

export function pendingScheduleAwareness(
  run: AwarenessOccurrence,
  policy: ScheduleAwareness,
  ownerAlreadyAccepted: boolean
): 'next_turn' | 'wake' | undefined {
  if (policy === 'lookup' || run.operationKind === 'initialize' || run.finishedAt === null) return
  if (run.ownerAwarenessInputId !== null || ownerAlreadyAccepted) return
  return policy
}

export interface ScheduleRunStatus {
  plan_id: string
  run_id: string
  plan_revision: number
  scheduled_at: number
  report: AgentTaskRunReportState
  reason_code: string | null
  status: AgentTaskRunStatus
}

const statuses = new Set<AgentTaskRunStatus>([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'skipped',
  'missed',
  'coalesced'
])

export function renderScheduleAwareness(facts: readonly ScheduleRunStatus[]): string {
  const lines = new Set<string>()
  for (const { plan_id, run_id, plan_revision, scheduled_at: scheduledAt, status } of facts) {
    if (
      ![plan_id, run_id].every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id)) ||
      !Number.isSafeInteger(plan_revision) ||
      plan_revision < 1 ||
      !statuses.has(status) ||
      !Number.isSafeInteger(scheduledAt)
    )
      continue
    const date = new Date(scheduledAt)
    if (Number.isNaN(date.getTime())) continue
    lines.add(
      `  <scheduled-run plan_id="${plan_id}" run_id="${run_id}" plan_revision="${plan_revision}" status="${status}" scheduled-at="${date.toISOString()}" />`
    )
  }
  return lines.size ? ['<system-reminder>', ...lines, '</system-reminder>'].join('\n') : ''
}
