import type { Schema } from '@earendil-works/pi-schema'
import { omit } from 'es-toolkit'
import { v7 as uuidv7 } from 'uuid'
import * as z from 'zod'

import { application } from '@application'
import { agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { MAX_WORK_ITEMS } from '@data/services/assistantAssignments'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import {
  allowQuietHoursOverride,
  bufferQuietHoursItemTx,
  getPaEventSubscriptionState,
  isWithinQuietHours,
  notifyPaEventSubscriptionsChanged,
  recordPaEventSubscriptionReceipt,
  recordPaEventSubscriptionReceiptTx
} from '@data/services/paQuietHours'
import { readPaQuietHoursTx } from '@data/services/paSettings'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import {
  listCoordinatorEventCatalog,
  listCoordinatorEventSubscriptions,
  McpEventInputCorrection,
  subscribeCoordinatorEvent,
  unsubscribeCoordinatorEvent
} from '@main/ai/agents/paEventWake'
import { schedulePaQuietHoursFlush } from '@main/ai/agents/paQuietHoursRuntime'
import { InvalidPlanInputError } from '@main/ai/agents/paSchedulePlans'
import { coordinateProject, describeProjectAssignment } from '@main/ai/agentSession/coordinatorAssignments'
import {
  cancelWork,
  describeDispatchWork,
  dispatchWork,
  listWorkTargets,
  steerWork,
  type WorkReceipt
} from '@main/ai/agentSession/coordinatorDispatch'
import { publishPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { AttachmentCapabilityError } from '@main/ai/agentSession/coordinatorMaterialAccess'
import {
  changeCoordinatorPlan,
  createCoordinatorPlan,
  listCoordinatorPlanRuns,
  listCoordinatorPlans
} from '@main/ai/agentSession/coordinatorPlans'
import { createManagedProject } from '@main/ai/agentSession/coordinatorProjects'
import { declareUserText, requestPlanDelivery } from '@main/ai/agentSession/coordinatorPublication'
import {
  AssignmentChoiceRequired,
  AssignmentNotReady,
  InvalidReplyError,
  replyToParent
} from '@main/ai/agentSession/coordinatorReply'
import { assertCoordinatorTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { inspectProjectOnboarding } from '@main/ai/agentSession/projectOnboardingRecon'
import { resolveSafeProjectDirectoryPath, UnsafeProjectPathError } from '@main/ai/agentSession/projectPathGuard'
import { InvalidWorkMaterialError } from '@main/ai/messages/coordinatorAttachments'
import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { DataApiErrorFactory, ErrorCode, isDataApiError, isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE, AgentWorkspaceNameSchema } from '@shared/data/api/schemas/agentWorkspaces'
import { CronTriggerSchema, IntervalTriggerSchema } from '@shared/data/api/schemas/jobs'
import { PlanChangeActionSchema, PlanEditPatchSchema, PlanInputSchema } from '@shared/data/api/schemas/paSchedules'
import { ProjectPolicyOverrideSchema } from '@shared/data/api/schemas/personalAssistant'

import { createCoordinatorHistoryTools, HistoryInputCorrection } from './coordinatorHistoryTools'
import { CRON_ACTIONS } from './schedules'

export class DispatchInputCorrection extends Error {}

export interface CoordinatorTool {
  delegation?: boolean
  requiresInputRef?: boolean
  describeApproval?: (
    origin: TrustedTurn,
    args: Record<string, unknown>
  ) => ReturnType<typeof describeDispatchWork> | { preview: { kind: 'internal-batch' }; identity?: never }
  name: string
  description: string
  parameters: Schema<Record<string, unknown>>
  execute(
    origin: TrustedTurn,
    args: Record<string, unknown>,
    signal: AbortSignal,
    approvedIdentity?: string
  ): Promise<{ output: string; isError?: boolean }>
}

export function tool<S extends z.ZodType>(
  name: string,
  description: string,
  input: S,
  execute: (
    origin: TrustedTurn,
    args: z.output<S>,
    signal: AbortSignal,
    approvedIdentity?: string
  ) => Promise<unknown> | unknown,
  parameters: z.ZodObject | S = input
): CoordinatorTool {
  return {
    name,
    requiresInputRef: name !== 'list_work',
    description,
    parameters: z.toJSONSchema(parameters, { target: 'draft-7' }) as Schema<Record<string, unknown>>,
    async execute(origin, args, signal, approvedIdentity) {
      signal.throwIfAborted()
      const parsed = input.safeParse(args)
      if (!parsed.success) return { isError: true, output: invalidArguments(parsed.error) }
      try {
        return { output: JSON.stringify(await execute(origin, parsed.data, signal, approvedIdentity)) }
      } catch (error) {
        signal.throwIfAborted()
        return toolFailure(error)
      }
    }
  }
}

// Strict object schemas contribute field names and array indices. Never echo raw values or extra keys.
function invalidArguments(error: z.ZodError) {
  const fields = [...new Set(error.issues.map(({ path }) => path.join('.')).filter(Boolean))]
  return fields.length
    ? 'Invalid arguments. Check the required fields and allowed values for ' + fields.slice(0, 8).join(', ') + '.'
    : 'Invalid arguments. Use only the listed fields and valid IDs.'
}

const workOwnerHint = 'Provide owner_work_id and owner_work_revision together only for owner=work.'
const planHints = new Map<PropertyKey, string>([
  [
    'workspaceId',
    'Use owner=project with the selected project or specify workspace_id for a project plan. Use owner=global only outside projects.'
  ],
  ['ownerWorkRef', workOwnerHint],
  ['ownerWorkRevision', workOwnerHint],
  [
    'target',
    'For execution=work supply target with kind work (work_id and expected_revision) or session (session_id). For coordinate omit target or use kind coordinator. For remind omit target.'
  ],
  ['condition', 'Provide condition exactly when delivery=conditional.'],
  ['awareness', 'Set awareness=wake for hasDependencies or deadline.'],
  ['execution', 'Conditional delivery requires execution=work or coordinate.'],
  ['observeOnCreate', 'Omit observeOnCreate for reminders.'],
  ['timezone', 'Use a valid timezone and match trigger.timezone if set.'],
  [
    'trigger',
    'For once triggers, pass either delay_seconds (positive integer) or at (epoch ms or ISO-8601 datetime with time), never both.'
  ]
])

type MaterialRequest = { delivery_id?: string; transfer?: boolean }

function attachmentCorrection(input?: MaterialRequest) {
  const hint =
    'Selected attachments are unavailable for this input. Use list_work to choose current file_ handles or local positions such as f1.'
  return input?.delivery_id && !input.transfer
    ? hint + ' To revise the same work without new materials, keep delivery_id and omit attachments.'
    : hint
}

function toolFailure(error: unknown, input?: MaterialRequest) {
  if (error instanceof InvalidWorkMaterialError) return { isError: true, output: attachmentCorrection(input) }
  if (error instanceof InvalidPlanInputError) {
    const hints = new Set(error.fields.map((field) => planHints.get(field)).filter(Boolean))
    return { isError: true, output: [...hints].join(' ') || 'Check the plan fields and their allowed combinations.' }
  }
  if (
    error instanceof DispatchInputCorrection ||
    error instanceof HistoryInputCorrection ||
    error instanceof InvalidReplyError ||
    error instanceof McpEventInputCorrection
  )
    return { isError: true, output: error.message }
  if (error instanceof AssignmentChoiceRequired)
    return { isError: true, output: JSON.stringify({ code: error.code, choices: error.choices }) }
  if (error instanceof AssignmentNotReady)
    return { isError: true, output: JSON.stringify({ code: error.code, message: error.message }) }
  if (error instanceof AttachmentCapabilityError) return { isError: true, output: error.message }
  return {
    isError: true,
    output: 'The operation could not be confirmed. Check current work and available targets before retrying.'
  }
}

const id = z.string().min(1).max(256)
const endTurn = z
  .boolean()
  .optional()
  .describe('Set true on the last successful answer or final report only when nothing remains to do in this turn.')
const input_id = id.optional().describe('The input message ID. Required when multiple inputs share this turn.')
const resultAttachments = z
  .array(z.strictObject({ delivery_id: id, file_entry_id: id }))
  .min(1)
  .optional()
const workVersion = {
  work_id: id.optional().describe('Stable work ID. Supply expected_revision with this field.'),
  expected_revision: z.int().positive().optional().describe('The work revision you observed.')
}
const attachmentReference = z.string().regex(/^(?:file_[a-f0-9]{16}|f[1-9][0-9]*)$/)
const attachmentHint =
  'Pass needed file_ handles (or local positions such as f1) from the current request, or [] when this assignment needs no attached files.'
const dispatch = z.strictObject({
  input_id,
  message: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Instructions for this deliverable, formulated from the current request. Include the context this recipient needs.'
    ),
  attachments: z.array(attachmentReference).max(32).optional().describe(attachmentHint),
  title: z.string().trim().min(1).max(140).describe('Short user-visible title for the work.'),
  delivery_id: id
    .optional()
    .describe('To revise or transfer, pass the delivery_id of the version you observed. Omit for new work.'),
  transfer: z
    .literal(true)
    .optional()
    .describe(
      'Use only for an explicit transfer to another eligible session in the same workspace. Supply delivery_id and session_id.'
    ),
  agent_id: id.optional().describe('Explicitly requested agent. Omit to use Cherry Assistant.'),
  session_id: id.optional().describe('An eligible existing session, only for an explicit target.'),
  workspace_id: id
    .optional()
    .describe('Omit to inherit the current project. New work outside a project defaults to a private directory.'),
  environment_id: id.optional().describe('Requested active worktree in this workspace.'),
  new_worktree: z
    .literal(true)
    .optional()
    .describe(
      'Create a new isolated Git worktree from the workspace HEAD for this new assignment. Requires a Git workspace. Never combine with session_id, environment_id or delivery_id. No automatic merge.'
    )
})

type WorkTargets = ReturnType<typeof listWorkTargets>

function resolveDispatchInput(targets: WorkTargets, args: z.output<typeof dispatch>) {
  const work = targets.delivery(args.delivery_id)
  return {
    message: args.message,
    title: args.title,
    transfer: args.transfer,
    attachments: args.attachments,
    target_agent_id: targets.agent(args.agent_id),
    target_session_id: targets.session(args.session_id),
    workspace_id: targets.workspace(args.workspace_id),
    environment: targets.environment(args.environment_id),
    new_worktree: args.new_worktree,
    workRef: work?.workRef,
    expectedRevision: work?.revision
  }
}

const projectRequest = dispatch
  .omit({
    new_worktree: true,
    transfer: true,
    session_id: true,
    agent_id: true,
    workspace_id: true,
    environment_id: true
  })
  .extend({
    workspace_id: id.describe('Workspace ID from list_work. An ordinary workspace can be coordinated on first use.'),
    message: dispatch.shape.message
      .optional()
      .describe(
        'Optional assignment for the project coordinator. The current user request accompanies it automatically.'
      ),
    acceptance: z
      .string()
      .trim()
      .min(1)
      .describe('Concrete criteria for accepting the result of this project assignment.')
  })
function resolveProject(targets: WorkTargets, args: z.output<typeof projectRequest>) {
  const work = targets.delivery(args.delivery_id)
  return {
    project: targets.workspace(args.workspace_id)!,
    message: args.message,
    title: args.title,
    acceptance: args.acceptance,
    attachments: args.attachments,
    workRef: work?.workRef,
    expectedRevision: work?.revision
  }
}

function assertExplicitAttachmentChoice(
  targets: WorkTargets,
  inputs: ReadonlyArray<{ delivery_id?: string; attachments?: readonly string[] }>
) {
  if (
    targets.visible.materials.length > 0 &&
    inputs.every((item) => !item.delivery_id) &&
    inputs.every((item) => item.attachments === undefined)
  ) {
    throw new DispatchInputCorrection(
      `Current request includes attachments (${targets.visible.materials.join(', ')}). Pass attachments: [...] on the items that need them, or attachments: [] to dispatch without attachments.`
    )
  }
}

function delegationTool<S extends typeof dispatch | typeof projectRequest, Input>(
  name: string,
  description: string,
  schema: S,
  member: z.ZodObject,
  resolve: (targets: WorkTargets, args: z.output<S>) => Input,
  describe: (origin: TrustedTurn, input: Input) => ReturnType<typeof describeDispatchWork>,
  submit: (origin: TrustedTurn, input: Input, signal: AbortSignal, identity?: string) => Promise<WorkReceipt>
): CoordinatorTool {
  const batch = z.strictObject({
    input_id,
    items: z.array(member).min(1).max(MAX_WORK_ITEMS)
  })
  const modelMember = member.extend({
    attachments: z.array(attachmentReference).max(32).describe(attachmentHint)
  })
  // Keep the provider schema a plain object. Main validates the two mutually exclusive forms.
  const parameters = schema.partial().extend({
    items: z
      .array(modelMember)
      .min(1)
      .max(MAX_WORK_ITEMS)
      .optional()
      .describe('Submit independent assignments in order. Only input_id may be shared.')
  })
  function parse(row: Record<string, unknown>): z.output<S> {
    const parsed = schema.safeParse(row)
    if (!parsed.success) throw new DispatchInputCorrection(invalidArguments(parsed.error))
    const input = parsed.data as z.output<S>
    if ('transfer' in input && input.transfer && (!input.delivery_id || !input.session_id))
      throw new DispatchInputCorrection('A transfer requires delivery_id and session_id.')
    return input
  }

  function parseBatch(args: Record<string, unknown>) {
    const parsed = batch.safeParse(args)
    if (!parsed.success)
      throw new DispatchInputCorrection(
        invalidArguments(parsed.error) + ' Give each item its own fields and submit new worktrees separately.'
      )
    const { input_id, items } = parsed.data
    return items.map((row) => parse({ ...row, input_id }))
  }

  function preview(origin: TrustedTurn, input: Input, args: z.output<S>) {
    try {
      const view = describe(origin, input)
      if (view.preview.kind === 'dispatch-work' && view.preview.effect === 'new-worktree') {
        const registry = application.get('PluginRegistryService')
        if (
          registry.getRuntime('builtin.vcs').runtimeState !== 'active' ||
          !registry.getProvider(agentWorkspaceProvisionerToken, 'worktree', 'builtin.vcs')
        ) {
          throw new DispatchInputCorrection(
            'Work was not dispatched. The Git worktree provider is unavailable. Ask the user to enable Git (VCS) in Extensions before retrying.'
          )
        }
      }
      return view
    } catch (error) {
      if (!(error instanceof InvalidWorkMaterialError)) throw error
      throw new DispatchInputCorrection(attachmentCorrection(args))
    }
  }

  return {
    name,
    requiresInputRef: true,
    delegation: true,
    description:
      description +
      ' To send an uploaded file, put its file_ handle in attachments. Naming a file in message does not attach it.' +
      ' For multiple deliverables, use items. Put attachments in the same item as the title, never in a separate item.' +
      ' When revising the same work without new files, pass attachments: [] (or omit attachments on a single call).' +
      ' Identical requests for the same input return the same receipt. Use distinct titles for independent copies. Results arrive automatically. Correct only failed items. You may finish other requests in this turn.',
    parameters: z.toJSONSchema(parameters, { target: 'draft-7' }) as Schema<Record<string, unknown>>,
    describeApproval(origin, args) {
      if (!('items' in args)) {
        const targets = listWorkTargets(origin)
        const input = parse(args)
        assertExplicitAttachmentChoice(targets, [input])
        return preview(origin, resolve(targets, input), input)
      }
      // The batch schema disallows checkouts. Each recipient is verified immediately before admission.
      const inputs = parseBatch(args)
      assertExplicitAttachmentChoice(listWorkTargets(origin), inputs)
      return { preview: { kind: 'internal-batch' } }
    },
    async execute(origin, args, signal, approvedIdentity) {
      signal.throwIfAborted()
      const many = 'items' in args
      try {
        const inputs = many ? parseBatch(args) : [parse(args)]
        const initialTargets = listWorkTargets(origin)
        assertExplicitAttachmentChoice(initialTargets, inputs)
        const items: (
          | { item: number; accepted: true; work_id: string; revision: number; session_id: string; delivery_id: string }
          | { title: string; accepted: false; error: string }
        )[] = []
        for (const [index, input] of inputs.entries()) {
          signal.throwIfAborted()
          try {
            // A prior item may have created this project's coordinator or the default worker.
            const target = resolve(index === 0 ? initialTargets : listWorkTargets(origin), input)
            const identity =
              many || (!approvedIdentity && args.new_worktree === true)
                ? preview(origin, target, input).identity
                : approvedIdentity
            const row = await submit(origin, target, signal, identity)
            items.push({
              item: row.item,
              accepted: true,
              work_id: row.workRef,
              revision: row.revision,
              session_id: row.sessionId,
              delivery_id: row.deliveryId
            })
          } catch (error) {
            signal.throwIfAborted()
            const failure = toolFailure(error, input)
            if (!many) return failure
            items.push({ title: input.title, accepted: false, error: failure.output })
          }
        }
        const isError = items.some((row) => !row.accepted)
        const output = many ? { items } : items[0]
        return { output: JSON.stringify(output), ...(isError && { isError }) }
      } catch (error) {
        signal.throwIfAborted()
        return toolFailure(error)
      }
    }
  }
}

const scheduleFields = PlanInputSchema.shape
const modelOnceTriggerSchema = z.strictObject({
  kind: z.literal('once'),
  delay_seconds: z
    .int()
    .positive()
    .max(86_400 * 365)
    .optional()
    .describe(
      'Relative delay from now in seconds (e.g. 120 for "in 2 minutes"). Use this directly for relative delays instead of running shell commands to check the clock.'
    ),
  at: z
    .union([z.number().int().min(0), z.string().trim().min(1).max(64)])
    .optional()
    .describe(
      'Exact firing time as Unix epoch milliseconds or an ISO-8601 datetime string (e.g. "2026-12-29T09:00:00+08:00"). Provide either delay_seconds or at, not both.'
    )
})
const modelTimeTriggerSchema = z.discriminatedUnion('kind', [
  CronTriggerSchema,
  IntervalTriggerSchema,
  modelOnceTriggerSchema
])
const modelPlanEditPatchSchema = z
  .strictObject({
    ...omit(PlanEditPatchSchema.shape, ['trigger']),
    trigger: modelTimeTriggerSchema.optional()
  })
  .superRefine((patch, ctx) => {
    if (Object.values(patch).every((value) => value === undefined))
      ctx.addIssue({ code: 'custom', message: 'Provide at least one change.' })
  })
const createSchedule = z.strictObject({
  input_id,
  item: scheduleFields.item,
  owner: scheduleFields.owner
    .optional()
    .describe(
      'Defaults to "project" when in a selected project, "work" when owner_work_id is set, otherwise "global".'
    ),
  workspace_id: id
    .optional()
    .describe('For owner=project, use a workspace ID from list_work, including an ordinary workspace on first use.'),
  owner_work_id: id.optional().describe('Work ID when work owns the plan.'),
  owner_work_revision: z.int().positive().optional(),
  execution: scheduleFields.execution.describe(
    'Use remind for a fixed notice, work for a bound session, or coordinate when the plan requires decisions or delegation.'
  ),
  target: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('work'), work_id: id, expected_revision: z.int().positive() }),
      z.strictObject({ kind: z.literal('session'), session_id: id }),
      z.strictObject({
        kind: z.literal('coordinator'),
        workspace_id: id.optional().describe('Workspace of an already bound project coordinator.')
      })
    ])
    .optional()
    .describe(
      'For a project-owned coordinate plan, omit target to use the project coordinator. To use global Personal Assistant within the same project, provide a coordinator target without its workspace_id field.'
    ),
  awareness: scheduleFields.awareness
    .optional()
    .describe(
      'Owner status only (defaults to "lookup", or "wake" when hasDependencies/deadline is set). Use lookup for on-demand status, next_turn for the next relevant input, or wake to recheck pending work immediately. Select coordinate for decisions.'
    ),
  delivery: scheduleFields.delivery
    .optional()
    .describe('Defaults to "always" (or "conditional" when condition is provided).'),
  instruction: scheduleFields.instruction.describe(
    'For execution="remind", this text is shown verbatim to the user with no model rewrite — write ONLY the clean user-facing reminder text (e.g. "蓝杉回执 67"), never scheduling, one-shot, or channel meta-instructions. For execution="work" or "coordinate", write the task prompt and constraints for the executor.'
  ),
  condition: scheduleFields.condition.describe(
    'For conditional delivery, specify exactly when to notify the user. Keep their thresholds and exceptions.'
  ),
  attachments: z.array(attachmentReference).max(32).optional().describe(attachmentHint),
  timezone: scheduleFields.timezone
    .optional()
    .describe('IANA timezone (defaults to trigger.timezone or the host local timezone).'),
  trigger: modelTimeTriggerSchema,
  observeOnCreate: scheduleFields.observeOnCreate.describe(
    'Optionally inspect selected attachments in a private read-only turn at creation. This does not change the schedule or notify the user.'
  ),
  hasDependencies: scheduleFields.hasDependencies,
  deadline: scheduleFields.deadline,
  notifyDuringQuietHours: scheduleFields.notifyDuringQuietHours
})
const scheduleIdentity = z.strictObject({ input_id, plan_id: id, expected_revision: z.int().positive() })
const scheduleRuns = z.strictObject({
  action: z.literal('runs'),
  input_id,
  plan_id: id.optional(),
  run_id: id.optional()
})
const scheduleCommand = z.discriminatedUnion('action', [
  createSchedule.extend({ action: z.literal('add') }),
  z.strictObject({ action: z.literal('list'), input_id }),
  scheduleIdentity.extend({ action: z.literal('update'), patch: modelPlanEditPatchSchema }),
  scheduleIdentity.extend({ action: PlanChangeActionSchema.exclude(['edit']) }),
  scheduleRuns
])

