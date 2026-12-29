import { getToolName, isToolUIPart } from 'ai'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { type AgentTaskRunRow, agentTaskRunTable, type ManagedPlanDelivery } from '@data/db/schemas/agentTaskRun'
import type { DbOrTx } from '@data/db/types'
import { type AgentTaskRunOutcome, agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { hasMaterialFileRefTx, readMaterialFileEntryTx, readMaterialPartsTx } from '@data/services/assistantMaterials'
import {
  assistantPublicationService as publications,
  resolveMaterialFileArtifactTx
} from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import {
  allowQuietHoursOverride,
  bufferQuietHoursItemTx,
  flushQuietHoursBriefsTx,
  hasBufferedQuietHoursItemsTx,
  isWithinQuietHours,
  scheduleQuietHoursFlush
} from '@data/services/paQuietHours'
import { readPaQuietHoursTx } from '@data/services/paSettings'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { canonicalizeCherryMcpToolName } from '@shared/ai/tools/cherryToolIdentity'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'
import type { PaQuietHours } from '@shared/data/api/schemas/paSettings'

import { publishPaOutput } from '../agentSession/coordinatorEvents'
import { assertScheduledToolTurn, type TrustedTurn } from '../agentSession/paAccess'
import { publishSettledRun } from './paScheduleAwareness'
import { hasScheduledWorkTx } from './paScheduledWork'
import { notifyPaPlanCards } from './paScheduleNotifications'
import { verifyPaPlanTx } from './paSchedulePolicy'
import { pausePaScheduleTx } from './paScheduleRecovery'
import { readManagedScheduleTx, readScheduledTurnTx } from './paScheduleRuns'

const logger = loggerService.withContext('paScheduleSettlement')
const MAX_CONSECUTIVE_FAILURES = 3
export const PA_SCHEDULE_DELIVERY_TOOL = 'schedule_request_delivery'
const coordinatorDeliveryTools = new Set(['send_to_user', 'mcp__workspace__send_to_user'])

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Schedule delivery')
}

function planForRunTx(tx: DbOrTx, run: AgentTaskRunRow) {
  const schedule = schedules.getByIdTx(tx, run.taskId)
  if (!schedule || schedule.type !== 'agent.task') return null
  const plan = readPaPlan(schedule.metadata)
  if (!plan || plan.removed || plan.revision !== run.planRevision) return null
  return { schedule, plan }
}

function toolCallId(origin: TrustedTurn): string {
  const permission = origin.permission
  const value = permission && typeof permission === 'object' && 'callId' in permission ? permission.callId : null
  return typeof value === 'string' && value ? value : unavailable()
}

/** Record the authenticated tool request; only actual-work settlement can authorize an outlet. */
export async function requestPlanDelivery(
  origin: TrustedTurn,
  input: { message: string; attachments?: readonly string[] }
): Promise<void> {
  const text = input.message.trim()
  const attachments = [...new Set(input.attachments ?? [])]
  if (!text || text.length > 16_000 || attachments.length > 32) unavailable()
  recordToolDecision(origin, { kind: 'requested', text, attachments, callId: toolCallId(origin) })
}

export function recordPlanCheckDecision(origin: TrustedTurn, outcome: 'no-change' | 'unable'): void {
  recordToolDecision(origin, { kind: outcome, callId: toolCallId(origin) })
}

function recordToolDecision(origin: TrustedTurn, decision: ManagedPlanDelivery): void {
  const authenticated = assertScheduledToolTurn(origin)
  if (authenticated.operationKind === 'initialize') unavailable()
  application.get('DbService').withWriteTx((tx) => {
    const current = readScheduledTurnTx(tx, origin.sessionId, origin.sourceRef, origin.turnRef)
    if (!current || current.run.id !== authenticated.id || current.plan.delivery === 'silent') unavailable()
    if (current.plan.delivery === 'always' && decision.kind !== 'requested') unavailable()
    if (current.plan.execution === 'coordinate' && hasScheduledWorkTx(tx, current.run)) unavailable()
    if (decision.kind === 'requested' && !validFilesTx(tx, current.run, decision.attachments)) unavailable()
    const prior = current.run.requestedDelivery
    if (prior && JSON.stringify(prior) === JSON.stringify(decision)) return
    if (!runs.requestManagedDeliveryTx(tx, current.run, decision)) unavailable()
  })
}

function confirmedReplyTx(tx: DbOrTx, run: AgentTaskRunRow, resultRef: string | undefined) {
  if (!run.targetSessionId || !resultRef || resultRef !== run.assistantMessageId) return null
  return (
    tx
      .select({ id: messages.id, status: messages.status })
      .from(messages)
      .where(
        and(eq(messages.sessionId, run.targetSessionId), eq(messages.id, resultRef), eq(messages.role, 'assistant'))
      )
      .get() ?? null
  )
}

