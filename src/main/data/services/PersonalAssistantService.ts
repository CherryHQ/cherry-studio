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
import { assistantProjectTable as projects, personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { t } from '@main/i18n'
import {
  AgentSessionDeliveryEnvelopeSchema,
  type AgentSessionDeliveryEnvelope,
  type AgentSessionDeliveryIdentity
} from '@shared/ai/agentSessionDelivery'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory, isDataApiError } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type {
  CreateManagedProject,
  EnableProject,
  PersonalAssistantBinding,
  ProjectScope,
  UpdateProject
} from '@shared/data/api/schemas/personalAssistant'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import { isUniqueModelId } from '@shared/data/types/model'

import definition from '../../../../resources/builtin-agents/personal-assistant/agent.json'
import { agentService } from './AgentService'
import { readAgentSessionAncestry } from './agentSessionMessageTree'
import { agentSessionService } from './AgentSessionService'
import { agentWorkspaceService as workspaces } from './AgentWorkspaceService'
import { listProjectsTx, readProjectTx, projectForSessionTx } from './assistantProjects'
import { assistantWorkService as works } from './AssistantWorkService'
import { buildBuiltinAgentEnsureInput, parseBuiltinAgentDefaults } from './builtinAgentDefaults'

const inputMessages = agentSessionMessageTable
const replyMessages = alias(agentSessionMessageTable, 'reply')

function matchesIdentity(identity: AgentSessionDeliveryIdentity, sessionId: string, agentId: string): boolean {
  return identity.sessionId === sessionId && identity.agentId === agentId
}

