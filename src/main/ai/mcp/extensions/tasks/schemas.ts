import {
  CallToolResultSchema,
  CreateMessageResultSchema,
  ElicitResultSchema,
  ListRootsResultSchema,
  type ClientCapabilitiesSchema,
  type ServerCapabilitiesSchema
} from '@modelcontextprotocol/core'
import * as tasks from '@modelcontextprotocol/core/ext/tasks'
import * as z from 'zod'

type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>
type ServerCapabilities = z.infer<typeof ServerCapabilitiesSchema>

export const TASKS_EXTENSION_ID = tasks.TASKS_EXTENSION_ID
export const TASK_GET_METHOD = tasks.GetTaskRequestSchema.shape.method.value
export const TASK_UPDATE_METHOD = tasks.UpdateTaskRequestSchema.shape.method.value
export const TASK_CANCEL_METHOD = tasks.CancelTaskRequestSchema.shape.method.value
export const TASK_STATUS_NOTIFICATION_METHOD = 'notifications/tasks'

export const MIN_TASK_POLL_INTERVAL_MS = 1_000
const DEFAULT_TASK_POLL_INTERVAL_MS = 2_000

export type { TaskStatus, CreateTaskResult, DetailedTask } from '@modelcontextprotocol/core/ext/tasks'

// The wire schema accepts arbitrary records, but SDK update() requires typed input results.
export const TaskInputResponsesSchema = z.record(
  z.string(),
  z.union([ElicitResultSchema, ListRootsResultSchema, CreateMessageResultSchema])
)

export { DetailedTaskSchema as TaskStatusNotificationParamsSchema } from '@modelcontextprotocol/core/ext/tasks'

export const CallToolOrTaskWireResultSchema = z.union([tasks.CreateTaskResultSchema, CallToolResultSchema])
export function isCreateTaskResult(
  value: z.infer<typeof CallToolOrTaskWireResultSchema>
): value is tasks.CreateTaskResult {
  return value.resultType === 'task'
}

export function isTerminalTaskStatus(status: tasks.TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function normalizePollIntervalMs(pollIntervalMs?: number | null): number {
  return Math.max(MIN_TASK_POLL_INTERVAL_MS, pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function supportsTasks(capabilities?: ClientCapabilities | ServerCapabilities): boolean {
  return isPlainRecord(capabilities?.extensions?.[TASKS_EXTENSION_ID])
}
