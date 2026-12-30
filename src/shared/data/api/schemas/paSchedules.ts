import * as z from 'zod'

import { TimeTriggerSchema } from './jobs'

const ReferenceSchema = z.string().min(1).max(256)
const PlanOwnerSchema = z.enum(['global', 'project', 'work'])
const PlanExecutionSchema = z.enum(['remind', 'work', 'coordinate'])
const PlanAwarenessSchema = z.enum(['lookup', 'next_turn', 'wake'])
const PlanDeliverySchema = z.enum(['always', 'conditional', 'silent'])
const PlanTextSchema = z
  .string()
  .min(1)
  .max(10_000)
  .refine((text) => Boolean(text.trim()), 'Provide non-blank text.')
const PlanTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('work'), ref: ReferenceSchema, expectedRevision: z.int().positive().optional() }),
  z.strictObject({ kind: z.literal('session'), ref: ReferenceSchema }),
  z.strictObject({ kind: z.literal('coordinator'), workspaceId: ReferenceSchema.optional() })
])

export const PlanInputSchema = z
  .strictObject({
    item: z.int().min(1).max(64).optional(),
    owner: PlanOwnerSchema,
    workspaceId: ReferenceSchema.optional(),
    ownerWorkRef: ReferenceSchema.optional(),
    ownerWorkRevision: z.int().positive().optional(),
    execution: PlanExecutionSchema,
    target: PlanTargetSchema.optional(),
    awareness: PlanAwarenessSchema,
    delivery: PlanDeliverySchema,
    condition: PlanTextSchema.optional(),
    instruction: PlanTextSchema,
    attachments: z.array(ReferenceSchema).max(32).optional(),
    timezone: z.string().min(1).max(120),
    trigger: TimeTriggerSchema,
    onceDelaySeconds: z.int().positive().optional(),
    observeOnCreate: z.boolean().optional(),
    hasDependencies: z.boolean().optional(),
    deadline: z.boolean().optional(),
    notifyDuringQuietHours: z.boolean().optional()
  })
  .superRefine((plan, ctx) => {
    const invalid = (field: keyof typeof plan, message: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message })
    if ((plan.owner === 'work') !== Boolean(plan.ownerWorkRef))
      invalid('ownerWorkRef', 'A work-owned plan requires an existing work reference.')
    if (plan.ownerWorkRevision !== undefined && !plan.ownerWorkRef)
      invalid('ownerWorkRevision', 'Specify the work owner.')
    if ((plan.owner === 'global' && plan.workspaceId) || (plan.owner === 'project' && !plan.workspaceId))
      invalid('workspaceId', 'Select a workspace for a project plan.')
    if (
      (plan.execution === 'work' && plan.target?.kind !== 'work' && plan.target?.kind !== 'session') ||
      (plan.execution === 'coordinate' && plan.target && plan.target.kind !== 'coordinator') ||
      (plan.execution === 'remind' && plan.target)
    )
      invalid('target', 'Select a target that matches the execution mode.')
    if ((plan.delivery === 'conditional') !== (plan.condition !== undefined))
      invalid('condition', 'Conditional delivery requires the user’s condition.')
    if ((plan.hasDependencies || plan.deadline) && plan.awareness !== 'wake')
      invalid('awareness', 'Plans with dependencies or a deadline must wake their owner.')
    if (plan.execution === 'remind' && plan.delivery === 'conditional')
      invalid('execution', 'Select work or a coordinator to evaluate a delivery condition.')
    if (plan.observeOnCreate && plan.execution === 'remind')
      invalid('observeOnCreate', 'Reminders use the scheduled time.')
    try {
      new Intl.DateTimeFormat('en', { timeZone: plan.timezone })
    } catch {
      invalid('timezone', 'Select a valid time zone.')
    }
    if (plan.trigger.kind === 'cron' && plan.trigger.timezone && plan.trigger.timezone !== plan.timezone)
      invalid('timezone', 'Use the same time zone in the plan and its trigger.')
  })

export type PlanInput = z.infer<typeof PlanInputSchema>

export type PlanReference = { ref: string; name: string }

const PaPlanSourceSchema = z.strictObject({
  ref: ReferenceSchema,
  name: z.string(),
  sessionId: ReferenceSchema,
  sourceRef: ReferenceSchema,
  fileEntryId: ReferenceSchema.optional(),
  workspaceFileId: z.uuid().optional()
})

