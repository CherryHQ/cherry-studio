import {
  CallToolResultSchema,
  type ClientCapabilitiesSchema,
  type ServerCapabilitiesSchema
} from '@modelcontextprotocol/core'
import * as z from 'zod'

type CallToolResult = z.infer<typeof CallToolResultSchema>
type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>
type ServerCapabilities = z.infer<typeof ServerCapabilitiesSchema>

export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks'
export const TASK_GET_METHOD = 'tasks/get'
export const TASK_UPDATE_METHOD = 'tasks/update'
export const TASK_CANCEL_METHOD = 'tasks/cancel'
export const TASK_STATUS_NOTIFICATION_METHOD = 'notifications/tasks'

export const MIN_TASK_POLL_INTERVAL_MS = 1_000
export const DEFAULT_TASK_POLL_INTERVAL_MS = 2_000

export const TaskStatusSchema = z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled'])
export type TaskStatus = z.infer<typeof TaskStatusSchema>

export const TaskSchema = z.looseObject({
  taskId: z.string().min(1),
  status: TaskStatusSchema,
  statusMessage: z.string().optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.number().int().nonnegative().nullable(),
  pollIntervalMs: z.number().int().positive().optional(),
  _meta: z.record(z.string(), z.unknown()).optional()
})
export type Task = z.infer<typeof TaskSchema>

export const CreateTaskResultSchema = TaskSchema.extend({
  resultType: z.literal('task')
})
export type CreateTaskResult = z.infer<typeof CreateTaskResultSchema>

export const JsonRpcErrorObjectSchema = z.looseObject({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional()
})
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>

export const WorkingTaskSchema = TaskSchema.extend({
  status: z.literal('working')
})
export type WorkingTask = z.infer<typeof WorkingTaskSchema>

export const InputRequiredTaskSchema = TaskSchema.extend({
  status: z.literal('input_required'),
  inputRequests: z.record(z.string(), z.unknown())
})
export type InputRequiredTask = z.infer<typeof InputRequiredTaskSchema>

export const CompletedTaskSchema = TaskSchema.extend({
  status: z.literal('completed'),
  result: z.record(z.string(), z.unknown())
})
export type CompletedTask = z.infer<typeof CompletedTaskSchema>

export const FailedTaskSchema = TaskSchema.extend({
  status: z.literal('failed'),
  error: JsonRpcErrorObjectSchema
})
export type FailedTask = z.infer<typeof FailedTaskSchema>

export const CancelledTaskSchema = TaskSchema.extend({
  status: z.literal('cancelled')
})
export type CancelledTask = z.infer<typeof CancelledTaskSchema>

export const DetailedTaskSchema = z.discriminatedUnion('status', [
  WorkingTaskSchema,
  InputRequiredTaskSchema,
  CompletedTaskSchema,
  FailedTaskSchema,
  CancelledTaskSchema
])
export type DetailedTask = z.infer<typeof DetailedTaskSchema>

export const GetTaskParamsSchema = z.looseObject({
  taskId: z.string().min(1)
})
export const GetTaskResultSchema = DetailedTaskSchema

export const UpdateTaskParamsSchema = z.looseObject({
  taskId: z.string().min(1),
  // On 2026-07-28, Protocol.liftWireOnlyMaterial moves `inputResponses` to `ctx.mcpReq.inputResponses`.
  inputResponses: z.record(z.string(), z.unknown()).optional()
})
export const UpdateTaskResultSchema = z.looseObject({})

export const CancelTaskParamsSchema = z.looseObject({
  taskId: z.string().min(1)
})
export const CancelTaskResultSchema = z.looseObject({})

export const TaskStatusNotificationParamsSchema = DetailedTaskSchema

export const CallToolOrTaskWireResultSchema = z.union([CreateTaskResultSchema, CallToolResultSchema])
export type CallToolOrTaskOutcome =
  | { kind: 'complete'; result: CallToolResult }
  | { kind: 'task'; task: CreateTaskResult }

export function isCreateTaskResult(value: unknown): value is CreateTaskResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { resultType?: unknown }).resultType === 'task' &&
    typeof (value as { taskId?: unknown }).taskId === 'string'
  )
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function normalizePollIntervalMs(pollIntervalMs?: number): number {
  return Math.max(MIN_TASK_POLL_INTERVAL_MS, pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function serverSupportsTasks(capabilities?: ServerCapabilities): boolean {
  return isPlainRecord(capabilities?.extensions?.[TASKS_EXTENSION_ID])
}

export function clientSupportsTasks(capabilities?: ClientCapabilities): boolean {
  return isPlainRecord(capabilities?.extensions?.[TASKS_EXTENSION_ID])
}
