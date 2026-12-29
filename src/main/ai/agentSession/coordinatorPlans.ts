import { createHash } from 'node:crypto'

import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { listOwnerScheduleRunStatus } from '@main/ai/agents/paScheduleAwareness'
import { applyPaPlanChange, listPaPlansTx } from '@main/ai/agents/paScheduleManagement'
import { InvalidPlanInputError } from '@main/ai/agents/paSchedulePlans'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { TimeTrigger } from '@shared/data/api/schemas/jobs'
import {
  type PlanCardData,
  type PlanChangeAction,
  PlanChangeInputSchema,
  type PlanEditPatch,
  type PlanInput,
  readPaPlan
} from '@shared/data/api/schemas/paSchedules'

import { listWorkTargets } from './coordinatorDispatch'
import { selectedProjectTx } from './coordinatorProjects'
import { assertCoordinatorTurn, type TrustedTurn } from './paAccess'

export type ModelOnceTrigger = {
  kind: 'once'
  delay_seconds?: number
  at?: number | string
}

export type ModelTimeTrigger = Exclude<TimeTrigger, { kind: 'once' }> | ModelOnceTrigger

export type ModelPlanCreate = Omit<
  PlanInput,
  | 'owner'
  | 'awareness'
  | 'delivery'
  | 'timezone'
  | 'trigger'
  | 'onceDelaySeconds'
  | 'workspaceId'
  | 'ownerWorkRef'
  | 'ownerWorkRevision'
  | 'target'
> & {
  owner?: PlanInput['owner']
  awareness?: PlanInput['awareness']
  delivery?: PlanInput['delivery']
  timezone?: string
  trigger: ModelTimeTrigger
  workspace_id?: string
  owner_work_id?: string
  owner_work_revision?: number
  target?:
    | { kind: 'work'; work_id: string; expected_revision: number }
    | { kind: 'session'; session_id: string }
    | { kind: 'coordinator'; workspace_id?: string }
}

export type ModelPlanEditPatch = Omit<PlanEditPatch, 'trigger'> & {
  trigger?: ModelTimeTrigger
}

export type ModelPlanChange = {
  plan_id: string
  expected_revision: number
  action: Exclude<PlanChangeAction, 'edit'> | 'update'
  patch?: ModelPlanEditPatch
}

const ISO_WITH_TIME_AND_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i
const ISO_LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/

function assertValidCalendarDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number
): void {
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond))
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new InvalidPlanInputError(['trigger'])
  }
}

function parseIsoWithOffset(raw: string): number {
  const match = ISO_WITH_TIME_AND_OFFSET.exec(raw)
  if (!match) throw new InvalidPlanInputError(['trigger'])
  const [, yearStr, monthStr, dayStr, hourStr, minStr, secStr = '0', msStr = '0', , offsetSign, offH, offM] = match
  const year = Number(yearStr)
  const month = Number(monthStr)
  const day = Number(dayStr)
  const hour = Number(hourStr)
  const minute = Number(minStr)
  const second = Number(secStr)
  const millisecond = Number(msStr.padEnd(3, '0'))
  assertValidCalendarDateTime(year, month, day, hour, minute, second, millisecond)
  let offsetMs = 0
  if (offsetSign) {
    const offsetHours = Number(offH)
    const offsetMinutes = Number(offM)
    if (offsetHours > 23 || offsetMinutes > 59) throw new InvalidPlanInputError(['trigger'])
    const sign = offsetSign === '+' ? 1 : -1
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000
  }
  const parsed = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMs
  if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidPlanInputError(['trigger'])
  return parsed
}

