import { createHash } from 'node:crypto'

import { omit } from 'es-toolkit'

import { application } from '@application'
import { readMaterialSourcePartsTx } from '@data/services/assistantMaterials'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { applyPaPlanChange, listPaPlansTx } from '@main/ai/agents/paScheduleManagement'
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
import { assertCoordinatorTurn, coordinatorRef, type TrustedTurn } from './paAccess'

export type ModelPlanCreate = Omit<PlanInput, 'id' | 'expectedRevision' | 'workspaceId' | 'ownerWorkRef' | 'target'> & {
  project?: string
  ownerWork?: string
  target?: { kind: 'work' | 'session'; ref: string } | { kind: 'coordinator'; project?: string }
}

export type ModelPlanChange = {
  plan: string
  expectedRevision: number
  action: PlanChangeAction
  quote: string
  patch?: PlanEditPatch
}

function globalPlanTurn(origin: TrustedTurn) {
  if (!isPaSchedulingEnabled()) throw DataApiErrorFactory.notFound('Personal Assistant schedules')
  assertCoordinatorTurn(origin, { interactiveOnly: true })
  const db = application.get('DbService').getDb()
  const binding = pa.getGlobalBindingTx(db)
  if (binding?.mainSessionId !== origin.sessionId || binding.agentId !== origin.agentId)
    throw DataApiErrorFactory.notFound('Personal Assistant schedule authority')
  return { db, workspaceId: selectedProjectTx(db, origin) }
}

function reference(origin: TrustedTurn, id: string, revision: number) {
  return coordinatorRef('plan', origin.sessionId, origin.sourceRef, id, revision)
}

function modelCard(origin: TrustedTurn, plan: PlanCardData) {
  return {
    ...omit(plan, ['id', 'workspaceId', 'target']),
    ref: reference(origin, plan.id, plan.revision),
    ...(plan.workspaceId && {
      project: coordinatorRef('p', origin.sessionId, origin.sourceRef, plan.workspaceId, undefined)
    }),
    target: plan.target?.name
  }
}

export function listCoordinatorPlans(origin: TrustedTurn) {
  if (!isPaSchedulingEnabled()) return []
  const { db, workspaceId } = globalPlanTurn(origin)
  return listPaPlansTx(db, workspaceId).map((plan) => modelCard(origin, plan))
}

export function createCoordinatorPlan(origin: TrustedTurn, input: ModelPlanCreate) {
  const { workspaceId } = globalPlanTurn(origin)
  const { project, ownerWork, target, ...rest } = input
  const choices = project || ownerWork || target ? listWorkTargets(origin) : undefined
  const ownerWorkspace = choices?.workspace(project) ?? (rest.owner !== 'global' ? workspaceId : undefined)
  const fixed =
    target?.kind === 'work'
      ? { kind: 'work' as const, ref: choices!.work(target.ref)!.workRef }
      : target?.kind === 'session'
        ? { kind: 'session' as const, ref: choices!.session(target.ref)! }
        : target?.kind === 'coordinator'
          ? { kind: 'coordinator' as const, workspaceId: choices!.workspace(target.project) }
          : undefined
  const card = application.get('AgentJobsService').savePlan(origin, {
    ...rest,
    workspaceId: ownerWorkspace,
    ownerWorkRef: choices?.work(ownerWork)?.workRef,
    target: fixed
  })
  return modelCard(origin, card)
}

export function changeCoordinatorPlan(origin: TrustedTurn, input: ModelPlanChange) {
  const { db, workspaceId } = globalPlanTurn(origin)
  const { quote, action, expectedRevision, patch } = input
  if (
    !quote.trim() ||
    !readMaterialSourcePartsTx(db, origin).some((part) => part.type === 'text' && part.text.includes(quote))
  )
    throw DataApiErrorFactory.notFound('Schedule request')
  const card = listPaPlansTx(db, workspaceId).find(({ id }) => reference(origin, id, expectedRevision) === input.plan)
  if (!card || (action !== 'edit' && patch)) throw DataApiErrorFactory.notFound('Schedule reference')
  const operationId = createHash('sha256')
    .update(JSON.stringify([origin.sessionId, origin.sourceRef, card.id, expectedRevision]))
    .digest('hex')
  const change = PlanChangeInputSchema.parse({
    id: card.id,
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
  return result ? modelCard(origin, result) : { removed: true }
}
