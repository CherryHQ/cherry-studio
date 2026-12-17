/**
 * The background session a task run executes in. A run never executes in a
 * conversation: its process stays in a session owned by the task.
 *
 * A new-session task starts from empty context. An existing-session task
 * forks its bound conversation at the latest forkable reply and works in that conversation's workspace and environment, never a
 * copy. Without a fork it starts from empty context in the same workspace and
 * records why, so the fallback is declared rather than silent.
 */

import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import type { AgentTaskRunContext } from '@data/db/schemas/agentTaskRun'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { findTaskRunForkPoint } from '@main/ai/agentSession/fork'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentTaskRunFreshReason } from '@shared/data/api/schemas/agentTaskRuns'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('taskRunSession')

export type TaskReuseBinding = { scheduleId: string; reuseRevision: number }

export type TaskRunSession = {
  session: AgentSessionEntity
  /** Where an existing-session run's context came from; null for other runs. */
  context: AgentTaskRunContext | null
  /** The conversation an existing-session run reports to; null for other runs. */
  boundSessionId: string | null
}

export async function openTaskRunSession(params: {
  agent: Pick<AgentEntity, 'id' | 'type'>
  scheduleId: string | null
  name: string
  workspace: AgentSessionWorkspaceSource
  /** Set only for a current existing-session task. */
  reuseBinding: TaskReuseBinding | null
  signal: AbortSignal
}): Promise<TaskRunSession> {
  const { agent, scheduleId, name, workspace, reuseBinding, signal } = params
  if (!reuseBinding) {
    return {
      session: agentSessionService.create({ agentId: agent.id, name, workspace }, 'background', scheduleId),
      context: null,
      boundSessionId: null
    }
  }

  const bound = resolveBoundConversation(reuseBinding, agent.id, name, workspace)
  const point = findTaskRunForkPoint(bound.id, agent.type)
  if ('reason' in point) return openFreshRun(bound, reuseBinding.scheduleId, name, point.reason)
  try {
    const sessionId = await application
      .get('AgentSessionRuntimeService')
      .forkSession(bound.id, point.messageId, { taskId: reuseBinding.scheduleId, name }, signal)
    return { session: agentSessionService.getById(sessionId), context: { source: 'fork' }, boundSessionId: bound.id }
  } catch (error) {
    // A cancelled run stops here instead of opening another session to start over.
    signal.throwIfAborted()
    logger.warn('Task run fork failed; starting from empty context', {
      scheduleId: reuseBinding.scheduleId,
      boundSessionId: bound.id,
      messageId: point.messageId,
      error
    })
    return openFreshRun(bound, reuseBinding.scheduleId, name, 'fork-failed')
  }
}

/**
 * The task's bound conversation. A bound conversation that was deleted, or
 * that another Agent owns, is replaced by a new one so the schedule keeps
 * working.
 */
function resolveBoundConversation(
  binding: TaskReuseBinding,
  agentId: string,
  name: string,
  workspace: AgentSessionWorkspaceSource
): AgentSessionEntity {
  const existing = agentSessionService.getByTaskScheduleId(binding.scheduleId)
  if (existing?.agentId === agentId) return existing
  if (existing) logger.warn('Bound conversation belongs to another agent — rebinding', { ...binding, agentId })
  else logger.info('Bound conversation unavailable — creating a new one', binding)
  const session = agentSessionService.create({ agentId, name, workspace }, 'conversation', binding.scheduleId)
  application.get('AgentJobsService').bindTaskSessionReuse({ ...binding, sessionId: session.id, agentId, workspace })
  return session
}

/** An empty-context run that still works where the bound conversation works. */
function openFreshRun(
  bound: AgentSessionEntity,
  taskId: string,
  name: string,
  reason: AgentTaskRunFreshReason
): TaskRunSession {
  const id = uuidv4()
  application.get('DbService').withWriteTx((tx) =>
    agentSessionService.createTx(
      tx,
      id,
      {
        agentId: bound.agentId!,
        name,
        model: bound.model,
        workspace: { type: 'shared', workspaceId: bound.workspaceId }
      },
      'background',
      Date.now(),
      taskId,
      agentSessionService.getLocalModelTx(tx, bound.id) ?? null,
      bound.environmentId ?? null
    )
  )
  agentSessionService.notifyReadModelChange([id], 'membership')
  return { session: agentSessionService.getById(id), context: { source: 'fresh', reason }, boundSessionId: bound.id }
}