// Providers require a plain top-level object. Validate each action against its strict command before dispatch.
const scheduleParameters = z.strictObject({
  action: z.enum([...CRON_ACTIONS, 'run']),
  ...createSchedule.partial().shape,
  ...scheduleIdentity.partial().shape,
  run_id: scheduleRuns.shape.run_id,
  patch: modelPlanEditPatchSchema.optional()
})

function createCoordinatorCron(projectRoot: boolean) {
  return tool(
    CRON_TOOL_NAME,
    projectRoot
      ? 'Look up recent runs for plans managed by this project. Filter by plan_id or run_id.'
      : 'Manage Personal Assistant plans on explicit request. For add, provide execution, instruction, and trigger (for relative once delays use trigger.delay_seconds directly; for execution="remind" write only the user-facing reminder text in instruction). owner, awareness, delivery, and timezone default cleanly when omitted. Resolve targets with list_work. For changes, pass plan_id and the listed revision as expected_revision. Only update requires a nonempty patch. Use run to start once and runs to check status by plan_id or run_id.',
    projectRoot ? scheduleRuns : scheduleCommand,
    (origin, input) => {
      switch (input.action) {
        case 'runs':
          return listCoordinatorPlanRuns(origin, omit(input, ['input_id', 'action']))
        case 'list':
          return listCoordinatorPlans(origin)
        case 'add':
          return createCoordinatorPlan(origin, omit(input, ['input_id', 'action']))
        default:
          return changeCoordinatorPlan(origin, omit(input, ['input_id']))
      }
    },
    projectRoot ? scheduleRuns : scheduleParameters
  )
}

