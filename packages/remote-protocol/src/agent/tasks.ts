import * as z from 'zod'

import { executionFailureSchema } from '../failure'
import { decimal, digest, opaqueId, pageOf, pageParams, timestamp, unicodeText } from '../values'
import { commandBase, commandMethod, method } from './primitives'
import { contentRefSchema, workspaceSelectionSchema } from './resources'

export const taskStatusSchema = z.enum(['active', 'paused', 'completed', 'missed'])
export const taskNameInputSchema = unicodeText
  .min(1)
  .max(200)
  .refine((s) => s === s.trim(), 'Task name must be trimmed')
  .refine((s) => {
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i)
      if (code === 0 || code === 9 || code === 10 || code === 13) return false
    }
    return true
  }, 'Task name cannot contain control characters')
  .refine((s) => !s.startsWith('__'), 'Task name cannot start with "__"')

export const taskPromptInputSchema = unicodeText
  .min(1)
  .max(32_768)
  .refine((s) => s.trim().length > 0, 'Task prompt must not be empty')

export const taskTriggerInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cron'),
    expr: unicodeText
      .min(1)
      .max(4096)
      .refine((s) => s.trim().length > 0, 'Cron expression must not be empty'),
    timezone: unicodeText.min(1).max(256).optional(),
    limit: z.number().int().positive().optional()
  }),
  z.strictObject({
    kind: z.literal('interval'),
    ms: z.number().int().min(1).max(2_147_483_647),
    anchor: z.enum(['createdAt', 'lastRun']).optional()
  }),
  z.strictObject({
    kind: z.literal('once'),
    at: z.number().int().nonnegative()
  })
])

export const taskTimeoutMinutesInputSchema = z.union([z.literal(0), z.number().min(1).max(10_080)])

export const taskReuseInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fresh') }),
  z.strictObject({ kind: z.literal('reuse'), sessionId: opaqueId.nullable().optional() })
])
export const taskTriggerSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    kind: z.literal('cron'),
    expr: unicodeText.min(1).max(4096),
    timezone: unicodeText.max(256).optional(),
    limit: z.number().int().positive().optional()
  }),
  z.looseObject({
    kind: z.literal('interval'),
    ms: z.number().int().positive(),
    anchor: z.enum(['createdAt', 'lastRun']).optional()
  }),
  z.looseObject({ kind: z.literal('once'), at: z.number().int().nonnegative() })
])

export const taskSummarySchema = z.looseObject({
  taskId: opaqueId,
  agentId: opaqueId,
  name: unicodeText.max(4096),
  status: taskStatusSchema,
  trigger: taskTriggerSchema,
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp
})

export const taskDetailSchema = taskSummarySchema.extend({
  prompt: z.union([z.strictObject({ text: unicodeText.max(4096) }), z.strictObject({ ref: contentRefSchema })]),
  timeoutMinutes: z.number().nonnegative(),
  workspace: workspaceSelectionSchema,
  reuse: z.discriminatedUnion('kind', [
    z.looseObject({ kind: z.literal('fresh') }),
    z.looseObject({ kind: z.literal('reuse'), sessionId: opaqueId.nullable() })
  ])
})

export const taskResultLocationSchema = z.discriminatedUnion('kind', [
  z.looseObject({ kind: z.literal('none') }),
  z.looseObject({ kind: z.literal('session'), sessionId: opaqueId }),
  z.looseObject({ kind: z.literal('unavailable') })
])
const run = {
  runId: opaqueId,
  taskId: opaqueId,
  createdAt: timestamp,
  scheduledAt: timestamp,
  summary: unicodeText.max(200).nullable(),
  resultLocation: taskResultLocationSchema
}
const terminal = { ...run, startedAt: timestamp.nullable(), finishedAt: timestamp.nullable() }
export const taskRunSchema = z.discriminatedUnion('status', [
  z.looseObject({ ...run, status: z.literal('queued'), startedAt: z.null(), cancelRequested: z.boolean() }),
  z.looseObject({
    ...run,
    status: z.literal('running'),
    startedAt: timestamp.nullable(),
    cancelRequested: z.boolean()
  }),
  z.looseObject({
    ...terminal,
    status: z.literal('completed'),
    outcome: z.enum(['executed', 'skipped', 'unknown'])
  }),
  z.looseObject({ ...terminal, status: z.literal('failed'), failure: executionFailureSchema }),
  z.looseObject({ ...terminal, status: z.literal('cancelled') })
])

