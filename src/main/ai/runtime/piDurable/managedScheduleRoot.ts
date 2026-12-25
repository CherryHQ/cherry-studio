import type { ConversationId, Storage } from '@earendil-works/pi-durable'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import {
  assertStoredSchedulePairTx,
  isManagedScheduleContext,
  requireManagedScheduleContextTx
} from '@data/services/managedScheduleContext'
import { assertScheduledReservationTx } from '@main/ai/agents/paScheduleAdmission'
import { assertOwnerScheduleWakeTx, ownerScheduleWakeRunIdTx } from '@main/ai/agents/paScheduleAwareness'
import { requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import { matchesDurableContext } from '@main/ai/agentSession/durableNativeContext'

import type { AgentRuntimeConnectInput } from '../types'

type ScheduleRequest = Pick<
  AgentRuntimeConnectInput,
  | 'sessionId'
  | 'managedSchedule'
  | 'headless'
  | 'permissionModeOverride'
  | 'managedScheduleWake'
  | 'managedScheduleInitialization'
>

export function confirmScheduleExecution(
  input: Pick<ScheduleRequest, 'managedSchedule' | 'managedScheduleWake'>,
  inputId: string
): void {
  const ref = input.managedSchedule
  if (!ref || input.managedScheduleWake || ref.inputMessageId !== inputId) return
  agentTaskRunService.markManagedExecutionStartedTx(
    application.get('DbService').getDb(),
    ref.runId,
    inputId,
    Date.now()
  )
}

export function requireScheduleRoot(input: ScheduleRequest, expected?: AgentSessionContextRow, bound = false) {
  const {
    sessionId,
    managedSchedule: ref,
    managedScheduleWake: wake,
    managedScheduleInitialization: initializing
  } = input
  if (!ref || !input.headless || input.permissionModeOverride)
    throw new Error('Scheduled input is missing its private execution profile')
  const tx = application.get('DbService').getDb()
  const { run } = (wake ? assertOwnerScheduleWakeTx : assertScheduledReservationTx)(tx, sessionId, ref.runId, ref)
  if (Boolean(initializing) !== (!wake && run.operationKind === 'initialize'))
    throw new Error('Scheduled input profile changed')
  const scope = requireScheduledScopeTx(tx, sessionId, ref.runId)
  const root = requireManagedScheduleContextTx(tx, sessionId, scope, ref.inputMessageId, ref.assistantMessageId)
  if (
    !isManagedScheduleContext(root) ||
    (expected &&
      (root.id !== expected.id ||
        root.durableStoreId !== expected.durableStoreId ||
        root.nativeThreadId !== expected.nativeThreadId)) ||
    (bound && (!root.nativeThreadId || messages.inputBinding(sessionId, ref.inputMessageId)?.contextId !== root.id))
  )
    throw new Error('Scheduled input has a different native root')
  return root
}

/** Reconcile an already finished native reply without reauthorizing the original action. */
export function assertRecordedScheduleReply(input: ScheduleRequest, expected: AgentSessionContextRow) {
  const { sessionId, managedSchedule: ref } = input
  if (!ref || !input.headless || input.permissionModeOverride)
    throw new Error('Scheduled reply has no authenticated binding')
  const tx = application.get('DbService').getDb()
  const root = contexts.contextTx(tx, expected.id)
  const marker = root.projectionState?.managedSchedule
  const run = agentTaskRunService.getManagedRunTx(tx, ref.runId)
  const wake = input.managedScheduleWake === true
  if (
    !run ||
    !marker ||
    marker.v !== 1 ||
    marker.taskId !== run.taskId ||
    marker.planRevision !== run.planRevision ||
    !root.nativeThreadId ||
    root.nativeThreadId !== expected.nativeThreadId ||
    root.durableStoreId !== expected.durableStoreId ||
    root.sessionId !== sessionId ||
    root.runtimeKind !== 'pi-durable' ||
    root.parentContextId ||
    Boolean(input.managedScheduleInitialization) !== (!wake && run.operationKind === 'initialize') ||
    (wake
      ? ownerScheduleWakeRunIdTx(tx, sessionId, ref.inputMessageId, ref.assistantMessageId) !== ref.runId
      : run.status !== 'running' ||
        run.targetSessionId !== sessionId ||
        run.inputMessageId !== ref.inputMessageId ||
        run.assistantMessageId !== ref.assistantMessageId)
  )
    throw new Error('Scheduled reply has a different native binding')
  assertStoredSchedulePairTx(tx, root, ref.inputMessageId, ref.assistantMessageId, ref.runId)
}

/** Only an authenticated in-flight input may restart the private scheduler. */
export async function verifyScheduledRecovery(
  input: AgentRuntimeConnectInput,
  context: AgentSessionContextRow,
  storage: Storage
) {
  if (!isManagedScheduleContext(context)) {
    if (input.managedSchedule || input.managedScheduleWake || input.managedScheduleInitialization)
      throw new Error('Scheduled input on a shared native root')
    return
  }
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context')
  const thread = Number(context.nativeThreadId) as ConversationId
  if (!input.managedSchedule || !(await matchesDurableContext(storage, thread, context.id, BACKGROUND_CONTEXT)))
    throw new Error('Missing scheduled recovery identity')
  const record = await storage.submissionByRequest(thread, input.managedSchedule.inputMessageId, BACKGROUND_CONTEXT)
  if (record?.type !== 'input' || record.status !== 'placed' || record.conversationId !== thread)
    throw new Error('Missing in-flight scheduled input')
  requireScheduleRoot(input, context, true)
  confirmScheduleExecution(input, input.managedSchedule.inputMessageId)
}