const mcpEventsCatalog = z.strictObject({
  action: z.literal('catalog'),
  input_id,
  server_id: id.optional().describe('Optional MCP server ID. Omit to list events across all active servers.')
})
const mcpEventsList = z.strictObject({
  action: z.literal('list'),
  input_id
})
const mcpEventsSubscribe = z.strictObject({
  action: z.literal('subscribe'),
  input_id,
  server_id: id.describe('MCP server ID publishing the event (use action=catalog to discover).'),
  event_name: id.describe('Exact event name advertised by the server.'),
  instruction: z.string().trim().min(1).describe('What to check or report when matching events arrive.'),
  lifecycle: z
    .enum(['once', 'ttl', 'manual', 'persistent'])
    .optional()
    .describe(
      'Subscription lifetime: "persistent" (default), "once" (auto-removes after first match), "ttl" (requires ttl_seconds), or "manual".'
    ),
  ttl_seconds: z
    .int()
    .positive()
    .max(86_400 * 30)
    .optional()
    .describe('Lifetime in seconds; required when lifecycle="ttl".'),
  debounce_ms: z.int().min(200).max(10_000).optional().describe('Batching window in milliseconds (200–10000).'),
  arguments: z.record(z.string(), z.unknown()).optional(),
  permission_profile: z
    .enum(['readonly_notify', 'elevated'])
    .optional()
    .describe('"readonly_notify" (default, safe read-only wakeup) or "elevated" (interactive turn only).'),
  notify_during_quiet_hours: z
    .boolean()
    .optional()
    .describe('Set true only when the user asks for urgent notifications from this subscription during Quiet Hours.')
})
const mcpEventsUnsubscribe = z.strictObject({
  action: z.literal('unsubscribe'),
  input_id,
  subscription_id: id.describe('Subscription ID returned by action=subscribe or action=list.')
})
const mcpEventsCommand = z.discriminatedUnion('action', [
  mcpEventsCatalog,
  mcpEventsList,
  mcpEventsSubscribe,
  mcpEventsUnsubscribe
])
const mcpEventsParameters = z.strictObject({
  action: z.enum(['catalog', 'list', 'subscribe', 'unsubscribe']),
  input_id,
  server_id: mcpEventsSubscribe.shape.server_id.optional(),
  event_name: mcpEventsSubscribe.shape.event_name.optional(),
  instruction: mcpEventsSubscribe.shape.instruction.optional(),
  lifecycle: mcpEventsSubscribe.shape.lifecycle,
  ttl_seconds: mcpEventsSubscribe.shape.ttl_seconds,
  debounce_ms: mcpEventsSubscribe.shape.debounce_ms,
  arguments: mcpEventsSubscribe.shape.arguments,
  permission_profile: mcpEventsSubscribe.shape.permission_profile,
  notify_during_quiet_hours: mcpEventsSubscribe.shape.notify_during_quiet_hours,
  subscription_id: mcpEventsUnsubscribe.shape.subscription_id.optional()
})