function parseLocalIsoInTimezone(raw: string, timezone: string): number {
  const match = ISO_LOCAL_DATETIME.exec(raw)
  if (!match) throw new InvalidPlanInputError(['trigger'])
  const [, yearStr, monthStr, dayStr, hourStr, minStr, secStr = '0', msStr = '0'] = match
  const year = Number(yearStr)
  const month = Number(monthStr)
  const day = Number(dayStr)
  const hour = Number(hourStr)
  const minute = Number(minStr)
  const second = Number(secStr)
  const millisecond = Number(msStr.padEnd(3, '0'))
  assertValidCalendarDateTime(year, month, day, hour, minute, second, millisecond)
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
  } catch {
    throw new InvalidPlanInputError(['timezone'])
  }
  const desiredUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0)
  const partsToUtc = (ms: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]))
    const h = Number(parts.hour) === 24 ? 0 : Number(parts.hour)
    return Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      h,
      Number(parts.minute),
      Number(parts.second),
      0
    )
  }
  let guess = desiredUtc
  for (let i = 0; i < 3; i++) {
    const diff = desiredUtc - partsToUtc(guess)
    if (diff === 0) break
    guess += diff
  }
  if (partsToUtc(guess) !== desiredUtc) throw new InvalidPlanInputError(['trigger'])
  return guess + millisecond
}

export function resolveModelTimeTrigger(
  trigger: ModelTimeTrigger,
  timezone: string,
  nowMs = Date.now()
): { trigger: TimeTrigger; onceDelaySeconds?: number } {
  if (trigger.kind !== 'once') return { trigger }
  const hasDelay = trigger.delay_seconds !== undefined
  const hasAt = trigger.at !== undefined
  if (hasDelay === hasAt) throw new InvalidPlanInputError(['trigger'])
  if (hasDelay) {
    return {
      trigger: { kind: 'once', at: nowMs + trigger.delay_seconds! * 1_000 },
      onceDelaySeconds: trigger.delay_seconds
    }
  }
  if (typeof trigger.at === 'number') {
    return { trigger: { kind: 'once', at: trigger.at } }
  }
  const raw = trigger.at!.trim()
  if (ISO_WITH_TIME_AND_OFFSET.test(raw)) {
    return { trigger: { kind: 'once', at: parseIsoWithOffset(raw) } }
  }
  if (ISO_LOCAL_DATETIME.test(raw)) {
    const parsed = parseLocalIsoInTimezone(raw, timezone)
    if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidPlanInputError(['trigger'])
    return { trigger: { kind: 'once', at: parsed } }
  }
  throw new InvalidPlanInputError(['trigger'])
}

