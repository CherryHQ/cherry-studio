import { and, countDistinct, eq, or, sql, isNull, ne, inArray } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable as schedules } from '@data/db/schemas/job'
import { assistantProjectTable as projects, assistantWorkTable as work } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentWorkspaceReferences } from '@shared/data/api/schemas/agentWorkspaces'
import { PA_PLAN_METADATA_KEY, type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { agentTaskRunService } from './AgentTaskRunService'
import { jobScheduleService } from './JobScheduleService'
import { retireManagedScheduleContextsTx } from './managedScheduleContext'

function workspacePlanFilterTx(tx: DbOrTx, workspaceId: string) {
  const sessionsHere = tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.workspaceId, workspaceId))
  return and(
    eq(schedules.type, 'agent.task'),
    or(
      sql`json_extract(${schedules.metadata}, '$.paPlan.workspaceId') = ${workspaceId}`,
      sql`json_extract(${schedules.metadata}, '$.paPlan.targetWorkspaceId') = ${workspaceId}`,
      // Work-owned reminders can predate the first project configuration.
      inArray(sql`json_extract(${schedules.metadata}, '$.paPlan.ownerSessionId')`, sessionsHere)
    )
  )
}

export function assertWorkspacePlanTargetsTx(tx: DbOrTx, workspaceId: string) {
  // The workspace drain does not own a live turn on another target (including global PA).
  const remote = tx
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(schedules, eq(schedules.id, runs.taskId))
    .leftJoin(sessions, eq(sessions.id, runs.targetSessionId))
    .where(
      and(
        workspacePlanFilterTx(tx, workspaceId),
        eq(runs.status, 'running'),
        or(isNull(runs.reasonCode), ne(runs.reasonCode, 'awaiting-work')),
        or(isNull(sessions.workspaceId), ne(sessions.workspaceId, workspaceId))
      )
    )
    .get()
  if (remote) throw DataApiErrorFactory.resourceLocked('Workspace', workspaceId, 'a plan running in another workspace')
}

export function workspacePlansTx(tx: DbOrTx, workspaceId: string) {
  return tx
    .select({ id: schedules.id, metadata: schedules.metadata })
    .from(schedules)
    .where(workspacePlanFilterTx(tx, workspaceId))
    .all()
    .flatMap((schedule) => {
      const plan = readPaPlan(schedule.metadata)
      return plan && !plan.removed ? [{ schedule, plan }] : []
    })
}

export function workspaceAssistantReferences(workspaceId: string): Pick<AgentWorkspaceReferences, 'personalAssistant'> {
  const db = application.get('DbService').getDb()
  const hasProject = !!db
    .select({ id: projects.workspaceId })
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId))
    .get()
  const workCount =
    db
      .select({ workCount: countDistinct(work.workRef) })
      .from(work)
      .where(eq(work.workspaceId, workspaceId))
      .get()?.workCount ?? 0
  const planCount = workspacePlansTx(db, workspaceId).length
  return hasProject || workCount || planCount ? { personalAssistant: { hasProject, workCount, planCount } } : {}
}

// Keep the same audit trail as removing the plan through cron.
export function removePaPlanTx(
  tx: DbOrTx,
  schedule: { id: string; metadata: Record<string, unknown> },
  plan: PaPlan,
  now: number,
  deletingWorkspace = false
) {
  for (const id of new Set([plan.targetSessionId, plan.ownerSessionId])) {
    if (id) retireManagedScheduleContextsTx(tx, id, schedule.id)
  }
  jobScheduleService.updateTx(tx, schedule.id, {
    enabled: false,
    metadata: { ...schedule.metadata, [PA_PLAN_METADATA_KEY]: { ...plan, removed: true } }
  })
  agentTaskRunService.cancelRemovedPlanRunsTx(tx, schedule.id, now, deletingWorkspace)
}

export function retireWorkspacePlansTx(tx: DbOrTx, workspaceId: string) {
  const rows = workspacePlansTx(tx, workspaceId)
  const now = Date.now()
  for (const { schedule, plan } of rows) removePaPlanTx(tx, schedule, plan, now, true)
  return rows.map(({ schedule }) => schedule.id)
}

export function syncRetiredWorkspacePlans(ids: readonly string[]) {
  if (!ids.length) return
  application.getExisting('AgentJobsService')?.syncRecoveredProjectPlans(ids)
  notifyDataApiDataChange([{ endpoint: '/pa/schedules', kind: 'membership' }])
}