function createCoordinatorMcpEvents() {
  return tool(
    'mcp_events',
    'Inspect or manage external MCP event subscriptions for this Personal Assistant. Use action=catalog to discover events, action=list to view subscriptions, action=subscribe to watch an event, and action=unsubscribe to stop one.',
    mcpEventsCommand,
    (origin, input, signal) => {
      switch (input.action) {
        case 'catalog':
          return listCoordinatorEventCatalog(origin, { server_id: input.server_id }, signal)
        case 'list':
          return listCoordinatorEventSubscriptions(origin)
        case 'subscribe':
          return subscribeCoordinatorEvent(origin, omit(input, ['action', 'input_id']))
        case 'unsubscribe':
          return unsubscribeCoordinatorEvent(origin, { subscription_id: input.subscription_id })
      }
    },
    mcpEventsParameters
  )
}

const projectListSchema = z.strictObject({
  action: z.literal('list'),
  input_id
})
const projectEnableSchema = z
  .strictObject({
    action: z.literal('enable'),
    input_id,
    workspace_id: id.optional().describe('Workspace ID from project(action="list") to enable.'),
    path: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Absolute local folder path to register (with user approval on first use) and enable as a Personal Assistant project.'
      ),
    name: AgentWorkspaceNameSchema.optional().describe('Optional display name when registering a new local path.'),
    instructions: z.string().optional().describe('Optional initial project instructions.'),
    policy_override: ProjectPolicyOverrideSchema.nullable().optional()
  })
  .refine(({ workspace_id, path }) => (workspace_id !== undefined) !== (path !== undefined), {
    message: 'Provide exactly one of workspace_id or path for action="enable".'
  })