function provenDecisionTx(tx: DbOrTx, run: AgentTaskRunRow, decision: ManagedPlanDelivery): boolean {
  if (!('callId' in decision) || !run.targetSessionId || !run.assistantMessageId) return false
  const proof = readMaterialPartsTx(tx, run.targetSessionId, run.assistantMessageId).find(
    (part) => isToolUIPart(part) && part.toolCallId === decision.callId && part.state === 'output-available'
  )
  if (!proof || !isToolUIPart(proof)) return false
  const tool = canonicalizeCherryMcpToolName(getToolName(proof))
  if (tool !== PA_SCHEDULE_DELIVERY_TOOL && !coordinatorDeliveryTools.has(tool)) return false
  const input = proof.input
  if (!input || typeof input !== 'object') return false
  if (decision.kind !== 'requested')
    return tool === PA_SCHEDULE_DELIVERY_TOOL && 'outcome' in input && input.outcome === decision.kind
  const attachmentArgs = 'attachments' in input && Array.isArray(input.attachments) ? input.attachments : []
  return (
    'message' in input &&
    typeof input.message === 'string' &&
    input.message.trim() === decision.text &&
    JSON.stringify([...new Set(attachmentArgs)]) === JSON.stringify(decision.attachments)
  )
}

function validFilesTx(tx: DbOrTx, run: AgentTaskRunRow, files: readonly string[]): boolean {
  const sourceId = run.assistantMessageId
  return (
    !files.length ||
    (!!sourceId &&
      files.every(
        (file) => readMaterialFileEntryTx(tx, file)?.origin === 'internal' && hasMaterialFileRefTx(tx, sourceId, file)
      ))
  )
}

function deliveryDecisionTx(tx: DbOrTx, run: AgentTaskRunRow, plan: PaPlan): ManagedPlanDelivery | null {
  if (
    run.operationKind === 'initialize' ||
    plan.delivery === 'silent' ||
    !run.assistantMessageId ||
    !run.targetSessionId
  )
    return null
  if (run.requestedDelivery) {
    const decision = run.requestedDelivery
    if (!provenDecisionTx(tx, run, decision)) return null
    if (decision.kind === 'requested') return validFilesTx(tx, run, decision.attachments) ? decision : null
    if (plan.delivery === 'conditional') return decision
  }

  if (plan.delivery !== 'always') return null
  // Ignore a stale suppression decision on an always plan, but never publish pre-tool draft text.
  const part = readMaterialPartsTx(tx, run.targetSessionId, run.assistantMessageId).findLast(
    (part) => isToolUIPart(part) || (part.type === 'text' && part.text.trim())
  )
  return part?.type === 'text' ? { kind: 'automatic', text: part.text, attachments: [] } : null
}

function updateFailureStateTx(
  tx: DbOrTx,
  run: AgentTaskRunRow,
  schedule: NonNullable<ReturnType<typeof schedules.getByIdTx>>,
  status: AgentTaskRunOutcome['status']
): void {
  if (
    run.executionStartedAt === null ||
    run.operationKind === 'initialize' ||
    (status !== 'failed' && status !== 'completed')
  )
    return

  const saved = schedule.metadata.paExecutionFailures as { revision?: unknown; count?: unknown } | undefined
  const failures = saved?.revision === run.planRevision && typeof saved.count === 'number' ? saved.count : 0
  const count = status === 'completed' ? 0 : failures + 1
  const metadata = { ...schedule.metadata, paExecutionFailures: { revision: run.planRevision, count } }
  if (count < MAX_CONSECUTIVE_FAILURES || !schedule.enabled) {
    schedules.setMetadataTx(tx, schedule.id, metadata)
    return
  }
  schedules.setMetadataTx(tx, schedule.id, writeCircuitBreakerPaused(metadata, true))
  pausePaScheduleTx(tx, schedule.id, Date.now())
}

