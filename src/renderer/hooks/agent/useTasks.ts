import type { TFunction } from 'i18next'
import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useDataChange, useInvalidateCache, usePaginatedQuery, useQuery } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { ResponseForPath } from '@shared/data/api/paths'
import type { ListTasksQuery } from '@shared/data/api/schemas/agents'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'

const logger = loggerService.withContext('useTasks')

/**
 * Task reads stay on DataApi (`useQuery` below); task commands go through the
 * IpcApi `ai.agent.task.*` routes (schedule mutations are mixed-effect and
 * must not ride DataApi — see api-design-guidelines.md). After a successful
 * command the DataApi read keys are invalidated explicitly since IpcApi has no
 * auto-refresh tie-in.
 */
const taskListReadKeys = (agentId: string) => ['/agent-tasks', `/agents/${agentId}/tasks`]

const taskReadKeys = (agentId: string) => taskListReadKeys(agentId).flatMap((key) => [key, `${key}/*`])

export const TASKS_PAGE_LIMIT = 50

/** Trigger-validation failures carry a branchable code — map them to the form hint instead of the raw parser message. */
const taskCommandErrorMessage = (error: unknown, t: TFunction, fallbackPrefix: string): string => {
  if (error instanceof IpcError && error.code === aiErrorCodes.AI_AGENT_TASK_TRIGGER_INVALID) {
    return t('agent.tasks.error.triggerInvalid')
  }
  return formatErrorMessageWithPrefix(error, fallbackPrefix)
}

/** All scheduled tasks across every agent, optionally filtered by status. */
export const useAllTasks = (status?: ListTasksQuery['status']) => {
  const { items, total, page, error, isLoading, hasNext, hasPrev, nextPage, prevPage, refresh, goToPage } =
    usePaginatedQuery('/agent-tasks', {
      limit: TASKS_PAGE_LIMIT,
      query: status ? { status } : {},
      swrOptions: {
        keepPreviousData: false,
        ...(status ? { dedupingInterval: 0 } : {}),
        onSuccess: (response: ResponseForPath<'/agent-tasks', 'GET'>) => {
          const lastPage = Math.max(1, Math.ceil(response.total / TASKS_PAGE_LIMIT))
          if (status && response.page === page && page > lastPage) goToPage(lastPage)
        }
      }
    })
  useDataChange('/agent-tasks', () => refresh())
  return {
    tasks: items,
    total,
    page,
    pageCount: Math.ceil(total / TASKS_PAGE_LIMIT),
    error,
    isLoading,
    hasNext,
    hasPrev,
    nextPage,
    prevPage,
    refetch: refresh
  }
}

/** One page of an Agent's tasks with counts for the full list. */
export const useAgentTasks = (agentId: string, page = 1) => {
  const { data, error, isLoading, refetch } = useQuery('/agents/:agentId/tasks', {
    params: { agentId },
    query: { page, limit: TASKS_PAGE_LIMIT },
    swrOptions: { keepPreviousData: false }
  })
  useDataChange('/agent-tasks', () => void refetch())
  return { tasks: data?.items ?? [], total: data?.total, activeTotal: data?.activeTotal, error, isLoading }
}

export const useTask = (taskId: string | null) => {
  const activated = useRef(false)
  const { data, error, isLoading, refetch } = useQuery('/agent-tasks/:taskId', {
    params: { taskId: taskId! },
    enabled: !!taskId,
    swrOptions: { keepPreviousData: false }
  })
  useEffect(() => {
    // Activity hides unsubscribe from changes; refresh when the conversation becomes visible again.
    if (activated.current && taskId) void refetch()
    activated.current = true
  }, [taskId, refetch])
  useDataChange('/agent-tasks/:taskId', (effects) => {
    if (effects.some((effect) => !effect.entityIds || (taskId !== null && effect.entityIds.includes(taskId)))) {
      void refetch()
    }
  })
  return {
    task: data,
    error,
    isLoading,
    refetch
  }
}

export const useCreateTask = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const createTask = useCallback(
    async (agentId: string, form: AgentTaskForm): Promise<ScheduledTaskEntity | undefined> => {
      try {
        const task = await ipcApi.request('ai.agent.task.create', { agentId, ...form })
        toast.success({ key: 'create-task', title: t('common.create_success') })
        await invalidate(taskReadKeys(agentId))
        return task
      } catch (error) {
        toast.error(taskCommandErrorMessage(error, t, t('agent.tasks.error.createFailed', 'Failed to create task')))
        return undefined
      }
    },
    [invalidate, t]
  )
  return { createTask }
}

