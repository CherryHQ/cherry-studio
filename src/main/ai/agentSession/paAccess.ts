import { createHash } from 'node:crypto'

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { assertProjectClaimTx } from '@data/services/assistantAssignments'
import { readCoordinatedMaterialDeliveryTx } from '@data/services/assistantMaterials'
import { assertProjectWorkAllowedTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { readScheduledTurnTx } from '../agents/paScheduleRuns'
import type { CoordinatorFact } from '../agents/prompt/coordinatorPrompt'

export type SessionAccess =
  | { kind: 'ordinary' }
  | { kind: 'coordinator-input' }
  | { kind: 'work-card'; workRef: string }
  | { kind: 'authorized-delivery'; deliveryId: string; turnRef?: string }

export const ordinarySessionAccess = { kind: 'ordinary' } as const

/** The caller is a Main-owned entry point. Never pass through renderer-supplied access. */
export function assertSessionAccess(sessionId: string, access: SessionAccess): void {
  switch (access.kind) {
    case 'ordinary':
      if (personalAssistantService.isOrdinarySession(sessionId)) return
      break
    case 'coordinator-input': {
      const tx = application.get('DbService').getDb()
      const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
      if (!binding) break
      if (binding.workspaceId !== undefined) assertProjectWorkAllowedTx(tx, binding.workspaceId)
      return
    }
    case 'authorized-delivery': {
      const target = personalAssistantService.getDeliveryTarget(sessionId, access.deliveryId)
      if (
        !target?.envelope ||
        target.envelope.receiver.sessionId !== sessionId ||
        target.envelope.receiver.agentId !== target.agentId
      )
        break
      if (
        target.status !== 'accepted' &&
        !(target.status === 'delivering' && access.turnRef && target.turnRef === access.turnRef)
      )
        break
      const binding = personalAssistantService.getGlobalBinding()
      if (
        binding?.mainSessionId === target.envelope.sender.sessionId &&
        binding.agentId === target.envelope.sender.agentId
      )
        return
      break
    }
    case 'work-card':
      break
  }
  throw DataApiErrorFactory.notFound('Session', sessionId)
}

export function assertOrdinarySessionTopic(topicId: string): void {
  if (isAgentSessionTopic(topicId)) assertSessionAccess(extractAgentSessionId(topicId), ordinarySessionAccess)
}

/** Recheck the committed completion inside the same transaction that claims it. */
export function assertCoordinatorReceipt(sessionId: string, inputId: string, tx?: DbOrTx): void {
  personalAssistantService.assertCoordinatorClaimTx(tx ?? application.get('DbService').getDb(), sessionId, inputId)
}

export function coordinatorRef(type: string, sessionId: string, source: string, ...parts: unknown[]) {
  const hash = createHash('sha256')
    .update(JSON.stringify([sessionId, source, ...parts]))
    .digest('base64url')
  return type + hash.slice(0, 12)
}

export function coordinatorInputRef(sessionId: string, inputId: string) {
  return coordinatorRef('i', sessionId, inputId)
}

/** Read validated result facts for a native prompt. Historical facts grant no claim or turn access. */
export function readCoordinatorFacts(sessionId: string, inputId: string): readonly CoordinatorFact[] {
  const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, inputId)
  if (!receipt) {
    if (!personalAssistantService.isCoordinatorUserInput(sessionId, inputId)) return []
    const db = application.get('DbService').getDb()
    const binding = personalAssistantService.getCoordinatorBindingTx(db, sessionId)
    if (binding?.workspaceId && !personalAssistantService.isProjectUserInputTx(db, binding, inputId)) return []
    const selected = publications.selectionTx(db, sessionId, inputId)
    const project = publications.inputProjectTx(db, sessionId, inputId)
    const facts: CoordinatorFact[] = [{ kind: 'request', ref: coordinatorInputRef(sessionId, inputId) }]
    if (project)
      facts.push({
        kind: 'project',
        ref: coordinatorRef('p', sessionId, inputId, project.workspaceId, undefined),
        revision: project.revision
      })
    if (selected)
      facts.push({
        kind: 'assignment',
        ref: coordinatorRef('w', sessionId, inputId, selected.workRef, selected.expectedRevision),
        revision: selected.expectedRevision
      })
    return facts
  }
  const statuses = { success: 'completed', failed: 'failed', interrupted: 'cancelled', partial: 'partial' } as const
  const ref = receipt.workRef
    ? coordinatorRef(
        receipt.kind === 'start' || receipt.kind === 'review' ? 'd' : 'w',
        sessionId,
        inputId,
        receipt.workRef,
        receipt.revision
      )
    : receipt.requestId
  if (!receipt.outcome)
    return [
      { kind: 'request', ref: coordinatorInputRef(sessionId, inputId) },
      { kind: 'pending', ref }
    ]
  return [{ kind: 'result', ref, status: statuses[receipt.outcome] }]
}

const trustedTurnBrand = Symbol('trusted-turn')
const issuedTurns = new WeakMap<object, boolean>()