const projectCreateManagedSchema = z.strictObject({
  action: z.literal('create_managed'),
  input_id,
  name: AgentWorkspaceNameSchema.describe('Display name for the new managed project workspace.'),
  instructions: z.string().optional().describe('Optional initial project instructions.'),
  policy_override: ProjectPolicyOverrideSchema.nullable().optional()
})
const projectUpdateSchema = z
  .strictObject({
    action: z.literal('update'),
    input_id,
    workspace_id: id,
    expected_revision: z.int().nonnegative().describe('Latest project revision observed from project(action="list").'),
    name: AgentWorkspaceNameSchema.optional(),
    instructions: z.string().optional(),
    policy_override: ProjectPolicyOverrideSchema.nullable().optional()
  })
  .refine(
    ({ name, instructions, policy_override }) =>
      name !== undefined || instructions !== undefined || policy_override !== undefined
  )
const projectLifecycleSchema = z.strictObject({
  action: z.enum(['pause', 'resume', 'archive']),
  input_id,
  workspace_id: id,
  expected_revision: z.int().positive().describe('Latest project revision observed from project(action="list").'),
  name: AgentWorkspaceNameSchema.optional(),
  instructions: z.string().optional(),
  policy_override: ProjectPolicyOverrideSchema.nullable().optional()
})
const projectResolveProposalSchema = z.strictObject({
  action: z.literal('resolve_proposal'),
  input_id,
  workspace_id: id,
  proposal_id: id,
  decision: z.enum(['accept', 'dismiss']),
  rule_text: z.string().trim().min(1).max(500).optional(),
  expected_revision: z.int().positive().optional()
})
const projectCommandSchema = z.discriminatedUnion('action', [
  projectListSchema,
  projectEnableSchema,
  projectCreateManagedSchema,
  projectUpdateSchema,
  projectLifecycleSchema,
  projectResolveProposalSchema
])
const projectParameters = z.strictObject({
  action: z.enum(['list', 'enable', 'create_managed', 'update', 'pause', 'resume', 'archive', 'resolve_proposal']),
  input_id,
  workspace_id: id.optional(),
  path: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Absolute local folder path for action="enable" when the directory is not yet registered.'),
  name: AgentWorkspaceNameSchema.optional(),
  instructions: z.string().optional(),
  policy_override: ProjectPolicyOverrideSchema.nullable().optional(),
  expected_revision: z.int().nonnegative().optional(),
  proposal_id: id.optional(),
  decision: z.enum(['accept', 'dismiss']).optional(),
  rule_text: z.string().trim().min(1).max(500).optional()
})

