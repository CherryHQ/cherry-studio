import { createHash } from 'node:crypto'
import { buffer } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'

import { getToolName, isToolUIPart } from 'ai'
import { and, desc, eq, isNotNull, isNull, ne } from 'drizzle-orm'
import * as z from 'zod'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { type AgentTaskRunRow, agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { readMaterialPartsTx } from '@data/services/assistantMaterials'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { readPaWorkspaceFileTx } from '@main/ai/messages/coordinatorAttachments'
import { PA_OBSERVATION_RECORD_TOOL } from '@main/ai/toolApproval/readonlyEventPolicy'
import { openPersonalAssistantWorkspaceFile } from '@main/services/file'
import { openReadableFileSnapshot } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { type PaPlan, readPaPlan } from '@shared/data/api/schemas/paSchedules'
import { FileEntryIdSchema } from '@shared/data/types/file'

import { verifyPaPlanTx } from './paSchedulePolicy'
import { readScheduledTurnTx } from './paScheduleRuns'

const MAX_SOURCE_BYTES = 128 * 1024
const EvidenceSchema = z.strictObject({
  sourceKey: z.string(),
  readRefs: z.array(z.string()),
  callId: z.string().optional()
})

type ObservationTurn = {
  sessionId: string
  inputId: string
  assistantMessageId: string
  checkPermission?: () => boolean
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Schedule observation source or run')
}

function sourceKey(plan: PaPlan): string {
  const sources = plan.sources
    .map(({ ref, sessionId, sourceRef, fileEntryId, workspaceFileId }) =>
      JSON.stringify([ref, sessionId, sourceRef, fileEntryId, workspaceFileId])
    )
    .sort()
  return createHash('sha256')
    .update(
      JSON.stringify([
        plan.workspaceId,
        plan.ownerSessionId,
        plan.targetSessionId,
        plan.targetAgentId,
        plan.targetEnvironmentId,
        plan.targetCheckoutIdentity,
        plan.targetAuthoritySessionId,
        plan.targetWorkspaceId,
        plan.targetGrantId,
        plan.targetBranch,
        plan.targetWorkRef,
        sources
      ])
    )
    .digest('hex')
}

function readEvidence(run: AgentTaskRunRow) {
  if (!run.observationRef) return
  try {
    const parsed = EvidenceSchema.safeParse(JSON.parse(run.observationRef))
    return parsed.success ? parsed.data : undefined
  } catch {
    return
  }
}

export function beforeStartPaInitialization(tx: DbOrTx, run: AgentTaskRunRow, plan: PaPlan): boolean {
  if (run.operationKind !== 'initialize') return true
  if (!plan.observeOnCreate || plan.execution === 'remind' || !plan.sources.length || !plan.targetSessionId)
    return false
  return Boolean(
    tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .innerJoin(agentTable, eq(agentSessionTable.agentId, agentTable.id))
      .where(
        and(
          eq(agentSessionTable.id, plan.targetSessionId),
          eq(agentTable.id, run.agentId),
          eq(agentTable.type, 'pi-durable'),
          isNull(agentTable.deletedAt),
          isNull(agentSessionTable.deletedAt)
        )
      )
      .get()
  )
}

function readLiveObservationTx(tx: DbOrTx, turn: ObservationTurn) {
  if (turn.checkPermission?.() === false) return
  const current = readScheduledTurnTx(tx, turn.sessionId, turn.inputId, turn.assistantMessageId)
  const schedule = current && jobScheduleService.getByIdTx(tx, current.run.taskId)
  if (
    !current ||
    !schedule ||
    !verifyPaPlanTx(tx, schedule, current.plan) ||
    current.run.status !== 'running' ||
    !current.plan.sources.length ||
    !beforeStartPaInitialization(tx, current.run, current.plan)
  )
    return
  return current
}

function liveObservation(tx: DbOrTx, turn: ObservationTurn) {
  return readLiveObservationTx(tx, turn) ?? unavailable()
}

export function readLivePaObservationTurn(turn: ObservationTurn) {
  const current = readLiveObservationTx(application.get('DbService').getDb(), turn)
  if (!current || current.plan.execution === 'remind') return
  return { runId: current.run.id, initializing: current.run.operationKind === 'initialize' }
}

export function listPaObservationSources(turn: ObservationTurn) {
  const { plan } = liveObservation(application.get('DbService').getDb(), turn)
  return plan.sources.map(({ ref, name }) => ({ ref, name }))
}

export function isActivePaInitialization(sessionId: string): boolean {
  const assistantId = application.getExisting('AgentSessionRuntimeService')?.getLiveAssistantMessageId?.(sessionId)
  if (!assistantId) return false
  const tx = application.get('DbService').getDb()
  return Boolean(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.targetSessionId, sessionId),
          eq(runs.assistantMessageId, assistantId),
          eq(runs.operationKind, 'initialize')
        )
      )
      .get()
  )
}