type TurnIdentity<Permission> = {
  agentId: string
  sessionId: string
  contextId: string
  nativeRoot: string
  turnRef: string
  sourceRef: string
  sourceRefs?: readonly string[]
  scheduledRun?: Readonly<{
    id: string
    taskId: string
    operationKind: 'initialize' | 'manual' | null
    execution: 'work' | 'coordinate'
  }>
  checkPermission?: () => boolean
  permission: Permission
}

export type TrustedTurn<Permission = unknown> = Readonly<TurnIdentity<Permission>> & { [trustedTurnBrand]: true }

type LiveTurn<Permission> = TurnIdentity<Permission> & { headless: boolean }

/** The Pi tool host supplies its actual root thread and original permission reference for the live call. */
export function createTrustedTurn<Permission extends object>(
  live: LiveTurn<Permission>
): TrustedTurn<Permission> | undefined {
  const { agentId, sessionId, contextId, nativeRoot, turnRef, sourceRef, permission, headless } = live
  if (live.checkPermission && !live.checkPermission()) return undefined
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const active = runtime?.inspect(sessionId)
  if (!runtime || active?.status !== 'active' || active.assistantMessageId !== turnRef) return undefined
  if (runtime.getInteractionState(sessionId, contextId).currentTurn !== (headless ? 'headless' : 'interactive'))
    return undefined

  const source = personalAssistantService.getPiTurnSource(live)
  if (!source || source.data.locallyHandled || source.data.stagedFollowup || source.data.wakeupKind) return undefined

  const scheduled = headless
    ? readScheduledTurnTx(application.get('DbService').getDb(), sessionId, sourceRef, turnRef)
    : null
  if (source.data.managedScheduleRunId && source.data.managedScheduleRunId !== scheduled?.run.id) return undefined
  try {
    if (scheduled) {
      const { execution, targetAgentId } = scheduled.plan
      if (
        source.envelope ||
        source.status !== null ||
        source.inReplyTo !== null ||
        targetAgentId !== agentId ||
        execution === 'remind' ||
        (execution === 'coordinate'
          ? source.purpose !== 'coordinator'
          : source.purpose !== 'ordinary' && source.purpose !== 'worker')
      )
        return undefined
    } else if (source.purpose === 'coordinator') {
      const tx = application.get('DbService').getDb()
      const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
      if (!binding || binding.agentId !== agentId) return undefined
      if (headless) {
        const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, sourceRef, tx)
        if (receipt?.status !== 'delivering' || receipt.turnRef !== turnRef) return undefined
        // A receipt already claimed before pausing may still settle at its original outlet.
        if (binding.workspaceId && !personalAssistantService.projectTurnTx(tx, sessionId, sourceRef, turnRef)) {
          const work = assistantWorkService.byDeliveryTx(tx, receipt.requestId)
          if (
            !work ||
            work.ownerSessionId !== sessionId ||
            work.parentDeliveryId ||
            !personalAssistantService.isProjectUserInputTx(tx, binding, work.sourceId)
          )
            return undefined
        }
      } else {
        if (source.envelope || source.status !== null || source.inReplyTo !== null) return undefined
        if (binding.workspaceId) {
          if (!personalAssistantService.isProjectUserInputTx(tx, binding, sourceRef)) return undefined
          assertProjectWorkAllowedTx(tx, binding.workspaceId)
        }
      }
    } else if (source.purpose === 'worker' || (source.purpose === 'ordinary' && source.envelope?.coordinated)) {
      if (
        !headless ||
        source.status !== 'delivering' ||
        source.deliveryTurnRef !== turnRef ||
        source.inReplyTo !== null
      )
        return undefined
      if (source.envelope?.coordinated) {
        const tx = application.get('DbService').getDb()
        const work = assistantWorkService.byDeliveryTx(tx, sourceRef)
        const binding = work && personalAssistantService.getCoordinatorBindingTx(tx, work.ownerSessionId)
        if (!work || !binding || source.envelope.sender.agentId !== binding.agentId || work.agentId !== agentId)
          return undefined
        personalAssistantService.assertWorkDeliveryTx(tx, sessionId, sourceRef, 'delivering')
      } else assertSessionAccess(sessionId, { kind: 'authorized-delivery', deliveryId: sourceRef, turnRef })
    } else {
      return undefined
    }
  } catch (error) {
    if (
      isDataApiError(error) &&
      [ErrorCode.NOT_FOUND, ErrorCode.CONFLICT, ErrorCode.RESOURCE_LOCKED].some((code) => code === error.code)
    )
      return undefined
    throw error
  }

  const turn = Object.freeze({
    agentId,
    sessionId,
    contextId,
    nativeRoot,
    turnRef,
    sourceRef,
    ...(live.sourceRefs && { sourceRefs: Object.freeze([...live.sourceRefs]) }),
    ...(scheduled &&
      scheduled.plan.execution !== 'remind' && {
        scheduledRun: Object.freeze({
          id: scheduled.run.id,
          taskId: scheduled.run.taskId,
          operationKind: scheduled.run.operationKind,
          execution: scheduled.plan.execution
        })
      }),
    ...(live.checkPermission && { checkPermission: live.checkPermission }),
    permission,
    [trustedTurnBrand]: true as const
  })
  issuedTurns.set(turn, headless)
  return turn
}