function assertGlobalInteractiveProjectTurn(origin: TrustedTurn) {
  const binding = personalAssistantService.getCoordinatorBinding(origin.sessionId)
  if (!binding || binding.workspaceId) {
    throw new DispatchInputCorrection('Only the global Personal Assistant can manage projects.')
  }
  try {
    assertCoordinatorTurn(origin, { interactiveOnly: true })
  } catch (error) {
    if (isDataApiError(error)) {
      throw new DispatchInputCorrection(
        'Project management actions require an interactive user turn in the global Personal Assistant.'
      )
    }
    throw error
  }
}

function mapProjectMutationError(error: unknown): never {
  if (isDataApiError(error)) {
    if (error.code === ErrorCode.CONFLICT) {
      throw new DispatchInputCorrection(
        'The project revision is outdated. Call project with action="list" to check the latest revision before retrying.'
      )
    }
    if (error.code === ErrorCode.NOT_FOUND) {
      throw new DispatchInputCorrection(
        'The requested workspace or proposal was not found. Call project with action="list" to check current items.'
      )
    }
  }
  throw error
}

function createCoordinatorProjectTool() {
  return tool(
    'project',
    'Inspect or manage Personal Assistant projects. Use action="list" to inspect projects and available workspaces; on interactive Global PA turns, use enable (accepts workspace_id or an absolute local folder path; returns project and onboarding recon), create_managed, update, pause, resume, archive, or resolve_proposal.',
    projectCommandSchema,
    async (origin, input) => {
      if (input.action === 'list') {
        assertCoordinatorTurn(origin)
        const binding = personalAssistantService.getCoordinatorBinding(origin.sessionId)
        if (!binding) throw new DispatchInputCorrection('Unavailable in this scope.')
        const projects = personalAssistantService.listProjects()
        if (binding.workspaceId) {
          return { projects: projects.filter((project) => project.workspaceId === binding.workspaceId) }
        }
        const enabledIds = new Set(projects.map((project) => project.workspaceId))
        const availableWorkspaces = agentWorkspaceService
          .list()
          .filter((workspace) => workspace.type === AGENT_WORKSPACE_TYPE.USER && !enabledIds.has(workspace.id))
          .map(({ id: workspaceId, name, path }) => ({ workspaceId, name, path }))
        return { projects, availableWorkspaces }
      }

      assertGlobalInteractiveProjectTurn(origin)
      try {
        switch (input.action) {
          case 'enable': {
            let workspaceId = input.workspace_id
            if (input.path !== undefined) {
              let canonicalPath: string
              try {
                canonicalPath = resolveSafeProjectDirectoryPath(input.path)
              } catch (error) {
                if (error instanceof UnsafeProjectPathError) {
                  throw new DispatchInputCorrection(error.message)
                }
                throw error
              }
              const workspace = application
                .get('AgentWorkspaceStorageService')
                .registerWorkspace(canonicalPath, input.name ? { name: input.name } : {})
              workspaceId = workspace.id
            }
            if (!workspaceId) {
              throw new DispatchInputCorrection('Provide exactly one of workspace_id or path for action="enable".')
            }
            let project = personalAssistantService.enableProject({ workspaceId })
            if (input.instructions !== undefined || input.policy_override !== undefined) {
              project = personalAssistantService.updateProject(workspaceId, {
                expectedRevision: project.revision,
                ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
                ...(input.policy_override !== undefined ? { policyOverride: input.policy_override } : {})
              })
            }
            const recon = await inspectProjectOnboarding(workspaceId)
            return { project, recon }
          }
          case 'create_managed': {
            let project = createManagedProject({ name: input.name, operationKey: uuidv7() })
            if (input.instructions !== undefined || input.policy_override !== undefined) {
              project = personalAssistantService.updateProject(project.workspaceId, {
                expectedRevision: project.revision,
                ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
                ...(input.policy_override !== undefined ? { policyOverride: input.policy_override } : {})
              })
            }
            return { project }
          }
          case 'update': {
            const project = personalAssistantService.updateProject(input.workspace_id, {
              expectedRevision: input.expected_revision,
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
              ...(input.policy_override !== undefined ? { policyOverride: input.policy_override } : {})
            })
            return { project }
          }
          case 'pause':
          case 'resume':
          case 'archive': {
            const state = input.action === 'pause' ? 'paused' : input.action === 'resume' ? 'active' : 'archived'
            const project = personalAssistantService.updateProject(input.workspace_id, {
              expectedRevision: input.expected_revision,
              state,
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
              ...(input.policy_override !== undefined ? { policyOverride: input.policy_override } : {})
            })
            return { project }
          }
          case 'resolve_proposal': {
            const project = personalAssistantService.resolveProjectProposal(input.workspace_id, input.proposal_id, {
              action: input.decision,
              ...(input.rule_text !== undefined ? { ruleText: input.rule_text } : {}),
              ...(input.expected_revision !== undefined ? { expectedRevision: input.expected_revision } : {})
            })
            return { project }
          }
        }
      } catch (error) {
        mapProjectMutationError(error)
      }
    },
    projectParameters
  )
}

