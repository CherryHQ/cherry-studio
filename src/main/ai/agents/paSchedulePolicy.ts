import { isDeepStrictEqual } from 'node:util'

import type { DbOrTx } from '@data/db/types'
import { getAgentSessionHead, readAgentSessionAncestry } from '@data/services/agentSessionMessageTree'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assertProjectWorkAllowedTx, findProjectTx, readProjectTx } from '@data/services/assistantProjects'
import { projectWorkTitleTx } from '@data/services/AssistantPublicationService'
import { assistantWorkService as works } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { readPaPlanSourceTx } from '@main/ai/messages/coordinatorAttachments'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { t } from '@main/i18n'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { JobScheduleSnapshot } from '@shared/data/api/schemas/jobs'
import type { PaPlan, PlanInput, PlanReference } from '@shared/data/api/schemas/paSchedules'

function unavailable(): never {
  throw DataApiErrorFactory.notFound('Plan scope or target')
}

export function scopeAllowsPlanTx(tx: DbOrTx, plan: PaPlan, requestedWorkspaceId?: string): boolean {
  const global = pa.getGlobalBindingTx(tx)
  return Boolean(
    global &&
    plan.originSessionId === global.mainSessionId &&
    (requestedWorkspaceId === undefined || requestedWorkspaceId === plan.workspaceId) &&
    (plan.workspaceId === undefined || findProjectTx(tx, plan.workspaceId))
  )
}

function activeProject(tx: DbOrTx, workspaceId: string) {
  const project = readProjectTx(tx, workspaceId)
  if (project.scope.binding !== 'bound' || !project.mainSessionId || project.state !== 'active') unavailable()
  return { ...project, mainSessionId: project.mainSessionId }
}

function currentWork(tx: DbOrTx, ref: string, authority: string, workspaceId?: string) {
  const work = works.currentTx(tx, ref)
  if (!work || !works.isPublicTx(tx, work) || (workspaceId && work.workspaceId !== workspaceId)) unavailable()
  const request = works.verifyTx(tx, work, authority, work.sessionId)
  if (!branchContains(tx, work.sessionId, request.replyId ?? work.deliveryId)) unavailable()
  if (
    work.environmentId &&
    agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, work.environmentId, work.workspaceId) !==
      request.envelope.checkoutIdentity
  )
    unavailable()
  return work
}

function workspaceFor(tx: DbOrTx, actualWorkspace: string): string | undefined {
  assertProjectWorkAllowedTx(tx, actualWorkspace)
  return findProjectTx(tx, actualWorkspace)?.workspaceId
}

function branchContains(tx: DbOrTx, sessionId: string, anchor: string): boolean {
  const head = getAgentSessionHead(tx, sessionId)
  return head !== null && readAgentSessionAncestry(tx, sessionId, head).some(({ id }) => id === anchor)
}

function workTarget(
  tx: DbOrTx,
  originSessionId: string,
  request: Extract<NonNullable<PlanInput['target']>, { kind: 'work' | 'session' }>,
  workspaceId?: string
) {
  const work = request.kind === 'work' ? currentWork(tx, request.ref, originSessionId, workspaceId) : undefined
  if (request.kind === 'work' && request.expectedRevision !== undefined && request.expectedRevision !== work?.revision)
    unavailable()
  const sessionId = work?.sessionId ?? request.ref
  const target = works.resolveTargetTx(tx, originSessionId, sessionId, work)
  if (
    (!work && target.purpose !== 'ordinary') ||
    (workspaceId && target.workspaceId !== workspaceId) ||
    target.agentType !== 'pi-durable' ||
    !runtimeDriverRegistry.getAgentSessionDriver(target.agentType)
  )
    unavailable()

  const branch = getAgentSessionHead(tx, sessionId)
  if (!branch || (target.anchorId && !branchContains(tx, sessionId, target.anchorId))) unavailable()
  assertProjectWorkAllowedTx(tx, target.workspaceId)
  return {
    targetSessionId: sessionId,
    targetAgentId: target.agentId,
    targetWorkspaceId: target.workspaceId,
    targetEnvironmentId: target.environmentId ?? undefined,
    targetCheckoutIdentity: target.environmentId
      ? agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, target.environmentId, target.workspaceId)
      : undefined,
    targetWorkRef: work?.workRef,
    targetBranch: branch
  }
}