/** Revalidate the delivery on each lookup. Its original owner can be idle while the worker runs. */
export function resolveWorkerApprovalRoute(
  live: Pick<TurnIdentity<unknown>, 'agentId' | 'sessionId' | 'contextId' | 'nativeRoot' | 'turnRef'>
):
  | {
      ownerSessionId: string
      deliveryId: string
      rootDeliveryId: string
      source: { workTitle: string; agentName: string }
    }
  | undefined {
  const tx = application.get('DbService').getDb()
  const delivery = readCoordinatedMaterialDeliveryTx(tx, live.sessionId, live.turnRef)
  if (delivery?.delivery?.replyPolicy !== 'completion') return
  const work = assistantWorkService.byDeliveryTx(tx, delivery.id)
  if (!work || !assistantWorkService.isPublicTx(tx, work)) return
  try {
    // Trusted turns check the current revision, linked-session grant and checkout, including parent revisions.
    if (!createTrustedTurn({ ...live, headless: true, sourceRef: delivery.id, permission: live })) return
    assertProjectClaimTx(tx, work, false)
    const root = work.parentDeliveryId ? assistantWorkService.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!root || !personalAssistantService.isCoordinatorUserInput(root.ownerSessionId, root.sourceId, tx)) return
    if (work.parentDeliveryId) {
      const receipt = personalAssistantService.readCoordinatorReceipt(work.ownerSessionId, work.sourceId, tx)
      if (!receipt || receipt.status === 'accepted') return
      const source = assistantWorkService.byDeliveryTx(tx, receipt.requestId)
      if (!source || (source.parentDeliveryId ?? source.deliveryId) !== root.deliveryId) return
    }
    const agentName = agentService.getNameIncludingDeletedTx(tx, live.agentId)
    if (!agentName) return
    return {
      ownerSessionId: root.ownerSessionId,
      rootDeliveryId: root.deliveryId,
      deliveryId: work.deliveryId,
      source: { workTitle: work.title, agentName }
    }
  } catch (error) {
    if (isDataApiError(error)) return
    throw error
  }
}

/** Check the precise Main-issued object again after any asynchronous preparation. */
export function assertScheduledToolTurn(turn: TrustedTurn) {
  const headless = issuedTurns.get(turn)
  if (
    !headless ||
    !turn.scheduledRun ||
    !turn.permission ||
    typeof turn.permission !== 'object' ||
    !turn.checkPermission ||
    !turn.checkPermission()
  )
    throw DataApiErrorFactory.notFound('Schedule turn')
  const live = createTrustedTurn({ ...turn, headless, permission: turn.permission })
  if (live?.scheduledRun?.id !== turn.scheduledRun.id) throw DataApiErrorFactory.notFound('Schedule turn')
  return live.scheduledRun
}

export function assertCoordinatorTurn(turn: TrustedTurn, options?: { interactiveOnly?: boolean }): void {
  const headless = issuedTurns.get(turn)
  if (
    headless === undefined ||
    (options?.interactiveOnly && headless) ||
    !turn.permission ||
    typeof turn.permission !== 'object' ||
    !createTrustedTurn({ ...turn, headless, permission: turn.permission }) ||
    !personalAssistantService.getCoordinatorBinding(turn.sessionId) ||
    (turn.scheduledRun &&
      (turn.scheduledRun.execution !== 'coordinate' || turn.scheduledRun.operationKind === 'initialize'))
  )
    throw DataApiErrorFactory.notFound('Coordinator turn')
}

/** Recheck the immutable native-turn evidence against the current persisted schedule authorization. */
export function readScheduledCoordinateTx(tx: DbOrTx, origin: TrustedTurn) {
  if (!origin.scheduledRun) throw DataApiErrorFactory.notFound('Scheduled coordinator')
  assertCoordinatorTurn(origin)
  const source = personalAssistantService.readScheduledWorkSourceTx(tx, origin.sessionId, origin.sourceRef)
  if (!source || source.run.id !== origin.scheduledRun.id || source.run.assistantMessageId !== origin.turnRef)
    throw DataApiErrorFactory.notFound('Scheduled coordinator')
  return source
}

export function assertScheduledDispatchTx(tx: DbOrTx, origin: TrustedTurn) {
  const source = readScheduledCoordinateTx(tx, origin)
  if (source.run.reasonCode === 'awaiting-work' || source.run.reasonCode === 'reviewing-work')
    throw DataApiErrorFactory.resourceLocked('Schedule', source.run.taskId, 'paused dispatch')
  return source
}

export function mayDispatchScheduledWork(tx: DbOrTx, origin: TrustedTurn, tool: string): boolean {
  if (tool !== 'dispatch_work' && tool !== 'coordinate_project') return false
  try {
    const { plan } = assertScheduledDispatchTx(tx, origin)
    return (
      tool === 'dispatch_work' ||
      (plan.workspaceId !== undefined &&
        personalAssistantService.getGlobalBindingTx(tx)?.mainSessionId === origin.sessionId)
    )
  } catch (error) {
    if (isDataApiError(error)) return false
    throw error
  }
}