function hasOtherDeliveryAuthority(envelope: AgentSessionDeliveryEnvelope): boolean {
  return (
    envelope.wakeupKind !== undefined ||
    envelope.scheduledRun !== undefined ||
    envelope.autoApproveHeadlessTools !== undefined ||
    envelope.readonlyEventTurn !== undefined ||
    envelope.permissionModeOverride !== undefined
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
  listProjects(): ProjectScope[] {
    return listProjectsTx(application.get('DbService').getDb())
  }

  resolveProject(workspaceId: string): ProjectScope {
    return readProjectTx(application.get('DbService').getDb(), workspaceId).scope
  }

  enableProject({ workspaceId }: EnableProject): ProjectScope {
    const result = application.get('DbService').withWriteTx((tx) => {
      workspaces.getRowByIdTx(tx, workspaceId)
      workspaces.assertWorkspaceCanEnableProject(workspaceId)
      const created =
        tx.insert(projects).values({ workspaceId }).onConflictDoNothing({ target: projects.workspaceId }).run()
          .changes > 0
      return { created, scope: readProjectTx(tx, workspaceId).scope }
    })
    if (result.created)
      notifyDataApiDataChange([
        { endpoint: '/pa/scopes', kind: 'membership' },
        { endpoint: '/pa/conversation' },
        { endpoint: '/pa/works', kind: 'membership' },
        { endpoint: '/pa/works/:id' }
      ])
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
    const { scope, update } = application.get('DbService').withWriteTx((tx) => {
      const current = readProjectTx(tx, workspaceId)
      if (input.expectedRevision !== current.revision)
        throw DataApiErrorFactory.conflict('The project has changed.', 'Project')
      const update = input.name === undefined ? undefined : workspaces.updateTx(tx, workspaceId, { name: input.name })
      tx.update(projects)
        .set({
          revision: current.revision + 1,
          instructions: input.instructions,
          state: input.state
        })
        .where(eq(projects.workspaceId, workspaceId))
        .run()
      return { scope: readProjectTx(tx, workspaceId).scope, update }
    })
    const effects: DataApiDataChangeEffect[] = [
      { endpoint: '/pa/scopes', kind: 'projection', entityIds: [workspaceId] }
    ]
    if (update?.renamed) effects.push(...update.effects)
    notifyDataApiDataChange(effects)
    return scope
  }

  getGlobalBinding(): PersonalAssistantBinding | undefined {
    return this.getGlobalBindingTx(application.get('DbService').getDb())
  }

  getGlobalBindingTx(tx: DbOrTx): PersonalAssistantBinding | undefined {
    return this.readGlobalBinding(tx)
  }

  getCoordinatorBinding(
    sessionId: string,
    tx: DbOrTx = application.get('DbService').getDb()
  ): CoordinatorBinding | undefined {
    return this.getCoordinatorBindingTx(tx, sessionId)
  }

  getCoordinatorBindingTx(tx: DbOrTx, sessionId: string): CoordinatorBinding | undefined {
    const global = this.readGlobalBinding(tx, 'empty')
    if (global?.mainSessionId === sessionId) return global
    const project = projectForSessionTx(tx, sessionId)
    if (!project || project.scope.binding !== 'bound' || !project.agentId || !project.mainSessionId) return
    return { agentId: project.agentId, mainSessionId: project.mainSessionId, workspaceId: project.workspaceId }
  }

  ensureGlobal(): PersonalAssistantBinding {
    return this.ensureCoordinator()
  }

  ensureProjectCoordinator(workspaceId: string): PersonalAssistantBinding {
    return this.ensureCoordinator(workspaceId)
  }

  private ensureCoordinator(workspaceId?: string): PersonalAssistantBinding {
    const role = BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT
    const ensureInput = buildBuiltinAgentEnsureInput(
      role,
      parseBuiltinAgentDefaults(role, { ...definition, name: t('agent.builtin.personal_assistant.name') })
    )
    const result = application.get('DbService').withWriteTx((tx) => {
      if (workspaceId === undefined) {
        const existing = this.getGlobalBindingTx(tx)
        if (existing) return { binding: existing }
      } else {
        const project = readProjectTx(tx, workspaceId)
        if (project.scope.binding === 'needs_repair')
          throw DataApiErrorFactory.conflict(t('agent.builtin.personal_assistant.binding_invalid'), 'Project')
        if (project.agentId && project.mainSessionId)
          return { binding: { agentId: project.agentId, mainSessionId: project.mainSessionId } }
        if (project.state !== 'active') throw DataApiErrorFactory.resourceLocked('Project', workspaceId, project.state)
        workspaces.assertWorkspaceCanEnableProject(workspaceId)
        const global = this.readGlobalBinding(tx, 'empty')
        if (global) {
          const selected = tx
            .select({ model: agentTable.model })
            .from(agentTable)
            .where(eq(agentTable.id, global.agentId))
            .get()
          if (isUniqueModelId(selected?.model)) ensureInput.preferredModelId = selected.model
        }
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
    })

    if (result.agent) {
      agentService.emitAgentCreated(result.agent)
      agentSessionService.notifyReadModelChange([result.binding.mainSessionId], 'membership')
      if (workspaceId !== undefined)
        notifyDataApiDataChange([{ endpoint: '/pa/scopes', kind: 'projection', entityIds: [workspaceId] }])
    }
    return result.binding
  }

  private readGlobalBinding(db: DbOrTx, invalid: 'error' | 'empty' = 'error'): PersonalAssistantBinding | undefined {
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

    if (!existing) return undefined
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
      session.ownerSessionId !== null ||
      session.deletedAt !== null
    ) {
      if (invalid === 'empty') return undefined
      throw DataApiErrorFactory.conflict(t('agent.builtin.personal_assistant.binding_invalid'), 'Personal Assistant')
    }
    return { agentId, mainSessionId }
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

  /** User-only command. A coordinator tool cannot grant itself access to a regular conversation. */
  setLinkedSession(sessionId: string, linked: boolean) {
    const db = application.get('DbService')
    db.withWriteTx((tx) => {
      const binding = this.getGlobalBindingTx(tx)
      if (!binding) throw DataApiErrorFactory.notFound('Personal Assistant')
      if (linked) works.linkTx(tx, binding.mainSessionId, sessionId)
      else works.unlinkTx(tx, binding.mainSessionId, sessionId)
    })
  }

  assertWorkDeliveryTx(tx: DbOrTx, sessionId: string, id: string) {
    const work = works.byDeliveryTx(tx, id)
    const binding = this.getGlobalBindingTx(tx)
    if (!work || !binding) throw DataApiErrorFactory.notFound('Work')
    const request = works.verifyTx(tx, work, binding.mainSessionId, sessionId)
    if (
      request.status !== 'accepted' ||
      request.envelope.sender.agentId !== binding.agentId ||
      request.envelope.delegation ||
      hasOtherDeliveryAuthority(request.envelope)
    )
      throw DataApiErrorFactory.notFound('Delivery')
  }

  readCoordinatorReceipt(sessionId: string, inputId: string, db: DbOrTx = application.get('DbService').getDb()) {
    const binding = this.readGlobalBinding(db, 'empty')
    if (binding?.mainSessionId !== sessionId) return undefined

    const receipt = readDelivery(db, sessionId, inputId)
    if (
      !receipt?.requestId ||
      (receipt.status !== 'accepted' && receipt.status !== 'delivering' && receipt.status !== 'consumed') ||
      !matchesIdentity(receipt.envelope.receiver, sessionId, binding.agentId) ||
      receipt.envelope.replyPolicy !== 'none' ||
      receipt.envelope.delegation ||
      hasOtherDeliveryAuthority(receipt.envelope)
    )
      return undefined

    const { sender } = receipt.envelope
    const request = readDelivery(db, sender.sessionId, receipt.requestId)
    if (
      !request ||
      (request.purpose !== 'worker' && !(request.purpose === 'ordinary' && request.envelope.coordinated)) ||
      request.envelope.coordinated !== receipt.envelope.coordinated ||
      request.agentId !== sender.agentId ||
      (request.status !== 'consumed' && request.status !== 'failed') ||
      request.requestId !== null ||
      request.envelope.replyPolicy !== 'completion' ||
      request.envelope.sourceMessageId !== null ||
      !request.envelope.outcome ||
      hasOtherDeliveryAuthority(request.envelope) ||
      !matchesIdentity(request.envelope.sender, sessionId, binding.agentId) ||
      !matchesIdentity(request.envelope.receiver, sender.sessionId, sender.agentId) ||
      !request.replyAnchor
    )
      return undefined

    const work = request.envelope.coordinated ? works.byDeliveryTx(db, receipt.requestId) : undefined
    if (request.envelope.coordinated) {
      if (!work) return undefined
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

    if (receipt.status === 'delivering' && (receipt.replyId !== receipt.turnRef || !receipt.turnRef)) return undefined
    if (receipt.status !== 'accepted') {
      const reply = receipt.replyId && readReply(db, sessionId, receipt.replyId)
      if (!reply || (receipt.status === 'consumed' && reply.status === 'pending')) return undefined
    }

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
    if (this.readGlobalBinding(db, 'empty')?.mainSessionId !== sessionId) return false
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
    return Boolean(row && !row.data.wakeupKind && !row.data.locallyHandled)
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
      hasOtherDeliveryAuthority(envelope.data)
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