function writeEvidenceTx(
  tx: DbOrTx,
  run: AgentTaskRunRow,
  evidence: z.infer<typeof EvidenceSchema>,
  observedAt?: number
): boolean {
  return (
    tx
      .update(runs)
      .set({ observationRef: JSON.stringify(evidence), observedAt })
      .where(and(eq(runs.id, run.id), eq(runs.status, 'running'), isNull(runs.observedAt)))
      .run().changes > 0
  )
}

/** Open the authorized source by plan-local ref, then recheck current authority before the bytes leave Main. */
export async function readPaObservationSource(
  turn: ObservationTurn,
  ref: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted()
  const db = application.get('DbService')
  const initial = liveObservation(db.getDb(), turn)
  const source = initial.plan.sources.find((item) => item.ref === ref)
  if (!source) return unavailable()
  let text: string
  const workspace = source.workspaceFileId
    ? readPaWorkspaceFileTx(db.getDb(), source, initial.plan.workspaceId)
    : undefined
  try {
    const live = workspace && (await openPersonalAssistantWorkspaceFile(workspace.workspacePath, workspace.grant))
    const snapshot =
      live?.opened ??
      (await openReadableFileSnapshot(
        application.get('FileManager').getPhysicalPath(FileEntryIdSchema.parse(source.fileEntryId))
      ))
    try {
      if (snapshot.size > MAX_SOURCE_BYTES) return unavailable()
      const bytes = await buffer(snapshot.createReadStream())
      if (bytes.length !== snapshot.size) return unavailable()
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) return unavailable()
    } finally {
      await snapshot.close()
    }
    live?.assertCurrent()
  } catch {
    signal?.throwIfAborted()
    return unavailable()
  }
  signal?.throwIfAborted()
  const recheck = (tx: DbOrTx) => {
    const { plan, run } = liveObservation(tx, turn)
    if (run.id !== initial.run.id || !isDeepStrictEqual(plan, initial.plan)) unavailable()
    if (workspace && !isDeepStrictEqual(workspace, readPaWorkspaceFileTx(tx, source, plan.workspaceId))) unavailable()
    return run
  }
  if (!initial.plan.observeOnCreate) {
    recheck(db.getDb())
    return text
  }
  db.withWriteTx((tx) => {
    const run = recheck(tx)
    const key = sourceKey(initial.plan)
    const old = readEvidence(run)
    if (old && old.sourceKey !== key) unavailable()
    if (run.observedAt === null)
      writeEvidenceTx(tx, run, { sourceKey: key, readRefs: [...new Set([...(old?.readRefs ?? []), ref])] })
  })
  return text
}

/** A completed run supplies a baseline only after every currently approved source was actually read. */
export function recordPaObservation(turn: ObservationTurn, callId: string): void {
  application.get('DbService').withWriteTx((tx) => {
    const { plan, run } = liveObservation(tx, turn)
    if (!plan.observeOnCreate) unavailable()
    const evidence = readEvidence(run)
    if (
      !evidence ||
      evidence.sourceKey !== sourceKey(plan) ||
      plan.sources.some(({ ref }) => !evidence.readRefs.includes(ref))
    )
      unavailable()
    if (run.observedAt !== null) {
      if (evidence.callId === callId) return
      return unavailable()
    }
    if (
      run.operationKind === 'initialize' &&
      successfulObservations(tx, run.taskId, run.id).some(
        (prior) => prior.operationKind !== 'initialize' && readEvidence(prior)?.sourceKey === evidence.sourceKey
      )
    )
      return
    if (!writeEvidenceTx(tx, run, { ...evidence, callId }, Date.now())) unavailable()
  })
}

function successfulObservations(tx: DbOrTx, taskId: string, currentRunId?: string) {
  return tx
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        isNotNull(runs.planRevision),
        eq(runs.status, 'completed'),
        isNotNull(runs.observedAt),
        isNotNull(runs.observationRef),
        currentRunId ? ne(runs.id, currentRunId) : undefined
      )
    )
    .orderBy(desc(runs.observedAt), desc(runs.id))
    .all()
}

