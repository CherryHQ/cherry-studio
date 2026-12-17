import { and, asc, eq, sql } from 'drizzle-orm'

import { agentTable as agents } from '@data/db/schemas/agent'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable as workspaces } from '@data/db/schemas/agentWorkspace'
import { assistantProjectTable as projects } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CreateManagedProject, ProjectScope } from '@shared/data/api/schemas/personalAssistant'

function queryProjects(tx: DbOrTx) {
  return tx
    .select({
      project: projects,
      name: workspaces.name,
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
    .leftJoin(agents, eq(agents.id, projects.agentId))
    .leftJoin(sessions, eq(sessions.id, projects.mainSessionId))
}

type ProjectRecord = NonNullable<ReturnType<ReturnType<typeof queryProjects>['get']>>

function describeProject({ project, name, agent, session }: ProjectRecord): ProjectScope {
  const { workspaceId, state, instructions, revision, agentId, mainSessionId, managed } = project
  const valid =
    agentId &&
    mainSessionId &&
    agent?.role?.builtin_role === BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT &&
    agent.type === 'pi-durable' &&
    agent.deleted === null &&
    session?.agentId === agentId &&
    session.workspaceId === workspaceId &&
    session.purpose === 'coordinator' &&
    session.type === 'conversation' &&
    session.owner === null &&
    session.deleted === null
  return {
    workspaceId,
    name,
    state,
    instructions,
    revision,
    managed,
    binding: !agentId && !mainSessionId ? 'unbound' : valid ? 'bound' : 'needs_repair'
  }
}

export function listProjectsTx(tx: DbOrTx): ProjectScope[] {
  return queryProjects(tx).orderBy(asc(workspaces.orderKey), asc(workspaces.id)).all().map(describeProject)
}

export function readProjectTx(tx: DbOrTx, workspaceId: string) {
  const record = queryProjects(tx).where(eq(projects.workspaceId, workspaceId)).get()
  if (!record) throw DataApiErrorFactory.notFound('Project', workspaceId)
  return { ...record.project, scope: describeProject(record) }
}

export function findProjectCreationTx(tx: DbOrTx, request: CreateManagedProject) {
  const row = queryProjects(tx).where(eq(projects.operationKey, request.operationKey)).get()
  if (!row) return
  if (row.project.createdName !== request.name)
    throw DataApiErrorFactory.conflict('The project request has changed.', 'Project')
  return describeProject(row)
}

export function bumpProjectRevisionForWorkspaceRenameTx(tx: DbOrTx, workspaceId: string): boolean {
  return (
    tx
      .update(projects)
      .set({ revision: sql`${projects.revision} + 1` })
      .where(eq(projects.workspaceId, workspaceId))
      .run().changes > 0
  )
}