const PaPlanSchema = z.object({
  revision: z.int().positive(),
  operationKey: ReferenceSchema,
  intentDigest: ReferenceSchema,
  originSessionId: ReferenceSchema,
  originSourceRef: ReferenceSchema,
  targetAuthoritySessionId: ReferenceSchema,
  owner: PlanOwnerSchema,
  ownerSessionId: ReferenceSchema,
  ownerWorkRef: ReferenceSchema.optional(),
  reportSessionId: ReferenceSchema,
  workspaceId: ReferenceSchema.optional(),
  execution: PlanExecutionSchema,
  targetSessionId: ReferenceSchema.optional(),
  targetWorkspaceId: ReferenceSchema.optional(),
  targetAgentId: ReferenceSchema.optional(),
  targetBranch: ReferenceSchema.optional(),
  targetEnvironmentId: ReferenceSchema.optional(),
  targetCheckoutIdentity: ReferenceSchema.optional(),
  targetWorkRef: ReferenceSchema.optional(),
  awareness: PlanAwarenessSchema,
  delivery: PlanDeliverySchema,
  condition: z.string().optional(),
  instruction: z.string().min(1),
  sources: z.array(PaPlanSourceSchema),
  timezone: z.string().min(1),
  onceDelaySeconds: z.int().positive().optional(),
  observeOnCreate: z.boolean(),
  hasDependencies: z.boolean().optional(),
  deadline: z.boolean().optional(),
  notifyDuringQuietHours: z.boolean().optional(),
  removed: z.boolean().optional()
})

export type PaPlan = z.infer<typeof PaPlanSchema>
export type PaPlanSource = z.infer<typeof PaPlanSourceSchema>

export const PA_PLAN_METADATA_KEY = 'paPlan'

/** Malformed managed rows remain private and are rejected at execution. */
export function isPaPlanMetadata(metadata: unknown): boolean {
  return typeof metadata === 'object' && metadata !== null && Object.hasOwn(metadata, PA_PLAN_METADATA_KEY)
}

export function readPaPlan(metadata: Record<string, unknown>): PaPlan | null {
  const parsed = PaPlanSchema.safeParse(metadata[PA_PLAN_METADATA_KEY])
  return parsed.success ? parsed.data : null
}

export const PlanChangeActionSchema = z.enum(['edit', 'pause', 'resume', 'run', 'remove'])
export type PlanChangeAction = z.infer<typeof PlanChangeActionSchema>

const PlanTimezoneSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((timeZone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone })
      return true
    } catch {
      return false
    }
  }, 'Select a valid time zone.')

export const PlanEditPatchSchema = z
  .strictObject({
    instruction: PlanTextSchema.optional(),
    delivery: PlanDeliverySchema.optional(),
    condition: PlanTextSchema.optional(),
    timezone: PlanTimezoneSchema.optional(),
    trigger: TimeTriggerSchema.optional(),
    notifyDuringQuietHours: z.boolean().optional()
  })
  .superRefine((patch, ctx) => {
    if (Object.values(patch).every((value) => value === undefined))
      ctx.addIssue({ code: 'custom', message: 'Provide at least one change.' })
    if (patch.trigger?.kind !== 'cron' || !patch.trigger.timezone) return
    if (
      !PlanTimezoneSchema.safeParse(patch.trigger.timezone).success ||
      (patch.timezone && patch.timezone !== patch.trigger.timezone)
    )
      ctx.addIssue({ code: 'custom', path: ['trigger', 'timezone'], message: 'Use a valid matching time zone.' })
  })
export type PlanEditPatch = z.infer<typeof PlanEditPatchSchema>

const PlanChangeIdentity = { id: ReferenceSchema, expectedRevision: z.int().positive() }
export const PlanChangeInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...PlanChangeIdentity, action: z.literal('edit'), patch: PlanEditPatchSchema }),
  z.strictObject({ ...PlanChangeIdentity, action: z.literal('run'), operationId: ReferenceSchema }),
  z.strictObject({ ...PlanChangeIdentity, action: z.enum(['pause', 'resume', 'remove']) })
])
export type PlanChangeInput = z.infer<typeof PlanChangeInputSchema>

export const PlanQuerySchema = z.strictObject({ workspaceId: ReferenceSchema.optional() })
export type PaScheduleSchemas = {
  '/pa/schedules': { GET: { query?: z.infer<typeof PlanQuerySchema>; response: PlanCardData[] } }
}

export type PlanRunReceiptOutcome = 'notified' | 'dispatched_work' | 'no_change' | 'quiet_hours' | 'failed' | 'missed'

export type PlanRunReceipt = {
  id: string
  at: number
  outcome: PlanRunReceiptOutcome
  workRef?: string
  summary?: string
}

export type PlanCardData = Pick<
  PaPlan,
  | 'revision'
  | 'owner'
  | 'workspaceId'
  | 'execution'
  | 'timezone'
  | 'awareness'
  | 'delivery'
  | 'condition'
  | 'instruction'
  | 'notifyDuringQuietHours'
> & {
  id: string
  projectName?: string
  target?: PlanReference
  sources: PlanReference[]
  trigger: z.infer<typeof TimeTriggerSchema>
  nextRun: string | null
  initialCheckFinishedAt?: number
  actions: PlanChangeAction[]
  queuedCount: number
  runningCount: number
  missedCount: number
  recentRuns?: PlanRunReceipt[]
  state: 'active' | 'paused' | 'completed' | 'blocked' | 'missed'
  blocker?: 'unavailable' | 'binding'
}
