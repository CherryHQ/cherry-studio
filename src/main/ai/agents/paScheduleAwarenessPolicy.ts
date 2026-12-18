import type { AgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'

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
  ref: string
  scheduledAt: number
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
  for (const { ref, scheduledAt, status } of facts) {
    if (!/^r[a-zA-Z0-9_-]{12}$/.test(ref) || !statuses.has(status) || !Number.isSafeInteger(scheduledAt)) continue
    const date = new Date(scheduledAt)
    if (Number.isNaN(date.getTime())) continue
    lines.add(`  <scheduled-run ref="${ref}" status="${status}" scheduled-at="${date.toISOString()}" />`)
  }
  return lines.size ? ['<system-reminder>', ...lines, '</system-reminder>'].join('\n') : ''
}
