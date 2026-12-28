import { and, asc, eq, isNotNull, or } from 'drizzle-orm'

import { agentTable as agents } from '@data/db/schemas/agent'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable as workspaces } from '@data/db/schemas/agentWorkspace'
import { assistantProjectTable as projects, personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type {
  CreateManagedProject,
  PersonalAssistantBinding,
  ProjectScope
} from '@shared/data/api/schemas/personalAssistant'

function queryProjects(tx: DbOrTx) {
  return tx
    .select({
      project: projects,
      name: workspaces.name,
      globalOwner: personalAssistantTable.scope,
      agent: { type: agents.type, role: agents.configuration, deleted: agents.deletedAt },
      session: {
        agentId: sessions.agentId,
        purpose: sessions.purpose,
        workspaceId: sessions.workspaceId,
        type: sessions.type,
        owner: sessions.ownerSessionId,
        deleted: sessions.deletedAt
      }
    })
    .from(projects)
    .innerJoin(workspaces, and(eq(workspaces.id, projects.workspaceId), eq(workspaces.type, 'user')))
    .leftJoin(
      personalAssistantTable,
      or(
        eq(personalAssistantTable.agentId, projects.agentId),
        eq(personalAssistantTable.mainSessionId, projects.mainSessionId)
      )
    )
    .leftJoin(agents, eq(agents.id, projects.agentId))
    .leftJoin(sessions, eq(sessions.id, projects.mainSessionId))
}

type ProjectRecord = NonNullable<ReturnType<ReturnType<typeof queryProjects>['get']>>

export type BindingInspection =
  | { status: 'unbound' | 'invalid' }
  | { status: 'bound'; binding: PersonalAssistantBinding }
  | { status: 'archived'; binding: PersonalAssistantBinding }

function inspectProject({ project, agent, session, globalOwner }: ProjectRecord): BindingInspection {
  const { workspaceId, agentId, mainSessionId } = project
  if (!agentId && !mainSessionId) return { status: 'unbound' }
  if (
    agentId &&
    mainSessionId &&
    !globalOwner &&
    agent?.role?.builtin_role === BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT &&
    agent.type === 'pi-durable' &&
    agent.deleted === null &&
    session?.agentId === agentId &&
    session.workspaceId === workspaceId &&
    session.purpose === 'coordinator' &&
    session.type === 'conversation' &&
    session.owner === null
  ) {
    return { status: session.deleted === null ? 'bound' : 'archived', binding: { agentId, mainSessionId } }
  }
  return { status: 'invalid' }
}

export function inspectProjectBindingTx(tx: DbOrTx, workspaceId: string) {
  const row = queryProjects(tx).where(eq(projects.workspaceId, workspaceId)).get()
  if (!row) throw DataApiErrorFactory.notFound('Project', workspaceId)
  return inspectProject(row)
}

function describeProject(row: ProjectRecord): ProjectScope {
  const { workspaceId, state, instructions, policyOverride, ruleProposals, revision, managed } = row.project
  const { name } = row
  const { status } = inspectProject(row)
  return {
    workspaceId,
    name,
    state,
    instructions,
    ...(policyOverride !== null && policyOverride !== undefined ? { policyOverride } : {}),
    ...(ruleProposals?.length ? { ruleProposals } : {}),
    revision,
    managed,
    binding: status === 'bound' || status === 'unbound' ? status : 'needs_repair'
  }
}

export function listProjectsTx(tx: DbOrTx): ProjectScope[] {
  return queryProjects(tx).orderBy(asc(workspaces.orderKey), asc(workspaces.id)).all().map(describeProject)
}

export function listActiveProjectCoordinatorIdsTx(tx: DbOrTx): string[] {
  return queryProjects(tx)
    .where(and(eq(projects.state, 'active'), isNotNull(projects.mainSessionId)))
    .all()
    .flatMap((row) =>
      row.project.mainSessionId && describeProject(row).binding === 'bound' ? [row.project.mainSessionId] : []
    )
}

export function findProjectTx(tx: DbOrTx, workspaceId: string) {
  const row = queryProjects(tx).where(eq(projects.workspaceId, workspaceId)).get()
  return row ? { ...row.project, scope: describeProject(row) } : undefined
}

export function assertProjectWorkAllowedTx(tx: DbOrTx, workspaceId: string) {
  const record = findProjectTx(tx, workspaceId)
  if (record && (record.state !== 'active' || record.scope.binding === 'needs_repair'))
    throw DataApiErrorFactory.resourceLocked('Project', workspaceId, 'project unavailable')
}

export function readProjectTx(tx: DbOrTx, workspaceId: string) {
  const project = findProjectTx(tx, workspaceId)
  if (!project) throw DataApiErrorFactory.notFound('Project', workspaceId)
  return project
}

export function projectForSessionTx(tx: DbOrTx, sessionId: string) {
  const record = queryProjects(tx).where(eq(projects.mainSessionId, sessionId)).get()
  return record ? { ...record.project, scope: describeProject(record) } : undefined
}

export function findProjectCreationTx(tx: DbOrTx, request: CreateManagedProject) {
  const row = queryProjects(tx).where(eq(projects.operationKey, request.operationKey)).get()
  if (!row) return
  if (row.project.createdName !== request.name)
    throw DataApiErrorFactory.conflict('The project request has changed.', 'Project')
  return describeProject(row)
}