function defaultTimezone(trigger: ModelTimeTrigger): string {
  if (trigger.kind === 'cron' && trigger.timezone) return trigger.timezone
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function globalPlanTurn(origin: TrustedTurn) {
  assertCoordinatorTurn(origin, { interactiveOnly: true })
  const db = application.get('DbService').getDb()
  const binding = pa.getGlobalBindingTx(db)
  if (binding?.mainSessionId !== origin.sessionId || binding.agentId !== origin.agentId)
    throw DataApiErrorFactory.notFound('Personal Assistant schedule authority')
  return { db, workspaceId: selectedProjectTx(db, origin) }
}

function modelCard({ id, workspaceId, target, actions, ...card }: PlanCardData) {
  return {
    ...card,
    plan_id: id,
    workspace_id: workspaceId,
    target: target?.name,
    actions: actions.map((action) => (action === 'edit' ? 'update' : action))
  }
}

export function listCoordinatorPlanRuns(origin: TrustedTurn, filter: { plan_id?: string; run_id?: string }) {
  assertCoordinatorTurn(origin)
  if (origin.scheduledRun) throw DataApiErrorFactory.notFound('Scheduled run status')
  const { sessionId, sourceRef: inputId, turnRef, contextId } = origin
  const interactive =
    application.get('AgentSessionRuntimeService').getInteractionState(sessionId, contextId).currentTurn ===
    'interactive'
  return listOwnerScheduleRunStatus({ sessionId, inputId, turnRef, interactive }, filter)
}

export function listCoordinatorPlans(origin: TrustedTurn) {
  const { db, workspaceId } = globalPlanTurn(origin)
  return listPaPlansTx(db, workspaceId).map(modelCard)
}

export function createCoordinatorPlan(origin: TrustedTurn, input: ModelPlanCreate) {
  const { workspaceId } = globalPlanTurn(origin)
  const {
    workspace_id: project,
    owner_work_id: ownerWork,
    owner_work_revision: revision,
    target,
    owner,
    awareness,
    delivery,
    timezone,
    trigger,
    ...rest
  } = input
  if ((ownerWork === undefined) !== (revision === undefined)) throw new InvalidPlanInputError(['ownerWorkRevision'])
  const choices = project || ownerWork || target ? listWorkTargets(origin) : undefined
  // Preserve the selected project so PlanInputSchema can diagnose an incompatible global owner.
  const ownerWorkspace = choices?.workspace(project) ?? workspaceId
  const resolvedOwner = owner ?? (ownerWork ? 'work' : ownerWorkspace ? 'project' : 'global')
  const resolvedAwareness = awareness ?? (rest.hasDependencies || rest.deadline ? 'wake' : 'lookup')
  const resolvedDelivery = delivery ?? (rest.condition !== undefined ? 'conditional' : 'always')
  const resolvedTimezone = timezone ?? defaultTimezone(trigger)
  const { trigger: resolvedTrigger, onceDelaySeconds } = resolveModelTimeTrigger(trigger, resolvedTimezone)
  const fixed =
    target?.kind === 'work'
      ? {
          kind: 'work' as const,
          ref: choices!.work(target.work_id)!.workRef,
          expectedRevision: target.expected_revision
        }
      : target?.kind === 'session'
        ? { kind: 'session' as const, ref: choices!.session(target.session_id)! }
        : target?.kind === 'coordinator'
          ? { kind: 'coordinator' as const, workspaceId: choices!.workspace(target.workspace_id) }
          : undefined
  const card = application.get('AgentJobsService').savePlan(origin, {
    ...rest,
    owner: resolvedOwner,
    awareness: resolvedAwareness,
    delivery: resolvedDelivery,
    timezone: resolvedTimezone,
    trigger: resolvedTrigger,
    ...(onceDelaySeconds !== undefined && { onceDelaySeconds }),
    workspaceId: ownerWorkspace,
    ownerWorkRef: choices?.work(ownerWork)?.workRef,
    ownerWorkRevision: revision,
    target: fixed
  })
  return modelCard(card)
}

export function changeCoordinatorPlan(origin: TrustedTurn, input: ModelPlanChange) {
  const { db, workspaceId } = globalPlanTurn(origin)
  const { expected_revision: expectedRevision, patch, plan_id: id } = input
  const action = input.action === 'update' ? 'edit' : input.action
  const operationId = createHash('sha256')
    .update(JSON.stringify([origin.sessionId, origin.sourceRef, id, expectedRevision]))
    .digest('hex')
  let normalizedPatch: PlanEditPatch | undefined
  if (patch) {
    if (patch.trigger) {
      const existingPlan = jobScheduleService.getByIdTx(db, id)?.metadata
      const existingTz = existingPlan ? readPaPlan(existingPlan)?.timezone : undefined
      const tz = patch.timezone ?? existingTz ?? defaultTimezone(patch.trigger)
      const { trigger } = resolveModelTimeTrigger(patch.trigger, tz)
      normalizedPatch = { ...patch, trigger }
    } else {
      normalizedPatch = patch as PlanEditPatch
    }
  }
  const change = PlanChangeInputSchema.parse({
    id,
    action,
    expectedRevision,
    ...(normalizedPatch && { patch: normalizedPatch }),
    ...(action === 'run' && { operationId })
  })
  const result = applyPaPlanChange(change, (tx, plan) => {
    assertCoordinatorTurn(origin, { interactiveOnly: true })
    const binding = pa.getGlobalBindingTx(tx)
    const selected = selectedProjectTx(tx, origin)
    return (
      binding?.mainSessionId === origin.sessionId &&
      binding.agentId === origin.agentId &&
      selected === workspaceId &&
      (selected === undefined || plan.workspaceId === selected)
    )
  })
  if (action === 'run') {
    const run = agentTaskRunService.findManagedRunTx(db, id, { operationId })
    if (!run || run.planRevision !== expectedRevision) throw DataApiErrorFactory.notFound('Scheduled run')
    return { plan_id: id, plan_revision: run.planRevision, run_id: run.id, status: run.status }
  }
  return result ? modelCard(result) : { plan_id: id, removed: true }
}