export const taskMethods = {
  'agent.tasks.list': method(
    z.strictObject({
      ...pageParams,
      agentId: opaqueId.optional(),
      statuses: z.array(taskStatusSchema).min(1).max(4).optional()
    }),
    pageOf(taskSummarySchema)
  ),
  'agent.tasks.get': method(z.strictObject({ taskId: opaqueId }), z.looseObject({ task: taskDetailSchema })),
  'agent.tasks.runs.list': method(z.strictObject({ taskId: opaqueId, ...pageParams }), pageOf(taskRunSchema)),
  'agent.tasks.runs.get': method(
    z.strictObject({ taskId: opaqueId, runId: opaqueId }),
    z.looseObject({ run: taskRunSchema })
  ),
  'agent.tasks.content.read': method(
    z.strictObject({
      taskId: opaqueId,
      contentId: opaqueId,
      revision: decimal,
      offset: decimal,
      maxBytes: z.number().int().min(1).max(24_576)
    }),
    z.looseObject({
      contentId: opaqueId,
      revision: decimal,
      offset: decimal,
      dataBase64: z.string().max(32_768),
      nextOffset: decimal,
      eof: z.boolean(),
      sha256: digest
    })
  ),
  'agent.tasks.pause': method(z.strictObject({ taskId: opaqueId }), z.looseObject({ task: taskDetailSchema })),
  'agent.tasks.resume': method(z.strictObject({ taskId: opaqueId }), z.looseObject({ task: taskDetailSchema })),
  'agent.tasks.run': commandMethod(z.strictObject({ ...commandBase, taskId: opaqueId })),
  'agent.tasks.runs.cancel': commandMethod(z.strictObject({ ...commandBase, taskId: opaqueId, runId: opaqueId })),
  'agent.tasks.create': commandMethod(
    z.strictObject({
      ...commandBase,
      agentId: opaqueId,
      name: taskNameInputSchema,
      prompt: taskPromptInputSchema,
      trigger: taskTriggerInputSchema,
      workspace: workspaceSelectionSchema,
      timeoutMinutes: taskTimeoutMinutesInputSchema.optional(),
      reuse: taskReuseInputSchema.optional()
    })
  ),
  'agent.tasks.update': method(
    z
      .strictObject({
        taskId: opaqueId,
        expectedUpdatedAt: timestamp.optional(),
        name: taskNameInputSchema.optional(),
        prompt: taskPromptInputSchema.optional(),
        trigger: taskTriggerInputSchema.optional(),
        workspace: workspaceSelectionSchema.optional(),
        timeoutMinutes: taskTimeoutMinutesInputSchema.optional(),
        reuse: taskReuseInputSchema.optional()
      })
      .refine(
        (input) =>
          input.name !== undefined ||
          input.prompt !== undefined ||
          input.trigger !== undefined ||
          input.workspace !== undefined ||
          input.timeoutMinutes !== undefined ||
          input.reuse !== undefined,
        'At least one mutable task field must be provided'
      ),
    z.looseObject({ task: taskDetailSchema })
  ),
  'agent.tasks.delete': commandMethod(
    z.strictObject({
      ...commandBase,
      taskId: opaqueId,
      deleteConversations: z.boolean().optional()
    })
  )
}

export type TaskMethod = keyof typeof taskMethods
export type TaskStatus = z.infer<typeof taskStatusSchema>
export type TaskTrigger = z.infer<typeof taskTriggerSchema>
export type TaskTriggerInput = z.infer<typeof taskTriggerInputSchema>
export type TaskReuseInput = z.infer<typeof taskReuseInputSchema>
export type TaskSummary = z.infer<typeof taskSummarySchema>
export type TaskDetail = z.infer<typeof taskDetailSchema>
export type TaskRun = z.infer<typeof taskRunSchema>
export type TaskResultLocation = z.infer<typeof taskResultLocationSchema>