export function createCoordinatorTools(projectRoot = false): CoordinatorTool[] {
  return [
    createCoordinatorCron(projectRoot),
    createCoordinatorMcpEvents(),
    createCoordinatorProjectTool(),
    ...createCoordinatorHistoryTools(tool),
    tool(
      'list_work',
      'Find authorized work, attachments and available targets. For saved project rules, find the active workspace here, then pass workspace_id to read project.instructions without delegating. Use work_id to inspect progress and the receipt. For a public result, receipt.delivered indicates whether delivery to the user is already recorded. Never guess a recipient.',
      z.strictObject({
        input_id,
        work_id: id.optional(),
        workspace_id: id
          .optional()
          .describe('Read this active project only. Omit on a receipt. Does not select a target for later actions.')
      }),
      (origin, args) => {
        if (!args.input_id && (origin.sourceRefs?.length ?? 0) > 1) return { requests: origin.sourceRefs }
        try {
          return listWorkTargets(origin, args.work_id, args.workspace_id).visible
        } catch (error) {
          if (!args.workspace_id || !isDataApiNotFoundError(error)) throw error
          throw new DispatchInputCorrection(
            'Unavailable in this scope. To inspect a receipt, use its current input_id and work_id and omit workspace_id.'
          )
        }
      }
    ),
    delegationTool(
      'dispatch_work',
      'Assign independent work asynchronously or revise existing work. Each assignment requires title and message. For uncertain targets or attachment references use list_work. Include the relevant context for each recipient. Request a new Git worktree separately. Acceptance does not mean completion.',
      dispatch,
      dispatch.omit({ input_id: true, new_worktree: true }),
      resolveDispatchInput,
      describeDispatchWork,
      dispatchWork
    ),
    delegationTool(
      'coordinate_project',
      'Ask a project coordinator to manage related work and report back. Use for project decisions or coordination across work. For saved rules alone, use list_work with workspace_id. The current user request text is included automatically. Each assignment requires title, workspace_id and acceptance. Include message for specific instructions.',
      projectRequest,
      projectRequest.omit({ input_id: true }),
      resolveProject,
      describeProjectAssignment,
      coordinateProject
    ),
    tool(
      'reply',
      'Report to the assigning coordinator. Routine progress is recorded without waking the owner. Send one final outcome only after checking the result. Use list_work to disambiguate assignments.',
      z.strictObject({
        input_id,
        assignment_id: id
          .optional()
          .describe('Use list_work.assignments[].assignment_id when multiple assignments are open.'),
        message: z.string().trim().min(1),
        final: z
          .boolean()
          .describe('Set true for the single concluding report (requires outcome); false for intermediate progress.'),
        needs_attention: z
          .boolean()
          .optional()
          .describe(
            'For non-final reports only. Request a decision or help now. Private schedules record progress without waking the owner.'
          ),
        end_turn: endTurn,
        outcome: z
          .enum(['success', 'partial', 'failed', 'cancelled'])
          .optional()
          .describe('Required for a final report. Omit for progress.'),
        attachments: resultAttachments
      }),
      async (origin, args) => {
        const receipt = await replyToParent(origin, args)
        return {
          reported: true,
          final: args.final,
          assignment_id: receipt.assignmentId,
          message_id: receipt.deliveryId,
          attention_queued: receipt.attentionQueued
        }
      }
    ),
    tool(
      'send_to_user',
      'Send user-visible text in Personal Assistant. On a receipt wakeup, pass that receipt as input_id (set covered_delivery_ids when combining multiple results from that same request; omit it when replying to that receipt alone or on any ordinary user input). Never wait or poll in the dispatching turn for pending workers—end the turn and deliver on the receipt wakeup. Use answer for a response, progress for a durable update, or notice for an MCP event wakeup notification. Use report_artifacts for files and render_ui for visual content. This never contacts third parties.',
      z.strictObject({
        input_id,
        message: z.string().trim().min(1),
        kind: z
          .enum(['answer', 'progress', 'notice'])
          .optional()
          .describe(
            'Use "answer" for a direct response, "progress" for a durable mid-task update, or "notice" for an MCP event wakeup notification.'
          ),
        end_turn: endTurn,
        covered_delivery_ids: z
          .array(id)
          .min(1)
          .max(MAX_WORK_ITEMS)
          .optional()
          .describe(
            'On a receipt wakeup only, name every successful delivery_id from the same original request that this combined answer settles (including the current receipt). Omit when replying to the current receipt alone or on any ordinary user input.'
          ),
        ...workVersion
      }),
      async (origin, args) => {
        if (origin.isEventWake) {
          const kind = args.kind ?? 'notice'
          if (kind !== 'notice')
            throw new DispatchInputCorrection('Event wakeups must use kind="notice" in send_to_user.')
          if (args.work_id || args.expected_revision || args.covered_delivery_ids)
            throw new DispatchInputCorrection(
              'Event wakeups cannot attach work_id, expected_revision, or covered_delivery_ids.'
            )
          const dbService = application.get('DbService')
          const now = Date.now()
          const quietHours = readPaQuietHoursTx(dbService.getDb())
          const eventSubscriptionId = origin.eventSubscriptionId
          if (quietHours.enabled && isWithinQuietHours(quietHours, now)) {
            assertCoordinatorTurn(origin)
            if (application.getExisting('AiStreamManager')?.isWriteQuiesced)
              throw DataApiErrorFactory.resourceLocked('Coordinator', origin.sessionId, 'paused delivery')
            const subscriptionState = eventSubscriptionId
              ? getPaEventSubscriptionState(dbService, eventSubscriptionId)
              : undefined
            const allowOverride =
              Boolean(eventSubscriptionId) &&
              subscriptionState?.notifyDuringQuietHours === true &&
              allowQuietHoursOverride(`event-sub:${eventSubscriptionId}`, now)
            if (allowOverride && eventSubscriptionId) {
              const declared = declareUserText(
                origin,
                { ...args, kind },
                {
                  quietHoursOverrideSubscriptionId: eventSubscriptionId
                }
              )
              recordPaEventSubscriptionReceipt(dbService, eventSubscriptionId, 'notified', now, origin.sourceRef)
              publishPaOutput(origin.sessionId)
              return declared
            }
            dbService.withWriteTx((tx) => {
              assistantPublicationService.authorizeDeclarationTx(tx, origin.sessionId, origin.sourceRef, {
                kind: 'notice'
              })
              const binding = personalAssistantService.getCoordinatorBindingTx(tx, origin.sessionId)
              bufferQuietHoursItemTx(tx, origin.sessionId, {
                id: uuidv7(),
                text: args.message,
                ...(binding?.workspaceId && { workspaceId: binding.workspaceId }),
                createdAt: now
              })
              if (eventSubscriptionId) {
                recordPaEventSubscriptionReceiptTx(tx, eventSubscriptionId, 'quiet_hours', now, origin.sourceRef)
              }
            })
            if (eventSubscriptionId) {
              notifyPaEventSubscriptionsChanged(eventSubscriptionId)
            }
            schedulePaQuietHoursFlush(origin.sessionId, quietHours)
            return { bufferedForMorningBrief: true }
          }
          const declared = declareUserText(origin, { ...args, kind })
          if (eventSubscriptionId) {
            recordPaEventSubscriptionReceipt(dbService, eventSubscriptionId, 'notified', now, origin.sourceRef)
          }
          publishPaOutput(origin.sessionId)
          return declared
        }
        if (!origin.scheduledRun) {
          try {
            const declared = declareUserText(origin, args)
            publishPaOutput(origin.sessionId)
            return declared
          } catch (error) {
            if (!isDataApiNotFoundError(error)) throw error
            if ((args.work_id === undefined) !== (args.expected_revision === undefined))
              throw new DispatchInputCorrection('Supply work_id and expected_revision together or omit both.')
            if (!args.covered_delivery_ids) throw error
            if (args.kind && args.kind !== 'answer')
              throw new DispatchInputCorrection('Only kind=answer can include covered_delivery_ids.')
            throw new DispatchInputCorrection(
              'Cannot verify covered_delivery_ids. Use distinct successful delivery_id values for the same request, including the current receipt. Check list_work with work_id before resending a result.'
            )
          }
        }
        if (args.work_id || args.expected_revision || args.covered_delivery_ids)
          throw new DispatchInputCorrection('Use schedule_request_delivery for a scheduled result.')
        await requestPlanDelivery(origin, { message: args.message })
        return { queued: true }
      }
    ),
    tool(
      'cancel_work',
      'Request cancellation by delivery_id for work you assigned directly for a user. Check the outcome before reporting that work stopped.',
      z.strictObject({ delivery_id: id, input_id }),
      async (origin, args) => {
        await cancelWork(origin, args.delivery_id)
        return { requested: true, delivery_id: args.delivery_id }
      }
    ),
    tool(
      'steer_work',
      'Send a mid-flight course correction to a currently running worker by delivery_id. If steered is false (e.g. turn already finished or runtime reports unsupported), use dispatch_work to revise it or cancel_work to stop and re-dispatch.',
      z.strictObject({ delivery_id: id, message: z.string().trim().min(1), input_id }),
      async (origin, args) => steerWork(origin, args.delivery_id, args.message)
    )
  ]
}