/** Only the originally claimed reply and its persisted terminal state may settle a managed model run. */
export function settleRunTx(tx: DbOrTx, runId: string, outcome: AgentTaskRunOutcome, resultRef?: string): boolean {
  const run = runs.getManagedRunTx(tx, runId)
  if (!run || run.status !== 'running' || run.finishedAt !== null) return false
  const reply = confirmedReplyTx(tx, run, resultRef ?? run.assistantMessageId ?? undefined)
  if (!reply || reply.status === 'pending') return false
  if (
    (outcome.status === 'completed' && reply.status !== 'success') ||
    (outcome.status === 'failed' && reply.status !== 'error') ||
    (outcome.status === 'cancelled' && reply.status !== 'paused') ||
    (outcome.status === 'interrupted' && reply.status !== 'paused' && reply.status !== 'error') ||
    !['completed', 'failed', 'cancelled', 'interrupted'].includes(outcome.status)
  )
    return false

  const current = planForRunTx(tx, run)
  if (
    current?.plan.execution === 'coordinate' &&
    run.operationKind !== 'initialize' &&
    (run.reasonCode === 'awaiting-work' || hasScheduledWorkTx(tx, run))
  ) {
    if (run.reasonCode === null) runs.waitForManagedWorkTx(tx, run)
    return false
  }
  const completed = outcome.status === 'completed'
  const actualStatus = outcome.status === 'failed' && run.executionStartedAt === null ? 'skipped' : outcome.status
  // A pause can arrive after the request. Recheck live access before publication.
  const keptOutlet = current && personalAssistantService.getCoordinatorBindingTx(tx, current.plan.reportSessionId)
  const decision = completed && current && keptOutlet ? deliveryDecisionTx(tx, run, current.plan) : null
  const pending = decision && 'text' in decision
  const reasonCode =
    actualStatus === 'skipped'
      ? 'execution-not-started'
      : decision?.kind === 'no-change'
        ? 'condition-no-change'
        : decision?.kind === 'unable'
          ? 'condition-unavailable'
          : run.requestedDelivery && completed && !decision
            ? 'delivery-unconfirmed'
            : outcome.reasonCode
  const changed = runs.writeManagedOutcomeTx(tx, run, {
    status: actualStatus,
    reasonCode,
    reason: outcome.reason,
    summary: outcome.summary,
    finishedAt: outcome.finishedAt ?? Date.now(),
    resultRef: completed ? reply.id : null,
    requestedDelivery: decision,
    report: pending ? 'pending' : 'none',
    reportSessionId: pending && current ? current.plan.reportSessionId : null
  })
  if (changed && current) updateFailureStateTx(tx, run, current.schedule, actualStatus)
  return changed
}

function readyPaReminderTx(tx: DbOrTx, reportSessionId: string) {
  for (const run of runs.listManagedRunsForTargetTx(tx, reportSessionId, 'queued')) {
    const plan = readManagedScheduleTx(tx, run)
    if (plan?.execution === 'remind' && plan.reportSessionId === reportSessionId) return { run, plan }
  }
  return null
}

/** Pure reminders enter the same local publication queue without creating a model turn. */
export function settleReadyPaReminder(reportSessionId: string): boolean {
  const result = application.get('DbService').withWriteTx((tx) => {
    const current = readyPaReminderTx(tx, reportSessionId)
    if (!current) return false
    const { run, plan } = current
    const pending = plan.delivery === 'always'
    const changed = runs.writeManagedOutcomeTx(tx, run, {
      status: plan.delivery === 'conditional' ? 'skipped' : 'completed',
      finishedAt: Date.now(),
      reasonCode: plan.delivery === 'conditional' ? 'condition-unavailable' : null,
      requestedDelivery: pending ? { kind: 'reminder', text: plan.instruction, attachments: [] } : null,
      report: pending ? 'pending' : 'none',
      reportSessionId: pending ? reportSessionId : null
    })
    return changed ? runs.getManagedRunTx(tx, run.id) : null
  })
  if (result) {
    notifyPaPlanCards(result.taskId)
    publishSettledRun(result)
  }
  return Boolean(result)
}

function scheduleSessionQuietHoursFlush(sessionId: string, quietHours: PaQuietHours): void {
  scheduleQuietHoursFlush(sessionId, quietHours, () => {
    try {
      const db = application.get('DbService')
      const result = db.withWriteTx((tx) => {
        const latestQuietHours = readPaQuietHoursTx(tx)
        const flushed = flushQuietHoursBriefsTx(tx, sessionId, latestQuietHours)
        const stillBuffered = !flushed && hasBufferedQuietHoursItemsTx(tx, sessionId)
        return { flushed, stillBuffered, latestQuietHours }
      })
      if (result.flushed) {
        publications.notify()
        publishPaOutput(sessionId)
      } else if (result.stillBuffered && result.latestQuietHours.enabled) {
        scheduleSessionQuietHoursFlush(sessionId, result.latestQuietHours)
      }
    } catch (error) {
      logger.warn('Quiet hours auto-flush failed', { sessionId, error })
    }
  })
}