function observationTextTx(tx: DbOrTx, run: AgentTaskRunRow, callId: string): string | undefined {
  if (!run.targetSessionId || !run.assistantMessageId) return
  const message = tx
    .select({ id: agentSessionMessageTable.id })
    .from(agentSessionMessageTable)
    .where(
      and(
        eq(agentSessionMessageTable.sessionId, run.targetSessionId),
        eq(agentSessionMessageTable.id, run.assistantMessageId),
        eq(agentSessionMessageTable.status, 'success'),
        eq(agentSessionMessageTable.role, 'assistant')
      )
    )
    .get()
  if (!message) return
  const part = readMaterialPartsTx(tx, run.targetSessionId, message.id).find(
    (part) =>
      isToolUIPart(part) &&
      part.state === 'output-available' &&
      part.toolCallId === callId &&
      getToolName(part) === PA_OBSERVATION_RECORD_TOOL
  )
  if (!part || !isToolUIPart(part)) return
  const observation = z.object({ observation: z.string().min(1).max(16_000) }).safeParse(part.input)
  return observation.success ? observation.data.observation : undefined
}

/** Check the exact source evidence and persisted tool result before successful settlement. */
export function completePaObservationTx(
  tx: DbOrTx,
  run: AgentTaskRunRow,
  plan: PaPlan
): { observedAt: number; resultRef: string } | null {
  if (
    !plan.observeOnCreate ||
    run.planRevision !== plan.revision ||
    run.targetSessionId !== plan.targetSessionId ||
    !run.assistantMessageId ||
    run.observedAt === null
  )
    return null
  const schedule = jobScheduleService.getByIdTx(tx, run.taskId)
  const current = schedule && readPaPlan(schedule.metadata)
  if (
    !schedule ||
    !current?.observeOnCreate ||
    current.removed ||
    current.revision !== plan.revision ||
    current.targetAgentId !== run.agentId
  )
    return null
  const evidence = readEvidence(run)
  if (
    !evidence?.callId ||
    evidence.sourceKey !== sourceKey(current) ||
    current.sources.some(({ ref }) => !evidence.readRefs.includes(ref)) ||
    !observationTextTx(tx, run, evidence.callId)
  )
    return null
  return { observedAt: run.observedAt, resultRef: run.assistantMessageId }
}

export function firstPaObservedAtTx(tx: DbOrTx, taskId: string, plan: PaPlan): number | undefined {
  if (!plan.observeOnCreate) return
  const key = sourceKey(plan)
  return (
    successfulObservations(tx, taskId).findLast((run) => readEvidence(run)?.sourceKey === key)?.observedAt ?? undefined
  )
}

export function previousObservation(runId: string): { runId: string; observedAt: number; resultRef: string } | null {
  const tx = application.get('DbService').getDb()
  const run = agentTaskRunService.getManagedRunTx(tx, runId)
  if (!run || run.operationKind === 'initialize') return null
  const schedule = jobScheduleService.getByIdTx(tx, run.taskId)
  const plan = schedule && readPaPlan(schedule.metadata)
  if (!schedule || !plan || plan.revision !== run.planRevision || !verifyPaPlanTx(tx, schedule, plan)) return null
  return priorPaObservationTx(tx, run, plan)
}

export function priorPaObservationTx(tx: DbOrTx, run: AgentTaskRunRow, plan: PaPlan) {
  if (!plan.observeOnCreate) return null
  const key = sourceKey(plan)
  const cutoff = run.startedAt ?? run.scheduledAt
  const prior = successfulObservations(tx, run.taskId, run.id).find(
    (candidate) =>
      candidate.targetSessionId === plan.targetSessionId &&
      candidate.observedAt! <= cutoff &&
      readEvidence(candidate)?.sourceKey === key
  )
  if (!prior || !prior.assistantMessageId || prior.observedAt === null) return null
  const callId = readEvidence(prior)?.callId
  if (!callId || !observationTextTx(tx, prior, callId)) return null
  return { runId: prior.id, observedAt: prior.observedAt, resultRef: prior.assistantMessageId }
}

/** Resolve only the prior observation available to this specific current run. */
export function readPreviousObservationText(runId: string, resultRef: string): string | null {
  const current = previousObservation(runId)
  if (!current || current.resultRef !== resultRef) return null
  const tx = application.get('DbService').getDb()
  const prior = agentTaskRunService.getManagedRunTx(tx, current.runId)
  const callId = prior && readEvidence(prior)?.callId
  return prior && callId ? (observationTextTx(tx, prior, callId) ?? null) : null
}

/** Only the authorized current execution may request its prior comparable observation. */
export function readPreviousPaObservation(turn: ObservationTurn): { text: string; observedAt: number } | null {
  const { plan, run } = liveObservation(application.get('DbService').getDb(), turn)
  if (!plan.observeOnCreate || run.operationKind === 'initialize') return unavailable()
  const prior = previousObservation(run.id)
  const text = prior && readPreviousObservationText(run.id, prior.resultRef)
  return prior && text !== null ? { text, observedAt: prior.observedAt } : null
}
