import { and, eq, isNull, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import {
  type AgentSessionPurpose,
  agentSessionTable,
  ordinarySessionPurposeFilter
} from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  type AssistantWorkRow,
  assistantProjectTable as projects,
  personalAssistantTable
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { Emitter } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import {
  AgentSessionDeliveryEnvelopeSchema,
  type AgentSessionDeliveryEnvelope,
  type AgentSessionDeliveryIdentity
} from '@shared/ai/agentSessionDelivery'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { readPaPlan } from '@shared/data/api/schemas/paSchedules'
import type {
  CoordinatorBindingStatus,
  CreateManagedProject,
  EnableProject,
  PersonalAssistantBinding,
  ProjectScope,
  ResolveProjectRuleProposal,
  UpdateProject
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

import definition from '../../../../resources/builtin-agents/personal-assistant/agent.json'
import { agentService } from './AgentService'
import { readAgentSessionAncestry } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'
import { agentTaskRunService } from './AgentTaskRunService'
import { agentWorkspaceService as workspaces } from './AgentWorkspaceService'
import {
  advanceProjectRevisionTx,
  assertProjectClaimTx,
  confirmedStartFailureTx,
  currentChildWorkTx,
  normalizePolicyOverride,
  readAssignmentTx
} from './assistantAssignments'
import { resolveProjectRuleProposal } from './assistantPlaybookProposals'
import {
  assertProjectWorkAllowedTx,
  type BindingInspection,
  inspectProjectBindingTx,
  findProjectTx,
  listActiveProjectCoordinatorIdsTx,
  listProjectsTx,
  projectForSessionTx,
  readProjectTx
} from './assistantProjects'
import { assistantWorkService as works } from './AssistantWorkService'
import { buildBuiltinAgentEnsureInput, parseBuiltinAgentDefaults } from './builtinAgentDefaults'
import { jobScheduleService } from './JobScheduleService'
import { coordinatorDispatchWorkspace } from './managedScheduleContext'

const inputMessages = agentSessionMessageTable
const replyMessages = alias(agentSessionMessageTable, 'reply')

function matchesIdentity(identity: AgentSessionDeliveryIdentity, sessionId: string, agentId: string): boolean {
  return identity.sessionId === sessionId && identity.agentId === agentId
}

function hasOtherDeliveryAuthority(
  envelope: AgentSessionDeliveryEnvelope,
  options?: { allowPermissionModeOverride?: boolean }
): boolean {
  return (
    envelope.wakeupKind !== undefined ||
    envelope.scheduledRun !== undefined ||
    envelope.autoApproveHeadlessTools !== undefined ||
    envelope.readonlyEventTurn !== undefined ||
    (!options?.allowPermissionModeOverride && envelope.permissionModeOverride !== undefined)
  )
}

function readDelivery(db: DbOrTx, sessionId: string, id: string) {
  const row = db
    .select({
      status: inputMessages.deliveryStatus,
      turnRef: inputMessages.deliveryTurnRef,
      requestId: inputMessages.deliveryInReplyTo,
      senderSessionId: inputMessages.deliverySenderSessionId,
      replyId: inputMessages.replyId,
      data: inputMessages.data,
      envelope: inputMessages.delivery,
      agentId: agentTable.id,
      purpose: agentSessionTable.purpose
    })
    .from(inputMessages)
    .innerJoin(agentSessionTable, eq(agentSessionTable.id, inputMessages.sessionId))
    .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
    .where(
      and(
        eq(inputMessages.id, id),
        eq(inputMessages.sessionId, sessionId),
        isNull(agentSessionTable.deletedAt),
        isNull(agentTable.deletedAt),
        eq(inputMessages.role, 'user'),
        eq(inputMessages.status, 'success')
      )
    )
    .get()
  const envelope = AgentSessionDeliveryEnvelopeSchema.safeParse(row?.envelope)
  if (!row || !envelope.success || row.senderSessionId !== envelope.data.sender.sessionId) return undefined
  return { ...row, envelope: envelope.data, replyAnchor: row.data.deliveryReplyAnchor }
}

function readReply(db: DbOrTx, sessionId: string, id: string) {
  return db
    .select({ status: replyMessages.status })
    .from(replyMessages)
    .where(and(eq(replyMessages.id, id), eq(replyMessages.sessionId, sessionId), eq(replyMessages.role, 'assistant')))
    .get()
}

export type CoordinatorBinding = PersonalAssistantBinding & { workspaceId?: string }

class PersonalAssistantService {
  private readonly workAccessChanged = new Emitter<{ resumed: boolean }>()
  readonly onWorkAccessChanged = this.workAccessChanged.event

  listProjects(): ProjectScope[] {
    return listProjectsTx(application.get('DbService').getDb())
  }

  resolveProject(workspaceId: string): ProjectScope {
    return readProjectTx(application.get('DbService').getDb(), workspaceId).scope
  }

  resolveProjectProposal(workspaceId: string, proposalId: string, input: ResolveProjectRuleProposal): ProjectScope {
    return resolveProjectRuleProposal(workspaceId, proposalId, input)
  }

  private insertProjectTx(
    tx: DbOrTx,
    workspaceId: string,
    instructions?: string,
    policyOverride?: UpdateProject['policyOverride']
  ) {
    workspaces.getRowByIdTx(tx, workspaceId)
    workspaces.assertNotDeleting(workspaceId)
    const normalizedPolicyOverride = normalizePolicyOverride(policyOverride)
    return (
      tx
        .insert(projects)
        .values({
          workspaceId,
          instructions,
          ...(normalizedPolicyOverride !== undefined ? { policyOverride: normalizedPolicyOverride } : {})
        })
        .onConflictDoNothing({ target: projects.workspaceId })
        .run().changes > 0
    )
  }

  private notifyProjectCreated(effects: DataApiDataChangeEffect[] = []) {
    notifyDataApiDataChange([
      { endpoint: '/pa/scopes', kind: 'membership' },
      { endpoint: '/pa/conversation' },
      { endpoint: '/pa/works', kind: 'membership' },
      { endpoint: '/pa/works/:id' },
      ...effects
    ])
  }

  enableProject({ workspaceId }: EnableProject): ProjectScope {
    const result = application.get('DbService').withWriteTx((tx) => {
      const created = this.insertProjectTx(tx, workspaceId)
      return { created, scope: readProjectTx(tx, workspaceId).scope }
    })
    if (result.created) this.notifyProjectCreated()
    return result.scope
  }

  createManagedProjectTx(tx: DbOrTx, request: CreateManagedProject, directory: string): ProjectScope {
    const { id: workspaceId } = workspaces.createManagedProjectWorkspaceTx(tx, directory, { name: request.name })
    tx.insert(projects)
      .values({ workspaceId, managed: true, operationKey: request.operationKey, createdName: request.name })
      .run()
    return readProjectTx(tx, workspaceId).scope
  }

  updateProject(workspaceId: string, input: UpdateProject): ProjectScope {
    if (input.expectedRevision === 0) {
      const { scope, effects } = application.get('DbService').withWriteTx((tx) => {
        if (!input.instructions?.trim() || input.state !== undefined)
          throw DataApiErrorFactory.validation({ instructions: ['Provide instructions to create a project.'] })
        if (!this.insertProjectTx(tx, workspaceId, input.instructions, input.policyOverride ?? null))
          throw DataApiErrorFactory.conflict('The project has changed.', 'Project')
        const update = input.name === undefined ? undefined : workspaces.updateTx(tx, workspaceId, { name: input.name })
        return { scope: readProjectTx(tx, workspaceId).scope, effects: update?.effects }
      })
      const createEffects: DataApiDataChangeEffect[] = [
        ...(effects ?? []),
        ...(input.policyOverride !== undefined ? [{ endpoint: '/pa/settings' as const }] : [])
      ]
      this.notifyProjectCreated(createEffects)
      return scope
    }
    const jobs = application.getExisting('AgentJobsService')
    const { scope, update, resumed, scheduleIds } = application.get('DbService').withWriteTx((tx) => {
      workspaces.assertNotDeleting(workspaceId)
      const current = readProjectTx(tx, workspaceId)
      if (input.expectedRevision !== current.revision)
        throw DataApiErrorFactory.conflict('The project has changed.', 'Project')
      advanceProjectRevisionTx(tx, current, input)
      const update = input.name === undefined ? undefined : workspaces.updateTx(tx, workspaceId, { name: input.name })
      const scope = readProjectTx(tx, workspaceId).scope
      const scheduleIds =
        jobs?.updateProjectPlanTimersTx(tx, workspaceId, current.scope.state, scope.state, Date.now()) ?? []
      return {
        scope,
        update,
        resumed: current.state !== 'active' && input.state === 'active',
        scheduleIds
      }
    })
    this.workAccessChanged.fire({ resumed })
    const effects: DataApiDataChangeEffect[] = [
      { endpoint: '/pa/scopes', kind: 'projection', entityIds: [workspaceId] }
    ]
    if (update?.renamed) effects.push(...update.effects)
    if (scheduleIds.length) jobs?.syncRecoveredProjectPlans(scheduleIds)
    if (jobs && (update?.renamed || scheduleIds.length > 0))
      effects.push({
        endpoint: '/pa/schedules',
        kind: 'projection',
        ...(!update?.renamed && { entityIds: scheduleIds })
      })
    effects.push(
      ...(input.policyOverride !== undefined ? [{ endpoint: '/pa/settings' as const }] : []),
      { endpoint: '/pa/conversation' },
      { endpoint: '/pa/works', kind: 'projection' },
      { endpoint: '/pa/works/:id' }
    )
    notifyDataApiDataChange(effects)
    return scope
  }

  /** Notify listeners (e.g. pending approval watchers) when accepting a rule proposal advances project revision. */
  notifyProjectRuleAccepted(): void {
    this.workAccessChanged.fire({ resumed: false })
  }

  getGlobalBinding(): PersonalAssistantBinding | undefined {
    return this.getGlobalBindingTx(application.get('DbService').getDb())
  }

  getCoordinatorBinding(
    sessionId: string,
    tx: DbOrTx = application.get('DbService').getDb()
  ): CoordinatorBinding | undefined {
    return this.getCoordinatorBindingTx(tx, sessionId)
  }

  getCoordinatorBindingTx(tx: DbOrTx, sessionId: string): CoordinatorBinding | undefined {
    const global = this.getGlobalBindingTx(tx, 'empty')
    if (global?.mainSessionId === sessionId) return global
    const project = projectForSessionTx(tx, sessionId)
    if (!project || project.scope.binding !== 'bound' || !project.agentId || !project.mainSessionId) return
    return { agentId: project.agentId, mainSessionId: project.mainSessionId, workspaceId: project.workspaceId }
  }

  getScopeBindingTx(tx: DbOrTx, workspaceId?: string): CoordinatorBinding | undefined {
    if (workspaceId === undefined) return this.getGlobalBindingTx(tx)
    const project = findProjectTx(tx, workspaceId)
    if (project?.scope.binding !== 'bound' || !project.agentId || !project.mainSessionId) return
    return { agentId: project.agentId, mainSessionId: project.mainSessionId, workspaceId }
  }

  listCoordinatorSessionIds(): string[] {
    const tx = application.get('DbService').getDb()
    const global = this.getGlobalBindingTx(tx, 'empty')
    const active = listActiveProjectCoordinatorIdsTx(tx)
    return global ? [global.mainSessionId, ...active] : active
  }

  ensureGlobal(): PersonalAssistantBinding {
    return this.ensureCoordinator()
  }

  ensureGlobalTx(tx: DbOrTx) {
    const result = this.ensureCoordinatorTx(tx)
    return { binding: result.binding, notifyCreated: () => this.notifyCoordinatorCreated(result) }
  }

  ensureProjectCoordinator(workspaceId: string): PersonalAssistantBinding {
    return this.ensureCoordinator(workspaceId)
  }

  /** Provision only inside the accepting assignment or plan transaction. */
  ensureProjectCoordinatorTx(tx: DbOrTx, workspaceId: string) {
    const created = this.insertProjectTx(tx, workspaceId)
    assertProjectWorkAllowedTx(tx, workspaceId)
    const result = this.ensureCoordinatorTx(tx, workspaceId)
    return {
      binding: result.binding,
      notifyCreated: () => {
        this.notifyCoordinatorCreated(result, created ? undefined : workspaceId)
        if (created) this.notifyProjectCreated()
      }
    }
  }

  private ensureCoordinator(workspaceId?: string): PersonalAssistantBinding {
    const result = application.get('DbService').withWriteTx((tx) => this.ensureCoordinatorTx(tx, workspaceId))
    this.notifyCoordinatorCreated(result, workspaceId)
    return result.binding
  }

  private ensureCoordinatorTx(tx: DbOrTx, workspaceId?: string) {
    const role = BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT
    const ensureInput = buildBuiltinAgentEnsureInput(
      role,
      parseBuiltinAgentDefaults(role, { ...definition, name: t('agent.builtin.personal_assistant.name') })
    )
    if (workspaceId === undefined) {
      const existing = this.getGlobalBindingTx(tx)
      if (existing) return { binding: existing }
    } else {
      workspaces.assertNotDeleting(workspaceId)
      const project = readProjectTx(tx, workspaceId)
      if (project.scope.binding === 'needs_repair')
        throw DataApiErrorFactory.conflict(t('agent.builtin.personal_assistant.binding_invalid'), 'Project')
      if (project.agentId && project.mainSessionId)
        return { binding: { agentId: project.agentId, mainSessionId: project.mainSessionId } }
      if (project.state !== 'active') throw DataApiErrorFactory.resourceLocked('Project', workspaceId, project.state)
    }
    const { agent } = agentService.ensureBuiltinAgentTx(tx, ensureInput, { createScopedIdentity: true })
    const mainSessionId = uuidv4()
    agentSessionService.createTx(
      tx,
      mainSessionId,
      {
        agentId: agent.id,
        name: '',
        workspace:
          workspaceId === undefined
            ? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            : { type: AGENT_WORKSPACE_TYPE.USER, workspaceId }
      },
      { type: 'conversation', purpose: 'coordinator' }
    )
    const binding = { agentId: agent.id, mainSessionId }
    if (workspaceId === undefined)
      tx.insert(personalAssistantTable)
        .values({ scope: 'global', ...binding })
        .run()
    else tx.update(projects).set(binding).where(eq(projects.workspaceId, workspaceId)).run()
    return { binding, agent }
  }

  private notifyCoordinatorCreated(
    result: ReturnType<PersonalAssistantService['ensureCoordinatorTx']>,
    workspaceId?: string
  ): void {
    if (!result.agent) return
    agentService.emitAgentCreated(result.agent)
    agentSessionService.notifyReadModelChange([result.binding.mainSessionId], 'membership')
    if (workspaceId !== undefined)
      notifyDataApiDataChange([{ endpoint: '/pa/scopes', kind: 'projection', entityIds: [workspaceId] }])
  }

  getGlobalBindingTx(db: DbOrTx, invalid: 'error' | 'empty' = 'error'): PersonalAssistantBinding | undefined {
    const result = this.inspectBindingTx(db)
    if (result.status === 'bound') return result.binding
    if (result.status === 'unbound' || invalid === 'empty') return undefined
    throw DataApiErrorFactory.conflict(t('agent.builtin.personal_assistant.binding_invalid'), 'Personal Assistant')
  }

  private recoveryState(workspaceId?: string) {
    const db = application.get('DbService').getDb()
    const result = this.inspectBindingTx(db, workspaceId)
    if (result.status !== 'archived') return result
    const archive = db
      .select({
        workspaceId: agentWorkspaceTable.id,
        path: agentWorkspaceTable.path,
        deletedAt: agentSessionTable.deletedAt
      })
      .from(agentSessionTable)
      .innerJoin(agentWorkspaceTable, eq(agentSessionTable.workspaceId, agentWorkspaceTable.id))
      .where(
        and(
          eq(agentSessionTable.id, result.binding.mainSessionId),
          eq(
            agentWorkspaceTable.type,
            workspaceId === undefined ? AGENT_WORKSPACE_TYPE.SYSTEM : AGENT_WORKSPACE_TYPE.USER
          ),
          isNull(agentSessionTable.environmentId)
        )
      )
      .get()
    if (archive?.deletedAt == null) return { status: 'invalid' } as const
    return { status: 'archived', binding: result.binding, archive } as const
  }

  bindingStatus(workspaceId?: string): CoordinatorBindingStatus {
    const result = this.recoveryState(workspaceId)
    if (result.status === 'unbound') return { status: 'unbound' }
    if (result.status === 'bound') return { status: 'bound', binding: result.binding }
    return { status: 'needs_repair', canRestore: result.status === 'archived' }
  }

  requireArchivedBinding(workspaceId?: string) {
    const result = this.recoveryState(workspaceId)
    if (result.status !== 'archived') {
      throw DataApiErrorFactory.conflict(
        t('agent.builtin.personal_assistant.binding_invalid'),
        workspaceId ? 'Project' : 'Personal Assistant'
      )
    }
    return result
  }

  notifyBindingRestored(workspaceId?: string) {
    notifyDataApiDataChange([
      { endpoint: '/pa/scopes', kind: 'projection', entityIds: workspaceId ? [workspaceId] : undefined },
      { endpoint: '/pa/scopes/binding-status' }
    ])
  }

  private inspectBindingTx(db: DbOrTx, workspaceId?: string): BindingInspection {
    if (workspaceId !== undefined) return inspectProjectBindingTx(db, workspaceId)
    const existing = db
      .select({
        binding: personalAssistantTable,
        project: projects.workspaceId,
        agent: {
          type: agentTable.type,
          configuration: agentTable.configuration,
          deletedAt: agentTable.deletedAt
        },
        session: {
          agentId: agentSessionTable.agentId,
          type: agentSessionTable.type,
          purpose: agentSessionTable.purpose,
          ownerSessionId: agentSessionTable.ownerSessionId,
          deletedAt: agentSessionTable.deletedAt
        }
      })
      .from(personalAssistantTable)
      .leftJoin(
        projects,
        or(
          eq(projects.agentId, personalAssistantTable.agentId),
          eq(projects.mainSessionId, personalAssistantTable.mainSessionId)
        )
      )
      .leftJoin(agentTable, eq(agentTable.id, personalAssistantTable.agentId))
      .leftJoin(agentSessionTable, eq(agentSessionTable.id, personalAssistantTable.mainSessionId))
      .where(eq(personalAssistantTable.scope, 'global'))
      .get()

    if (!existing) return { status: 'unbound' }
    const { agentId, mainSessionId } = existing.binding
    const { agent, session } = existing
    if (
      existing.project ||
      !agentId ||
      !mainSessionId ||
      agent?.type !== 'pi-durable' ||
      agent.configuration?.builtin_role !== BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT ||
      agent.deletedAt !== null ||
      session?.agentId !== agentId ||
      session.type !== 'conversation' ||
      session.purpose !== 'coordinator' ||
      session.ownerSessionId !== null
    )
      return { status: 'invalid' }
    return { status: session.deletedAt === null ? 'bound' : 'archived', binding: { agentId, mainSessionId } }
  }

  getDeliveryTarget(sessionId: string, deliveryId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({
        agentId: agentSessionTable.agentId,
        envelope: agentSessionMessageTable.delivery,
        status: agentSessionMessageTable.deliveryStatus,
        turnRef: agentSessionMessageTable.deliveryTurnRef
      })
      .from(agentSessionMessageTable)
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, agentSessionMessageTable.sessionId))
      .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .where(
        and(
          eq(agentSessionTable.id, sessionId),
          eq(agentSessionTable.purpose, 'worker'),
          isNull(agentSessionTable.deletedAt),
          isNull(agentTable.deletedAt),
          eq(agentSessionMessageTable.id, deliveryId),
          eq(agentSessionMessageTable.role, 'user')
        )
      )
      .get()
  }

  projectTurnTx(tx: DbOrTx, sessionId: string, inputId: string, turnRef?: string) {
    const receipt = this.readCoordinatorReceipt(sessionId, inputId, tx)
    if (receipt?.status !== 'delivering' || (turnRef && receipt.turnRef !== turnRef)) return
    const work = works.byDeliveryTx(tx, receipt.requestId)
    if (!work) return
    const parent = work.parentDeliveryId ? works.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!parent || parent.sessionId !== sessionId) return
    const assignment = readAssignmentTx(tx, parent.deliveryId)
    if (!assignment) return
    works.verifyTx(tx, parent, parent.ownerSessionId, sessionId)
    const project = readProjectTx(tx, parent.workspaceId)
    if (assignment.finalDeliveryId) {
      const final = readDelivery(tx, parent.ownerSessionId, assignment.finalDeliveryId)
      if (final?.replyAnchor !== receipt.turnRef || final?.envelope.projectEvent?.sourceId !== inputId) return
      return { parent, project, mode: 'replay' as const }
    }
    if (assignment.needsReview || (assignment.deadlineAt <= Date.now() && !works.isPublicTx(tx, parent))) return
    if (project.state === 'paused' && project.revision === assignment.projectRevision + 1)
      return { parent, project, mode: 'settle' as const }
    if (project.state !== 'active' || project.revision !== assignment.projectRevision) return
    return { parent, project, mode: 'active' as const }
  }

  readProjectHandoffTx(tx: DbOrTx, sessionId: string, inputId: string) {
    const active = this.projectTurnTx(tx, sessionId, inputId)
    if (active?.mode !== 'active') return
    this.assertScheduledWorkTx(tx, active.parent)
    return active.parent
  }

  private scheduledSourceTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    return tx
      .select({
        id: inputMessages.id,
        data: inputMessages.data,
        contextId: inputMessages.contextId,
        inputContextId: inputMessages.inputContextId,
        replyId: inputMessages.replyId,
        replyContextId: replyMessages.contextId,
        replyParentId: replyMessages.parentId,
        replyData: replyMessages.data,
        root: agentSessionContextTable
      })
      .from(inputMessages)
      .leftJoin(
        replyMessages,
        and(
          eq(replyMessages.id, inputMessages.replyId),
          eq(replyMessages.sessionId, sessionId),
          eq(replyMessages.role, 'assistant')
        )
      )
      .leftJoin(agentSessionContextTable, eq(agentSessionContextTable.id, inputMessages.contextId))
      .where(
        and(
          eq(inputMessages.id, sourceId),
          eq(inputMessages.sessionId, sessionId),
          eq(inputMessages.role, 'user'),
          eq(inputMessages.status, 'success'),
          isNull(inputMessages.delivery),
          isNull(inputMessages.deliveryStatus)
        )
      )
      .get()
  }

  /** Keep the accepted work tied to the original scheduled input and its fixed private root. */
  readScheduledWorkSourceTx(tx: DbOrTx, sessionId: string, sourceId: string) {
    const source = this.scheduledSourceTx(tx, sessionId, sourceId)
    if (!source?.data.managedScheduleRunId) return
    const run = agentTaskRunService.getManagedRunTx(tx, source.data.managedScheduleRunId)
    const marker = source.root?.projectionState?.managedSchedule
    const binding = this.getCoordinatorBindingTx(tx, sessionId)
    const schedule = run && jobScheduleService.getByIdTx(tx, run.taskId)
    const saved = schedule && readPaPlan(schedule.metadata)
    if (
      !run ||
      run.status !== 'running' ||
      run.finishedAt !== null ||
      run.handoffAt === null ||
      run.executionStartedAt === null ||
      run.operationKind === 'initialize' ||
      run.targetSessionId !== sessionId ||
      run.inputMessageId !== sourceId ||
      !source.replyId ||
      run.assistantMessageId !== source.replyId ||
      !source.data.coordinatedWork ||
      !source.replyData?.coordinatedWork ||
      source.replyData.managedScheduleRunId !== run.id ||
      source.replyParentId !== source.id ||
      !source.contextId ||
      source.inputContextId !== source.contextId ||
      source.replyContextId !== source.contextId ||
      !source.root ||
      source.root.sessionId !== sessionId ||
      source.root.runtimeKind !== 'pi-durable' ||
      source.root.parentContextId !== null ||
      source.root.status === 'reclaimable' ||
      source.root.handoffStatus !== 'none' ||
      source.root.handoffCutoffMessageId ||
      !source.root.nativeThreadId ||
      !source.root.durableStoreId ||
      marker?.v !== 1 ||
      marker.retired !== undefined ||
      marker.taskId !== run.taskId ||
      marker.planRevision !== run.planRevision ||
      !binding ||
      binding.agentId !== run.agentId ||
      !schedule ||
      !saved ||
      saved.removed ||
      saved.execution !== 'coordinate' ||
      saved.revision !== run.planRevision ||
      saved.targetSessionId !== sessionId ||
      saved.targetAgentId !== binding.agentId ||
      binding.workspaceId !== saved.targetWorkspaceId
    )
      throw DataApiErrorFactory.notFound('Scheduled work source')

    const jobs = application.getExisting('AgentJobsService')
    const dispatchWorkspaceId = coordinatorDispatchWorkspace(saved)
    const project = dispatchWorkspaceId && findProjectTx(tx, dispatchWorkspaceId)
    if (!jobs || !schedule.enabled || (project && project.state !== 'active'))
      throw DataApiErrorFactory.resourceLocked('Schedule', run.taskId, 'schedule or project paused')
    const plan = jobs.readManagedScheduleTx(tx, run)
    const scope = plan && jobs.requireScheduledScopeTx(tx, sessionId, run.id)
    if (!plan || !scope || marker.scopeKey !== scope.scopeKey)
      throw DataApiErrorFactory.notFound('Scheduled work source')
    return { run, plan, dispatchWorkspaceId }
  }

  assertScheduledWorkTx(tx: DbOrTx, work: AssistantWorkRow) {
    const root = work.parentDeliveryId ? works.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!root) throw DataApiErrorFactory.notFound('Work source')
    const scheduled = this.readScheduledWorkSourceTx(tx, root.ownerSessionId, root.sourceId)
    if (!scheduled) return
    const { dispatchWorkspaceId } = scheduled
    const assignment = readAssignmentTx(tx, root.deliveryId)
    const target = !assignment && works.targetTx(tx, root.sessionId)
    if (
      root.revision !== 1 ||
      root.environmentId ||
      (dispatchWorkspaceId === undefined
        ? !!assignment || !works.isDefaultPrivateTargetTx(tx, root)
        : root.workspaceId !== dispatchWorkspaceId) ||
      (assignment
        ? this.getGlobalBindingTx(tx)?.mainSessionId !== root.ownerSessionId
        : !target || target.purpose !== 'worker' || target.configuration.builtin_role !== BUILTIN_AGENT_ROLE.ASSISTANT)
    )
      throw DataApiErrorFactory.notFound('Scheduled work target')
    return scheduled
  }

  assertWorkDeliveryTx(tx: DbOrTx, sessionId: string, id: string, phase: 'accepted' | 'delivering' = 'accepted') {
    const work = works.byDeliveryTx(tx, id)
    const binding = work && this.getCoordinatorBindingTx(tx, work.ownerSessionId)
    if (!work || !binding || readAssignmentTx(tx, id)) throw DataApiErrorFactory.notFound('Work')
    const scheduled = this.assertScheduledWorkTx(tx, work)
    if (phase === 'accepted') assertProjectClaimTx(tx, work, !!scheduled)
    if (binding.workspaceId) {
      const parent = work.parentDeliveryId ? readAssignmentTx(tx, work.parentDeliveryId) : undefined
      if (
        work.workspaceId !== binding.workspaceId ||
        (work.parentDeliveryId
          ? !parent || !!parent.outcome
          : !scheduled && !this.isProjectUserInputTx(tx, binding, work.sourceId))
      )
        throw DataApiErrorFactory.notFound('Project assignment')
    }
    const request = works.verifyTx(tx, work, binding.mainSessionId, sessionId)
    if (
      request.status !== phase ||
      request.envelope.sender.agentId !== binding.agentId ||
      request.envelope.delegation ||
      hasOtherDeliveryAuthority(request.envelope, { allowPermissionModeOverride: true })
    )
      throw DataApiErrorFactory.notFound('Delivery')
  }

  /** A verified receipt in the current trusted turn already reached the coordinator. */
  assignmentChildrenStateTx(
    tx: DbOrTx,
    parent: AssistantWorkRow,
    currentReceiptId?: string
  ): 'pending' | 'unverified' | 'settled' {
    let pending = false
    let unverified = false
    for (const child of currentChildWorkTx(tx, parent.deliveryId)) {
      const delivery = tx
        .select({
          status: inputMessages.deliveryStatus,
          envelope: inputMessages.delivery,
          receiptId: replyMessages.id
        })
        .from(inputMessages)
        .leftJoin(
          replyMessages,
          and(eq(replyMessages.sessionId, parent.sessionId), eq(replyMessages.deliveryInReplyTo, child.deliveryId))
        )
        .where(and(eq(inputMessages.id, child.deliveryId), eq(inputMessages.sessionId, child.sessionId)))
        .get()
      if (delivery?.status === 'accepted' || delivery?.status === 'delivering') {
        try {
          // A pause can block a new claim without settling the accepted work.
          works.verifyTx(tx, child, parent.sessionId, child.sessionId)
          pending = true
        } catch (error) {
          if (!isDataApiError(error)) throw error
          unverified = true
        }
        continue
      }
      const receiptId = delivery?.receiptId
      const receipt = receiptId && this.readCoordinatorReceipt(parent.sessionId, receiptId, tx)
      if (!receipt) unverified = true
      else if (receipt.status === 'accepted' || (receipt.status === 'delivering' && receiptId !== currentReceiptId))
        pending = true
      else if (delivery?.envelope?.error?.code === 'EXTERNAL_OUTCOME_UNKNOWN') unverified = true
    }
    if (pending) return 'pending'
    return unverified ? 'unverified' : 'settled'
  }

  assertCoordinatorClaimTx(tx: DbOrTx, sessionId: string, inputId: string) {
    const receipt = this.readCoordinatorReceipt(sessionId, inputId, tx)
    if (receipt?.status !== 'accepted') throw DataApiErrorFactory.notFound('Delivery', inputId)
    const work = works.byDeliveryTx(tx, receipt.requestId)
    if (!work) return
    const scheduled = this.assertScheduledWorkTx(tx, work)
    if (receipt.kind === 'final') assertProjectWorkAllowedTx(tx, work.workspaceId)
    else assertProjectClaimTx(tx, work, !!scheduled)
    if (work.parentDeliveryId && readAssignmentTx(tx, work.parentDeliveryId)?.outcome)
      throw DataApiErrorFactory.notFound('Project assignment')
  }

  readCoordinatorReceipt(sessionId: string, inputId: string, db: DbOrTx = application.get('DbService').getDb()) {
    return this.verifyReceiptTx(db, sessionId, inputId, false)
  }

  verifyProjectProgressTx(db: DbOrTx, work: AssistantWorkRow, inputId: string) {
    const receipt = this.verifyReceiptTx(db, work.ownerSessionId, inputId, true)
    return (
      receipt?.kind === 'progress' &&
      receipt.requestId === work.deliveryId &&
      receipt.workRef === work.workRef &&
      receipt.revision === work.revision
    )
  }

  private verifyReceiptTx(db: DbOrTx, sessionId: string, inputId: string, progressLookup: boolean) {
    const binding = this.getCoordinatorBindingTx(db, sessionId)
    if (!binding) return undefined
    const receipt = readDelivery(db, sessionId, inputId)
    if (
      !receipt ||
      (receipt.status !== 'accepted' && receipt.status !== 'delivering' && receipt.status !== 'consumed') ||
      receipt.purpose !== 'coordinator' ||
      receipt.agentId !== binding.agentId ||
      !matchesIdentity(receipt.envelope.receiver, sessionId, binding.agentId) ||
      receipt.envelope.replyPolicy !== 'none' ||
      receipt.envelope.delegation ||
      hasOtherDeliveryAuthority(receipt.envelope)
    )
      return undefined
    if (receipt.status === 'delivering' && (receipt.replyId !== receipt.turnRef || !receipt.turnRef)) return undefined
    const recordedProgress =
      progressLookup &&
      receipt.envelope.projectEvent?.recordOnly &&
      receipt.status === 'consumed' &&
      !receipt.replyId &&
      !receipt.envelope.outcome
    if (receipt.status !== 'accepted' && !recordedProgress) {
      const reply = receipt.replyId && readReply(db, sessionId, receipt.replyId)
      if (!reply || (receipt.status === 'consumed' && reply.status === 'pending')) return undefined
    }
    const { sender, projectEvent } = receipt.envelope
    if (!receipt.requestId || projectEvent) {
      if (!receipt.envelope.coordinated || receipt.envelope.sourceMessageId !== null || !receipt.replyAnchor) return
      const kind = projectEvent?.kind ?? 'start'
      const projectInput = kind === 'start' || kind === 'review'
      const startId = projectEvent?.startId ?? inputId
      const work = works.byDeliveryTx(db, startId)
      const assignment = readAssignmentTx(db, startId)
      if (!work || !assignment || receipt.requestId !== (kind === 'final' ? startId : null)) return
      const global = this.getGlobalBindingTx(db, 'empty')
      const project = this.getCoordinatorBindingTx(db, work.sessionId)
      if (
        !global ||
        !project ||
        global.mainSessionId !== work.ownerSessionId ||
        project.workspaceId !== work.workspaceId
      )
        return
      const remote = projectInput ? global : project
      if (
        (projectInput ? project : global).mainSessionId !== sessionId ||
        !matchesIdentity(sender, remote.mainSessionId, remote.agentId)
      )
        return
      try {
        const start = works.verifyTx(
          db,
          work,
          global.mainSessionId,
          project.mainSessionId,
          receipt.status !== 'consumed'
        )
        if (
          start.envelope.sender.agentId !== global.agentId ||
          hasOtherDeliveryAuthority(start.envelope) ||
          start.envelope.delegation
        )
          return
      } catch (error) {
        if (isDataApiError(error)) return
        throw error
      }
      if (projectInput) {
        if (kind === 'review' && assignment.reviewDeliveryId !== inputId) return
        if (receipt.status === 'accepted' && assignment.outcome) return
      } else {
        if (kind === 'final' && assignment.finalDeliveryId !== inputId) return
        if (!readAgentSessionAncestry(db, sessionId, inputId).some((row) => row.id === assignment.replyAnchor)) return
        const original = projectEvent && readDelivery(db, project.mainSessionId, projectEvent.sourceId)
        const systemFinal =
          kind === 'final' &&
          receipt.replyAnchor === startId &&
          projectEvent?.sourceId === startId &&
          (assignment.outcome === 'cancelled' ||
            (assignment.outcome === 'failed' && confirmedStartFailureTx(db, startId)))
        if (!systemFinal && (!original || original.replyId !== receipt.replyAnchor)) return
      }
      const outcome = kind === 'final' ? assignment.outcome : null
      return {
        kind,
        requestId: startId,
        workRef: work.workRef,
        revision: work.revision,
        outcome: outcome === 'cancelled' ? ('interrupted' as const) : outcome,
        status: receipt.status,
        turnRef: receipt.turnRef
      }
    }
    if (binding.workspaceId && !receipt.envelope.coordinated) return undefined
    const request = readDelivery(db, sender.sessionId, receipt.requestId)
    if (
      !request ||
      (request.purpose !== 'worker' && !(request.purpose === 'ordinary' && request.envelope.coordinated)) ||
      request.envelope.coordinated !== receipt.envelope.coordinated ||
      request.envelope.projectEvent ||
      request.agentId !== sender.agentId ||
      (request.status !== 'consumed' && request.status !== 'failed') ||
      request.requestId !== null ||
      request.envelope.replyPolicy !== 'completion' ||
      request.envelope.sourceMessageId !== null ||
      !request.envelope.outcome ||
      hasOtherDeliveryAuthority(request.envelope, {
        allowPermissionModeOverride: request.envelope.coordinated === true
      }) ||
      !matchesIdentity(request.envelope.sender, sessionId, binding.agentId) ||
      !matchesIdentity(request.envelope.receiver, sender.sessionId, sender.agentId) ||
      !request.replyAnchor
    )
      return undefined

    const work = request.envelope.coordinated ? works.byDeliveryTx(db, receipt.requestId) : undefined
    if (request.envelope.coordinated) {
      if (
        !work ||
        (binding.workspaceId &&
          (binding.workspaceId !== work.workspaceId ||
            (!work.parentDeliveryId &&
              !this.scheduledSourceTx(db, work.ownerSessionId, work.sourceId)?.data.managedScheduleRunId &&
              !this.isProjectUserInputTx(db, binding, work.sourceId))))
      )
        return undefined
      try {
        works.verifyTx(db, work, sessionId, sender.sessionId, receipt.status !== 'consumed')
      } catch (error) {
        if (isDataApiError(error)) return undefined
        throw error
      }
    }
    // A historical receipt's outcome describes coordinator consumption after settlement.
    if (receipt.status !== 'consumed' && receipt.envelope.outcome !== request.envelope.outcome) return undefined
    const workerReplyId = receipt.envelope.sourceMessageId
    if (workerReplyId) {
      const reply = readReply(db, sender.sessionId, workerReplyId)
      if (request.replyId !== workerReplyId || !reply || reply.status === 'pending') return undefined
    } else if (request.status !== 'failed' || request.envelope.outcome !== 'failed' || !request.envelope.error) {
      return undefined
    }
    if (!readAgentSessionAncestry(db, sessionId, inputId).some((row) => row.id === request.replyAnchor))
      return undefined

    return {
      requestId: receipt.requestId,
      workRef: work?.workRef,
      revision: work?.revision,
      outcome: request.envelope.error?.code === 'CANCELLED' ? ('interrupted' as const) : request.envelope.outcome,
      status: receipt.status,
      turnRef: receipt.turnRef
    }
  }

  isCoordinatorUserInput(sessionId: string, id: string, db: DbOrTx = application.get('DbService').getDb()): boolean {
    if (!this.getCoordinatorBindingTx(db, sessionId)) return false
    const row = db
      .select({ data: inputMessages.data })
      .from(inputMessages)
      .where(
        and(
          eq(inputMessages.sessionId, sessionId),
          eq(inputMessages.id, id),
          eq(inputMessages.role, 'user'),
          eq(inputMessages.status, 'success'),
          isNull(inputMessages.delivery),
          isNull(inputMessages.deliveryStatus),
          isNull(inputMessages.deliveryInReplyTo),
          isNull(inputMessages.deliverySenderSessionId)
        )
      )
      .get()
    return Boolean(row && !row.data.managedScheduleRunId && !row.data.wakeupKind && !row.data.locallyHandled)
  }

  /** The public input record is written only by Main's interactive admission. */
  isProjectUserInputTx(tx: DbOrTx, binding: CoordinatorBinding, sourceId: string): boolean {
    if (binding.workspaceId === undefined || !this.isCoordinatorUserInput(binding.mainSessionId, sourceId, tx))
      return false
    const row = tx
      .select({ data: inputMessages.data })
      .from(inputMessages)
      .where(and(eq(inputMessages.sessionId, binding.mainSessionId), eq(inputMessages.id, sourceId)))
      .get()
    return row?.data.paInput?.project?.workspaceId === binding.workspaceId
  }

  getPiTurnSource(identifiers: {
    sessionId: string
    agentId: string
    contextId: string
    nativeRoot: string
    turnRef: string
    sourceRef: string
  }) {
    const { sessionId, agentId, contextId, nativeRoot, turnRef, sourceRef } = identifiers
    const db = application.get('DbService').getDb()
    const source = db
      .select({
        purpose: agentSessionTable.purpose,
        envelope: inputMessages.delivery,
        status: inputMessages.deliveryStatus,
        deliveryTurnRef: inputMessages.deliveryTurnRef,
        inReplyTo: inputMessages.deliveryInReplyTo,
        senderSessionId: inputMessages.deliverySenderSessionId,
        data: inputMessages.data
      })
      .from(inputMessages)
      .innerJoin(agentSessionTable, eq(agentSessionTable.id, inputMessages.sessionId))
      .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .innerJoin(agentSessionContextTable, eq(agentSessionContextTable.id, inputMessages.inputContextId))
      .innerJoin(replyMessages, eq(replyMessages.id, inputMessages.replyId))
      .where(
        and(
          eq(agentSessionTable.id, sessionId),
          eq(agentTable.id, agentId),
          eq(agentTable.type, 'pi-durable'),
          isNull(agentSessionTable.deletedAt),
          isNull(agentTable.deletedAt),
          eq(agentSessionContextTable.id, contextId),
          eq(agentSessionContextTable.sessionId, sessionId),
          eq(agentSessionContextTable.runtimeKind, 'pi-durable'),
          eq(agentSessionContextTable.status, 'active'),
          eq(agentSessionContextTable.nativeThreadId, nativeRoot),
          isNull(agentSessionContextTable.parentContextId),
          eq(inputMessages.id, sourceRef),
          eq(inputMessages.role, 'user'),
          eq(inputMessages.status, 'success'),
          eq(replyMessages.id, turnRef),
          eq(replyMessages.sessionId, sessionId),
          eq(replyMessages.role, 'assistant'),
          eq(replyMessages.status, 'pending'),
          or(isNull(replyMessages.contextId), eq(replyMessages.contextId, contextId))
        )
      )
      .get()
    if (!source || !source.envelope) return source
    const envelope = AgentSessionDeliveryEnvelopeSchema.safeParse(source.envelope)
    if (
      !envelope.success ||
      envelope.data.sender.sessionId !== source.senderSessionId ||
      hasOtherDeliveryAuthority(envelope.data, {
        allowPermissionModeOverride: source.purpose !== 'coordinator' && envelope.data.coordinated === true
      })
    )
      return undefined
    return source
  }

  isOrdinarySession(sessionId: string, tx: DbOrTx = application.get('DbService').getDb()): boolean {
    return !!tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(
        and(eq(agentSessionTable.id, sessionId), isNull(agentSessionTable.deletedAt), ordinarySessionPurposeFilter)
      )
      .get()
  }

  getPurpose(sessionId: string): AgentSessionPurpose {
    const session = application
      .get('DbService')
      .getDb()
      .select({ purpose: agentSessionTable.purpose })
      .from(agentSessionTable)
      .where(and(eq(agentSessionTable.id, sessionId), isNull(agentSessionTable.deletedAt)))
      .get()
    if (!session) throw DataApiErrorFactory.notFound('Session', sessionId)
    return session.purpose
  }
}

export const personalAssistantService = new PersonalAssistantService()
