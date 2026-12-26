import { createHash } from 'node:crypto'

import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { listOwnerScheduleRunStatus } from '@main/ai/agents/paScheduleAwareness'
import { applyPaPlanChange, listPaPlansTx } from '@main/ai/agents/paScheduleManagement'
import { InvalidPlanInputError } from '@main/ai/agents/paSchedulePlans'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  type PlanCardData,
  type PlanChangeAction,
  PlanChangeInputSchema,
  type PlanEditPatch,
  type PlanInput
} from '@shared/data/api/schemas/paSchedules'

import { listWorkTargets } from './coordinatorDispatch'
import { selectedProjectTx } from './coordinatorProjects'
import { assertCoordinatorTurn, type TrustedTurn } from './paAccess'

export type ModelPlanCreate = Omit<PlanInput, 'workspaceId' | 'ownerWorkRef' | 'ownerWorkRevision' | 'target'> & {
  workspace_id?: string
  owner_work_id?: string
  owner_work_revision?: number
  target?:
    | { kind: 'work'; work_id: string; expected_revision: number }
    | { kind: 'session'; session_id: string }
    | { kind: 'coordinator'; workspace_id?: string }
}

export type ModelPlanChange = {
  plan_id: string
  expected_revision: number
  action: Exclude<PlanChangeAction, 'edit'> | 'update'
  patch?: PlanEditPatch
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
  const { workspace_id: project, owner_work_id: ownerWork, owner_work_revision: revision, target, ...rest } = input
  if ((ownerWork === undefined) !== (revision === undefined)) throw new InvalidPlanInputError(['ownerWorkRevision'])
  const choices = project || ownerWork || target ? listWorkTargets(origin) : undefined
  // Preserve the selected project so PlanInputSchema can diagnose an incompatible global owner.
  const ownerWorkspace = choices?.workspace(project) ?? workspaceId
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
  const change = PlanChangeInputSchema.parse({
    id,
    action,
    expectedRevision,
    ...(patch && { patch }),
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