export function planTargetNameTx(tx: DbOrTx, plan: PaPlan): PlanReference | undefined {
  if (!plan.targetSessionId) return
  if (plan.execution === 'coordinate') {
    return {
      ref: plan.targetSessionId,
      name: plan.targetWorkspaceId
        ? activeProject(tx, plan.targetWorkspaceId).scope.name
        : t('agent.builtin.personal_assistant.name')
    }
  }
  const target = works.targetTx(tx, plan.targetSessionId)
  if (!target) return
  if (!plan.targetWorkRef) return { ref: target.sessionId, name: target.name }
  const work = currentWork(tx, plan.targetWorkRef, plan.targetAuthoritySessionId, plan.workspaceId)
  return { ref: work.workRef, name: plan.workspaceId ? projectWorkTitleTx(tx, work) : work.title }
}

function coordinatorTarget(tx: DbOrTx, reportSessionId: string, workspaceId?: string) {
  const sessionId = workspaceId ? activeProject(tx, workspaceId).mainSessionId : reportSessionId
  const binding = pa.getCoordinatorBindingTx(tx, sessionId)
  if (!binding) unavailable()
  return {
    targetSessionId: binding.mainSessionId,
    targetAgentId: binding.agentId,
    targetWorkspaceId: binding.workspaceId
  }
}

export function resolveOwnersTx(tx: DbOrTx, origin: TrustedTurn, input: PlanInput, selected: string | undefined) {
  const global = pa.getGlobalBindingTx(tx)
  const authority = pa.getCoordinatorBindingTx(tx, origin.sessionId)
  if (!global || authority?.agentId !== origin.agentId) unavailable()
  const ownerWork = input.ownerWorkRef ? currentWork(tx, input.ownerWorkRef, origin.sessionId, selected) : undefined
  const workspaceId = ownerWork ? workspaceFor(tx, ownerWork.workspaceId) : input.workspaceId
  if (
    (input.workspaceId && input.workspaceId !== workspaceId) ||
    (selected && selected !== workspaceId) ||
    (authority.workspaceId && authority.workspaceId !== workspaceId)
  )
    unavailable()
  const ownerSessionId =
    ownerWork?.sessionId ?? (workspaceId ? activeProject(tx, workspaceId).mainSessionId : global.mainSessionId)
  return {
    workspaceId,
    ownerSessionId,
    reportSessionId: origin.sessionId,
    ownerWorkRevision: ownerWork?.revision
  }
}

export function planTargetTx(
  tx: DbOrTx,
  origin: TrustedTurn,
  input: PlanInput,
  owners: Pick<ReturnType<typeof resolveOwnersTx>, 'workspaceId' | 'reportSessionId'>
) {
  if (input.target && input.target.kind !== 'coordinator')
    return workTarget(tx, origin.sessionId, input.target, owners.workspaceId)
  if (input.execution === 'coordinate')
    return coordinatorTarget(tx, owners.reportSessionId, input.target ? input.target.workspaceId : owners.workspaceId)
  return undefined
}