/** SQLite commits the local notice and the receipt together. A rolled-back attempt keeps the original bytes. */
export function flushScheduledPublications(reportSessionId: string): boolean {
  const db = application.get('DbService')
  let published = false
  for (const pending of runs.pendingManagedReportsTx(db.getDb(), reportSessionId)) {
    try {
      const outcome = db.withWriteTx((tx) => {
        const run = runs.getManagedRunTx(tx, pending.id)
        if (!run || run.status !== 'completed' || run.report !== 'pending' || run.localPublicationId)
          return { kind: 'noop' as const }
        const current = planForRunTx(tx, run)
        const decision = run.requestedDelivery
        if (
          run.operationKind === 'initialize' ||
          !current?.schedule.enabled ||
          current.plan.reportSessionId !== reportSessionId ||
          current.plan.delivery === 'silent' ||
          !decision ||
          !('text' in decision) ||
          !verifyPaPlanTx(tx, current.schedule, current.plan) ||
          !validFilesTx(tx, run, decision.attachments)
        )
          return { kind: 'noop' as const }
        if (decision.kind === 'requested' && !provenDecisionTx(tx, run, decision)) return { kind: 'noop' as const }
        if (decision.kind === 'automatic' && current.plan.delivery !== 'always') return { kind: 'noop' as const }
        if (
          decision.kind === 'reminder' &&
          (current.plan.execution !== 'remind' || current.plan.delivery !== 'always' || run.assistantMessageId)
        )
          return { kind: 'noop' as const }

        if (run.operationKind !== 'manual') {
          const now = Date.now()
          const quietHours = readPaQuietHoursTx(tx)
          if (quietHours.enabled && isWithinQuietHours(quietHours, now)) {
            const allowImmediate =
              Boolean(current.plan.notifyDuringQuietHours) &&
              allowQuietHoursOverride('schedule:' + current.schedule.id, now)
            if (!allowImmediate) {
              const attachments = decision.attachments.flatMap((fid) => {
                const file =
                  run.assistantMessageId && hasMaterialFileRefTx(tx, run.assistantMessageId, fid)
                    ? resolveMaterialFileArtifactTx(tx, fid)
                    : undefined
                return file ? [file] : []
              })
              bufferQuietHoursItemTx(tx, reportSessionId, {
                id: run.id,
                title: current.plan.instruction.slice(0, 80),
                text: decision.text,
                ...(current.plan.workspaceId && { workspaceId: current.plan.workspaceId }),
                ...(attachments.length > 0 && { attachments }),
                createdAt: now
              })
              const updated = tx
                .update(agentTaskRunTable)
                .set({ report: 'none', reasonCode: 'quiet-hours-buffered' })
                .where(
                  and(
                    eq(agentTaskRunTable.id, run.id),
                    eq(agentTaskRunTable.report, 'pending'),
                    isNotNull(agentTaskRunTable.planRevision),
                    isNull(agentTaskRunTable.localPublicationId)
                  )
                )
                .run().changes
              if (updated !== 1) throw new Error('Schedule publication lost its pending claim')
              return { kind: 'buffered' as const, taskId: run.taskId, quietHours }
            }
          }
        }

        const publicationId = publications.scheduleDestinationTx(tx, {
          sessionId: reportSessionId,
          sourceId: current.plan.originSourceRef,
          workspaceId: current.plan.workspaceId
        })
        if (
          !runs.markManagedReportPublishedTx(tx, run.id, publicationId, {
            sourceId: current.plan.originSourceRef,
            workspaceId: current.plan.workspaceId
          })
        )
          throw new Error('Schedule publication lost its pending claim')
        return { kind: 'published' as const, taskId: run.taskId }
      })
      if (outcome.kind === 'buffered') {
        notifyPaPlanCards(outcome.taskId)
        scheduleSessionQuietHoursFlush(reportSessionId, outcome.quietHours)
      } else if (outcome.kind === 'published') {
        notifyPaPlanCards(outcome.taskId)
        published = true
      }
    } catch (error) {
      logger.warn('Managed schedule publication remains pending', { runId: pending.id, error })
    }
  }
  if (published) {
    publications.notify()
    publishPaOutput(reportSessionId)
  }
  return published
}

export function mayRequestPlanDelivery(origin: TrustedTurn): boolean {
  if (!origin.scheduledRun || origin.scheduledRun.operationKind === 'initialize') return false
  const current = readScheduledTurnTx(
    application.get('DbService').getDb(),
    origin.sessionId,
    origin.sourceRef,
    origin.turnRef
  )
  return !!current && current.run.id === origin.scheduledRun.id && current.plan.delivery !== 'silent'
}
