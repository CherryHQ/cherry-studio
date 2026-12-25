import { buffer } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'

import { and, eq, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { type AgentTaskRunRow, agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import type { DbOrTx } from '@data/db/types'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { withFileReferences } from '@main/ai/messages/assistantFileAttachments'
import { readPaWorkspaceFileTx } from '@main/ai/messages/coordinatorAttachments'
import { openPersonalAssistantWorkspaceFile } from '@main/services/file'
import { openReadableFileSnapshot } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import { FileEntryIdSchema } from '@shared/data/types/file'

import { verifyPaPlanTx } from './paSchedulePolicy'
import { readScheduledTurnTx } from './paScheduleRuns'

const MAX_SOURCE_BYTES = 128 * 1024

type ObservationTurn = {
  sessionId: string
  inputId: string
  assistantMessageId: string
  checkPermission?: () => boolean
}

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Schedule observation source or run')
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

export function paScheduleSourceReferences(plan: PaPlan) {
  return withFileReferences(plan.sources).map(({ ref, source }) => ({ ref, name: source.name }))
}

export function listPaObservationSources(turn: ObservationTurn) {
  const { plan } = liveObservation(application.get('DbService').getDb(), turn)
  return paScheduleSourceReferences(plan)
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

/** Open the authorized source by plan-local ref, then recheck current authority before the bytes leave Main. */
export async function readPaObservationSource(
  turn: ObservationTurn,
  ref: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted()
  const db = application.get('DbService')
  const initial = liveObservation(db.getDb(), turn)
  const source = withFileReferences(initial.plan.sources).find(
    (item) => item.ref === ref || item.source.ref === ref
  )?.source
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
  const tx = db.getDb()
  const { plan, run } = liveObservation(tx, turn)
  if (run.id !== initial.run.id || !isDeepStrictEqual(plan, initial.plan)) unavailable()
  if (workspace && !isDeepStrictEqual(workspace, readPaWorkspaceFileTx(tx, source, plan.workspaceId))) unavailable()
  return text
}