export const useUpdateTask = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const updateTask = useCallback(
    async (agentId: string, taskId: string, patch: AgentTaskPatch): Promise<ScheduledTaskEntity | undefined> => {
      try {
        const task = await ipcApi.request('ai.agent.task.update', { agentId, taskId, patch })
        toast.success({ key: 'update-task', title: t('common.update_success') })
        await invalidate(taskReadKeys(agentId))
        return task
      } catch (error) {
        toast.error(taskCommandErrorMessage(error, t, t('agent.tasks.error.updateFailed', 'Failed to update task')))
        return undefined
      }
    },
    [invalidate, t]
  )
  return { updateTask }
}

/** Pause / resume are dedicated idempotent commands (not an `enabled` PATCH field) — see ai.agent.task.* schemas. */
export const useSetTaskEnabled = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const setTaskEnabled = useCallback(
    async (agentId: string, taskId: string, enabled: boolean): Promise<ScheduledTaskEntity | undefined> => {
      try {
        const task = enabled
          ? await ipcApi.request('ai.agent.task.resume', { agentId, taskId })
          : await ipcApi.request('ai.agent.task.pause', { agentId, taskId })
        toast.success({ key: 'update-task', title: t('common.update_success') })
        await invalidate(taskReadKeys(agentId))
        return task
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.tasks.error.updateFailed', 'Failed to update task')))
        return undefined
      }
    },
    [invalidate, t]
  )
  return { setTaskEnabled }
}

export const useRunTask = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const runTask = useCallback(
    async (agentId: string, taskId: string): Promise<boolean> => {
      try {
        await ipcApi.request('ai.agent.task.run', { agentId, taskId })
        toast.success({ key: 'run-task', title: t('agent.tasks.runTriggered') })
        // The triggered job row is persisted before the command resolves, so
        // the logs key (under `/tasks/*`) picks up the pending run right away.
        await invalidate(taskReadKeys(agentId))
        return true
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.tasks.error.runFailed', 'Failed to run task')))
        return false
      }
    },
    [invalidate, t]
  )
  return { runTask }
}

/**
 * User approval of a `command` guard — the only path that can write the
 * approval record. `expectedCommand` is the exact string rendered to the user;
 * main refuses when the stored command has changed under the open dialog.
 */
export const useApproveTaskGuard = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const approveTaskGuard = useCallback(
    async (agentId: string, taskId: string, expectedCommand: string): Promise<ScheduledTaskEntity | undefined> => {
      try {
        const task = await ipcApi.request('ai.agent.task.approve_guard', { agentId, taskId, expectedCommand })
        toast.success({ key: 'approve-task-guard', title: t('agent.tasks.guard.approveSuccess') })
        await invalidate(taskReadKeys(agentId))
        return task
      } catch (error) {
        // A stale dialog (agent changed the command after render) fails closed here;
        // refresh so reopening the dialog shows the command that is actually current.
        toast.error(formatErrorMessageWithPrefix(error, t('agent.tasks.error.updateFailed', 'Failed to update task')))
        await invalidate(taskReadKeys(agentId)).catch(() => {})
        return undefined
      }
    },
    [invalidate, t]
  )
  return { approveTaskGuard }
}

export const useDeleteTask = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const deleteTask = useCallback(
    async (
      agentId: string,
      taskId: string,
      options?: { onDeleted?: () => void | Promise<void>; deleteConversations?: boolean }
    ): Promise<boolean> => {
      try {
        await ipcApi.request('ai.agent.task.delete', {
          agentId,
          taskId,
          deleteConversations: options?.deleteConversations
        })
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.tasks.error.deleteFailed', 'Failed to delete task')))
        return false
      }

      toast.success({ key: 'delete-task', title: t('common.delete_success') })
      let shouldInvalidateTaskDetails = true
      try {
        await options?.onDeleted?.()
      } catch (error) {
        shouldInvalidateTaskDetails = false
        logger.warn('Post-delete navigation failed', error as Error)
      }

      try {
        await invalidate(shouldInvalidateTaskDetails ? taskReadKeys(agentId) : taskListReadKeys(agentId))
      } catch (error) {
        logger.warn('Failed to refresh task data after deletion', error as Error)
      }
      return true
    },
    [invalidate, t]
  )
  return { deleteTask }
}