export function assertPaPlanScopeTx(tx: DbOrTx, plan: PaPlan): void {
  const global = pa.getGlobalBindingTx(tx)
  const authority = pa.getCoordinatorBindingTx(tx, plan.targetAuthoritySessionId)
  const report = pa.getCoordinatorBindingTx(tx, plan.reportSessionId)
  if (
    !global ||
    !authority ||
    !report ||
    plan.removed ||
    plan.reportSessionId !== plan.originSessionId ||
    (report.workspaceId && report.workspaceId !== plan.workspaceId) ||
    (authority.workspaceId && authority.workspaceId !== plan.workspaceId)
  )
    unavailable()
  if (plan.execution === 'remind' && plan.delivery === 'conditional') unavailable()
  if (plan.observeOnCreate && !plan.sources.length) unavailable()
  if (plan.workspaceId) agentWorkspaceService.getRowForSessionTx(tx, plan.workspaceId, { includeSystem: true })
  if (plan.targetWorkspaceId && plan.targetWorkspaceId !== plan.workspaceId)
    agentWorkspaceService.getRowForSessionTx(tx, plan.targetWorkspaceId, { includeSystem: true })
  if (plan.ownerWorkRef) {
    const work = currentWork(tx, plan.ownerWorkRef, plan.targetAuthoritySessionId, plan.workspaceId)
    if (!plan.workspaceId) {
      agentWorkspaceService.getRowForSessionTx(tx, work.workspaceId, { includeSystem: true })
      assertProjectWorkAllowedTx(tx, work.workspaceId)
    }
    if (
      work.sessionId !== plan.ownerSessionId ||
      (plan.workspaceId && workspaceFor(tx, work.workspaceId) !== plan.workspaceId)
    )
      unavailable()
  } else {
    const coordinator = plan.workspaceId ? activeProject(tx, plan.workspaceId).mainSessionId : global.mainSessionId
    if (plan.ownerSessionId !== coordinator) unavailable()
  }

  if (plan.execution === 'work') {
    const { targetBranch, targetSessionId } = plan
    if (!targetSessionId || !targetBranch || !branchContains(tx, targetSessionId, targetBranch)) unavailable()
    const target = workTarget(
      tx,
      plan.targetAuthoritySessionId,
      plan.targetWorkRef ? { kind: 'work', ref: plan.targetWorkRef } : { kind: 'session', ref: targetSessionId },
      plan.workspaceId
    )
    if (
      targetSessionId !== target.targetSessionId ||
      plan.targetAgentId !== target.targetAgentId ||
      plan.targetWorkspaceId !== target.targetWorkspaceId ||
      plan.targetEnvironmentId !== target.targetEnvironmentId ||
      plan.targetCheckoutIdentity !== target.targetCheckoutIdentity
    )
      unavailable()
  } else if (plan.execution === 'coordinate') {
    const target = coordinatorTarget(tx, plan.reportSessionId, plan.targetWorkspaceId)
    if (
      target.targetSessionId !== plan.targetSessionId ||
      target.targetAgentId !== plan.targetAgentId ||
      target.targetWorkspaceId !== plan.targetWorkspaceId ||
      (plan.workspaceId &&
        plan.workspaceId !== target.targetWorkspaceId &&
        (plan.owner !== 'project' ||
          plan.targetSessionId !== global.mainSessionId ||
          authority.mainSessionId !== global.mainSessionId))
    )
      unavailable()
  }

  for (const source of plan.sources) {
    const current = readPaPlanSourceTx(tx, source.sessionId, source.sourceRef, source.ref, plan.workspaceId)
    if (!isDeepStrictEqual(source, current)) unavailable()
  }
}

/** Runtime callers already own the schedule transaction and recheck current scope before claiming. */
export function verifyPaPlanTx(tx: DbOrTx, schedule: JobScheduleSnapshot, plan: PaPlan): boolean {
  if (schedule.type !== 'agent.task') return false
  try {
    assertPaPlanScopeTx(tx, plan)
    return true
  } catch (error) {
    if (
      isDataApiError(error) &&
      (error.code === ErrorCode.NOT_FOUND ||
        error.code === ErrorCode.CONFLICT ||
        error.code === ErrorCode.RESOURCE_LOCKED)
    )
      return false
    throw error
  }
}
