import { application } from '@application'
import type { RemoteFailure } from '@cherrystudio/remote-protocol'
import type {
  AgentWorkspaceSelection,
  TaskMethod,
  TaskReuseInput,
  TaskTriggerInput
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import { agentTaskService } from '@data/services/AgentTaskService'
import { AgentTaskDomainError, type AgentTaskDomainErrorCode } from '@main/ai/agents/AgentJobsService'
import { AgentSessionArchiveBusyError } from '@main/ai/agents/AgentLifecycleService'
import type { JobCancelResult } from '@main/core/job/types'
import { isDataApiError } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { TimeTrigger } from '@shared/data/api/schemas/jobs'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'

import {
  type AgentHandlerContext,
  type AgentHandlerMap,
  assertNever,
  mapDataApiErrorToRemoteReason
} from './agentHandlerContext'
import { getTask } from './agentTaskQueries'

export type TaskMutationMethod = Extract<
  TaskMethod,
  | 'agent.tasks.pause'
  | 'agent.tasks.resume'
  | 'agent.tasks.run'
  | 'agent.tasks.runs.cancel'
  | 'agent.tasks.create'
  | 'agent.tasks.update'
  | 'agent.tasks.delete'
>

const TASK_DOMAIN_ERROR_TO_REMOTE_REASON = {
  AGENT_NOT_FOUND: 'NOT_FOUND',
  AGENT_DISABLED: 'TARGET_UNAVAILABLE',
  TASK_NOT_FOUND: 'NOT_FOUND',
  WORKSPACE_NOT_FOUND: 'NOT_FOUND',
  CONVERSATION_NOT_FOUND: 'NOT_FOUND',
  RESERVED_PROMPT: 'CONFLICT',
  TRIGGER_INVALID: 'CONFLICT',
  NAME_CONFLICT: 'CONFLICT',
  TASK_STATE_CONFLICT: 'CONFLICT',
  RUN_NOT_FOUND: 'NOT_FOUND',
  RUN_NOT_ACTIVE: 'CONFLICT',
  STALE_REVISION: 'CONFLICT'
} as const satisfies Record<AgentTaskDomainErrorCode, RemoteFailure['reason']>

function boundFailureMessage(message: string): string {
  return message
    .slice(0, 512)
    .replace(/[\uD800-\uDBFF]$/, '')
    .toWellFormed()
}

function mapTaskMutationError(error: unknown): never {
  if (error instanceof RemoteRpcError) throw error
  if (error instanceof AgentTaskDomainError) {
    throw new RemoteRpcError(TASK_DOMAIN_ERROR_TO_REMOTE_REASON[error.code], boundFailureMessage(error.message))
  }
  if (error instanceof AgentSessionArchiveBusyError) {
    throw new RemoteRpcError('CONFLICT', boundFailureMessage(error.message))
  }
  if (isDataApiError(error)) {
    throw new RemoteRpcError(mapDataApiErrorToRemoteReason(error.code), boundFailureMessage(error.message))
  }
  throw error
}

function toWorkspaceSource(selection: AgentWorkspaceSelection): AgentSessionWorkspaceSource {
  switch (selection.kind) {
    case 'system':
      return { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    case 'registered':
      return { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: selection.id }
    default:
      return assertNever(selection, 'Unexpected task workspace selection')
  }
}

function toTimeTrigger(trigger: TaskTriggerInput): TimeTrigger {
  switch (trigger.kind) {
    case 'cron':
      return {
        kind: 'cron',
        expr: trigger.expr,
        ...(trigger.timezone !== undefined ? { timezone: trigger.timezone } : {}),
        ...(trigger.limit !== undefined ? { limit: trigger.limit } : {})
      }
    case 'interval':
      return {
        kind: 'interval',
        ms: trigger.ms,
        ...(trigger.anchor !== undefined ? { anchor: trigger.anchor } : {})
      }
    case 'once':
      return { kind: 'once', at: trigger.at }
    default:
      return assertNever(trigger, 'Unexpected task trigger')
  }
}

function toCreateReuse(reuse: TaskReuseInput | undefined): Pick<AgentTaskForm, 'reuseSession' | 'reuseSessionId'> {
  if (!reuse) return {}
  switch (reuse.kind) {
    case 'fresh':
      return { reuseSession: false }
    case 'reuse':
      return {
        reuseSession: true,
        ...(reuse.sessionId ? { reuseSessionId: reuse.sessionId } : {})
      }
    default:
      return assertNever(reuse, 'Unexpected task reuse mode')
  }
}

function toUpdateReuse(reuse: TaskReuseInput | undefined): Pick<AgentTaskPatch, 'reuseSession' | 'reuseSessionId'> {
  if (!reuse) return {}
  switch (reuse.kind) {
    case 'fresh':
      return { reuseSession: false }
    case 'reuse':
      return {
        reuseSession: true,
        ...(reuse.sessionId !== undefined ? { reuseSessionId: reuse.sessionId } : {})
      }
    default:
      return assertNever(reuse, 'Unexpected task reuse mode')
  }
}

function toTimeoutMinutes(timeoutMinutes: number | undefined): number | null | undefined {
  if (timeoutMinutes === undefined) return undefined
  return timeoutMinutes === 0 ? null : timeoutMinutes
}

function toCancelDisposition(outcome: JobCancelResult['outcome']): 'cancelled' | 'timed_out' {
  switch (outcome) {
    case 'cancelled':
      return 'cancelled'
    case 'timed-out':
      return 'timed_out'
    case 'not-cancellable':
      throw new RemoteRpcError('CONFLICT', 'Task run is no longer active')
    default:
      return assertNever(outcome, 'Unexpected cancel outcome')
  }
}

function requireVisibleTask(taskId: string) {
  const task = agentTaskService.getTaskById(taskId)
  if (!task) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
  return task
}

export function createTaskMutationHandlers(ctx: AgentHandlerContext): AgentHandlerMap<TaskMutationMethod> {
  return {
    'agent.tasks.pause': async (params, auth) => {
      const receipt = await ctx.command(auth, 'agent.tasks.pause', params, undefined, async () => {
        try {
          const existing = requireVisibleTask(params.taskId)
          const paused = await application.get('AgentJobsService').pauseTask(existing.agentId, params.taskId, {
            strictState: true,
            beforeExecute: () => ctx.access.requireAgent()
          })
          if (!paused) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
          return { status: 'applied', result: { task: getTask(paused.id) } }
        } catch (error) {
          mapTaskMutationError(error)
        }
      })
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.resume': async (params, auth) => {
      const receipt = await application.get('AgentJobsService').withTaskLock(params.taskId, async () => {
        ctx.access.requireAgent()
        return await ctx.command(auth, 'agent.tasks.resume', params, undefined, async () => {
          try {
            const existing = requireVisibleTask(params.taskId)
            const resumed = application
              .get('AgentJobsService')
              .resumeTask(existing.agentId, params.taskId, { strictState: true })
            if (!resumed) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
            return { status: 'applied', result: { task: getTask(resumed.id) } }
          } catch (error) {
            mapTaskMutationError(error)
          }
        })
      })
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.run': async (params, auth) => {
      const { receipt } = await application.get('AgentJobsService').runTaskNow(params.taskId, {
        idempotencyKey: `remote-task-run:${auth.deviceId}:${auth.grantId}:${params.commandId}`,
        runInTx: (enqueueTx) => {
          ctx.access.requireAgent()
          return ctx.applyCommand(auth, 'agent.tasks.run', params, undefined, (tx) => {
            try {
              return { status: 'applied', result: enqueueTx(tx) }
            } catch (error) {
              mapTaskMutationError(error)
            }
          })
        }
      })
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.runs.cancel': async (params, auth) => {
      const receipt = await ctx.command(auth, 'agent.tasks.runs.cancel', params, undefined, async () => {
        try {
          const existing = requireVisibleTask(params.taskId)
          const cancelResult = await application
            .get('AgentJobsService')
            .cancelTaskRun(existing.agentId, params.taskId, params.runId, 'Cancelled via remote access', {
              beforeExecute: () => ctx.access.requireAgent()
            })
          const disposition = toCancelDisposition(cancelResult.outcome)
          return {
            status: 'applied',
            result: { taskId: params.taskId, runId: params.runId, disposition }
          }
        } catch (error) {
          mapTaskMutationError(error)
        }
      })
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.create': async (params, auth) => {
      let created: { taskId: string; sessionLinksChanged: boolean; boundSessionId?: string } | undefined
      const { receipt, applied } = await ctx.applyCommand(auth, 'agent.tasks.create', params, undefined, (tx) => {
        try {
          const form: AgentTaskForm = {
            name: params.name,
            prompt: params.prompt,
            trigger: toTimeTrigger(params.trigger),
            workspace: toWorkspaceSource(params.workspace),
            timeoutMinutes: toTimeoutMinutes(params.timeoutMinutes),
            ...toCreateReuse(params.reuse),
            channelIds: undefined
          }
          created = application.get('AgentJobsService').createTaskTx(tx, params.agentId, form)
          return { status: 'applied', result: { taskId: created.taskId } }
        } catch (error) {
          mapTaskMutationError(error)
        }
      })
      if (applied && created) {
        application.get('AgentJobsService').afterTaskCreated(params.agentId, created.taskId, {
          sessionLinksChanged: created.sessionLinksChanged,
          boundSessionId: created.boundSessionId
        })
      }
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.update': async (params, auth) => {
      const receipt = await application.get('AgentJobsService').withTaskLock(params.taskId, async () => {
        ctx.access.requireAgent()
        let updatedInfo:
          | {
              agentId: string
              taskId: string
              triggerChanged: boolean
              sessionLinksChanged: boolean
              affectedSessionIds: string[]
            }
          | undefined
        const { receipt: commandReceipt, applied } = await ctx.applyCommand(
          auth,
          'agent.tasks.update',
          params,
          undefined,
          (tx) => {
            try {
              const owner = agentTaskService.getTaskOwnerByIdTx(tx, params.taskId)
              if (!owner) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
              const patch: AgentTaskPatch = {
                ...(params.name !== undefined ? { name: params.name } : {}),
                ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
                ...(params.trigger !== undefined ? { trigger: toTimeTrigger(params.trigger) } : {}),
                ...(params.workspace !== undefined ? { workspace: toWorkspaceSource(params.workspace) } : {}),
                ...(params.timeoutMinutes !== undefined
                  ? { timeoutMinutes: toTimeoutMinutes(params.timeoutMinutes) }
                  : {}),
                ...toUpdateReuse(params.reuse),
                channelIds: undefined
              }
              const result = application.get('AgentJobsService').updateTaskTx(tx, owner.agentId, params.taskId, patch, {
                expectedUpdatedAt: params.expectedUpdatedAt
              })
              if (!result) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
              updatedInfo = { ...result, agentId: owner.agentId }
              // Omit volatile TaskDetail from the durable receipt so post-commit timer re-arming
              // never leaves a stale updatedAt or null nextRunAt frozen in remote_command.
              return { status: 'applied', result: { taskId: params.taskId } }
            } catch (error) {
              mapTaskMutationError(error)
            }
          }
        )
        if (applied && updatedInfo) {
          application.get('AgentJobsService').afterTaskUpdated(updatedInfo.agentId, updatedInfo)
        }
        return commandReceipt
      })
      ctx.access.requireAgent()
      return receipt
    },

    'agent.tasks.delete': async (params, auth) => {
      const receipt = await ctx.command(auth, 'agent.tasks.delete', params, undefined, async () => {
        try {
          const existing = requireVisibleTask(params.taskId)
          const deleted = await application.get('AgentJobsService').deleteTask(existing.agentId, params.taskId, {
            deleteConversations: params.deleteConversations,
            beforeExecute: () => ctx.access.requireAgent()
          })
          if (!deleted) throw new RemoteRpcError('NOT_FOUND', 'Task not found')
          return {
            status: 'applied',
            result: { taskId: params.taskId, deleted: true as const }
          }
        } catch (error) {
          mapTaskMutationError(error)
        }
      })
      ctx.access.requireAgent()
      return receipt
    }
  }
}
