import type { Schema } from '@earendil-works/pi-schema'
import { omit } from 'es-toolkit'
import * as z from 'zod'

import { application } from '@application'
import { agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import { MAX_WORK_ITEMS } from '@data/services/assistantAssignments'
import { coordinateProject, describeProjectAssignment } from '@main/ai/agentSession/coordinatorAssignments'
import {
  cancelWork,
  describeDispatchWork,
  dispatchWork,
  listWorkTargets,
  type WorkReceipt
} from '@main/ai/agentSession/coordinatorDispatch'
import { AttachmentCapabilityError } from '@main/ai/agentSession/coordinatorMaterialAccess'
import {
  changeCoordinatorPlan,
  createCoordinatorPlan,
  listCoordinatorPlanRuns,
  listCoordinatorPlans
} from '@main/ai/agentSession/coordinatorPlans'
import { declareUserText, requestPlanDelivery } from '@main/ai/agentSession/coordinatorPublication'
import { AssignmentChoiceRequired, AssignmentNotReady, replyToParent } from '@main/ai/agentSession/coordinatorReply'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { InvalidWorkMaterialError } from '@main/ai/messages/coordinatorAttachments'
import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { PlanChangeActionSchema, PlanEditPatchSchema, PlanInputSchema } from '@shared/data/api/schemas/paSchedules'

import { createCoordinatorHistoryTools } from './coordinatorHistoryTools'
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
      if (!parsed.success)
        return { isError: true, output: 'Invalid arguments. Use only the listed fields and valid IDs.' }
      try {
        return { output: JSON.stringify(await execute(origin, parsed.data, signal, approvedIdentity)) }
      } catch (error) {
        signal.throwIfAborted()
        return toolFailure(error)
      }
    }
  }
}

function toolFailure(error: unknown) {
  if (error instanceof DispatchInputCorrection) return { isError: true, output: error.message }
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
const dispatch = z.strictObject({
  input_id,
  message: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Instructions for this deliverable, formulated from the current request. Include the context this recipient needs.'
    ),
  attachments: z
    .array(z.string().regex(/^f[1-9][0-9]*$/))
    .min(1)
    .optional()
    .describe('Selected current input labels from list_work, such as f2. Do not use paths or file names.'),
  title: z.string().trim().min(1).max(140).describe('Short user-visible title for the work.'),
  item: z
    .number()
    .int()
    .positive()
    .max(MAX_WORK_ITEMS)
    .describe('Stable position of this deliverable in the request, starting at 1. Reuse the same position on retry.'),
  group: z
    .strictObject({ items: z.array(z.string().trim().min(1).max(140)).min(2).max(MAX_WORK_ITEMS) })
    .optional()
    .describe(
      'Only when the user requires a joint result. Give the same complete ordered list of deliverables on every item.'
    ),
  transfer: z
    .literal(true)
    .optional()
    .describe(
      'Use only for an explicit transfer to another eligible session in the same workspace. Supply work_id, expected_revision and session_id.'
    ),
  ...workVersion,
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
      'Create a new isolated Git worktree from the workspace HEAD for this new assignment. Requires a Git workspace. Never combine with session_id, environment_id or work_id. No automatic merge.'
    )
})

type WorkTargets = ReturnType<typeof listWorkTargets>

function resolveDispatchInput(targets: WorkTargets, args: z.output<typeof dispatch>) {
  const work = targets.work(args.work_id, args.item, args.expected_revision)
  return {
    message: args.message,
    title: args.title,
    item: args.item,
    group: args.group,
    transfer: args.transfer,
    attachments: args.attachments,
    target_agent_id: targets.agent(args.agent_id),
    target_session_id: targets.session(args.session_id),
    workspace_id: targets.workspace(args.workspace_id),
    environment: targets.environment(args.environment_id),
    new_worktree: args.new_worktree,
    workRef: work?.workRef,
    expectedRevision: args.expected_revision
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
    workspace_id: id.describe('An active project workspace ID from list_work.'),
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
  const work = targets.work(args.work_id, args.item, args.expected_revision)
  return {
    project: targets.workspace(args.workspace_id)!,
    message: args.message,
    title: args.title,
    item: args.item,
    group: args.group,
    acceptance: args.acceptance,
    attachments: args.attachments,
    workRef: work?.workRef,
    expectedRevision: args.expected_revision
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
    group: dispatch.shape.group,
    items: z.array(member).min(1).max(MAX_WORK_ITEMS)
  })
  // Keep the provider schema a plain object. Main validates the two mutually exclusive forms.
  const parameters = schema.partial().extend({
    items: batch.shape.items
      .optional()
      .describe(
        'Instead of a single assignment, submit independent items with distinct item numbers. Only input_id and group may be shared.'
      )
  })
  function parse(row: Record<string, unknown>): z.output<S> {
    const parsed = schema.safeParse(row)
    if (!parsed.success)
      throw new DispatchInputCorrection('Invalid dispatch arguments. Use the listed fields and required values.')
    const input = parsed.data as z.output<S>
    if ((input.work_id === undefined) !== (input.expected_revision === undefined))
      throw new DispatchInputCorrection('Supply work_id and expected_revision together.')
    if ('transfer' in input && input.transfer && (!input.work_id || !input.session_id))
      throw new DispatchInputCorrection('A transfer requires work_id, expected_revision and session_id.')
    return input
  }

  function parseBatch(args: Record<string, unknown>) {
    const parsed = batch.safeParse(args)
    if (!parsed.success)
      throw new DispatchInputCorrection(
        'Invalid batch. Give each item its own fields and submit new worktrees separately.'
      )
    const { input_id, group, items } = parsed.data
    const inputs = items.map((row) => parse({ ...row, input_id, group }))
    if (new Set(inputs.map((row) => row.item)).size !== inputs.length)
      throw new DispatchInputCorrection('Use a distinct item number for each deliverable.')
    return inputs
  }

  function preview(origin: TrustedTurn, input: Input) {
    try {
      const view = describe(origin, input)
      if (view.preview.kind === 'dispatch-work' && view.preview.effect === 'new-worktree') {
        const registry = application.get('PluginRegistryService')
        if (
          registry.getRuntime('builtin.vcs').runtimeState !== 'active' ||
          !registry.getProvider(agentWorkspaceProvisionerToken, 'worktree', 'builtin.vcs')
        ) {
          throw new DispatchInputCorrection(
            'Work was not dispatched. The Git worktree provider is unavailable. Ask the user to enable VCS in Extensions before retrying.'
          )
        }
      }
      return view
    } catch (error) {
      if (!(error instanceof InvalidWorkMaterialError)) throw error
      throw new DispatchInputCorrection(
        'Attachment selection is unavailable. Wait for list_work and pass only the f labels, such as f1, for the current request.'
      )
    }
  }

  return {
    name,
    requiresInputRef: true,
    delegation: true,
    description:
      description +
      ' Use items for multiple deliverables. Results arrive automatically. Correct only failed items. You may finish other requests in this turn.',
    parameters: z.toJSONSchema(parameters, { target: 'draft-7' }) as Schema<Record<string, unknown>>,
    describeApproval(origin, args) {
      if (!('items' in args)) return preview(origin, resolve(listWorkTargets(origin), parse(args)))
      // The batch schema disallows checkouts. Each recipient is verified immediately before admission.
      parseBatch(args)
      return { preview: { kind: 'internal-batch' } }
    },
    async execute(origin, args, signal, approvedIdentity) {
      signal.throwIfAborted()
      const many = 'items' in args
      try {
        const inputs = many ? parseBatch(args) : [parse(args)]
        const items: (
          | { item: number; accepted: true; work_id: string; revision: number; session_id: string; delivery_id: string }
          | { item: number; accepted: false; error: string }
        )[] = []
        for (const input of inputs) {
          signal.throwIfAborted()
          try {
            // A prior item may have created this project's coordinator or the default worker.
            const target = resolve(listWorkTargets(origin), input)
            const identity =
              many || (!approvedIdentity && args.new_worktree === true)
                ? preview(origin, target).identity
                : approvedIdentity
            const row = await submit(origin, target, signal, identity)
            items.push({
              item: input.item,
              accepted: true,
              work_id: row.workRef,
              revision: row.revision,
              session_id: row.sessionId,
              delivery_id: row.deliveryId
            })
          } catch (error) {
            signal.throwIfAborted()
            if (!many) throw error
            items.push({ item: input.item, accepted: false, error: toolFailure(error).output })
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
const createSchedule = z.strictObject({
  input_id,
  item: scheduleFields.item,
  owner: scheduleFields.owner,
  workspace_id: id.optional().describe('Workspace ID when a project owns the plan.'),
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
  awareness: scheduleFields.awareness.describe(
    'Owner status only. Use lookup for on-demand status, next_turn for the next relevant input, or wake to recheck pending work immediately. Select coordinate for decisions.'
  ),
  delivery: scheduleFields.delivery,
  instruction: scheduleFields.instruction.describe(
    'Write the reminder or the task to run. Preserve the user’s constraints and any wording they explicitly requested.'
  ),
  condition: scheduleFields.condition.describe(
    'For conditional delivery, specify exactly when to notify the user. Keep their thresholds and exceptions.'
  ),
  attachments: scheduleFields.attachments.describe('Authorized attachment references from this input, such as f1.'),
  timezone: scheduleFields.timezone,
  trigger: scheduleFields.trigger,
  observeOnCreate: scheduleFields.observeOnCreate.describe(
    'Enable only when selected sources require an initial read for later comparison. Ordinary checks need no initialization.'
  ),
  hasDependencies: scheduleFields.hasDependencies,
  deadline: scheduleFields.deadline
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
  scheduleIdentity.extend({ action: z.literal('update'), patch: PlanEditPatchSchema }),
  scheduleIdentity.extend({ action: PlanChangeActionSchema.exclude(['edit']) }),
  scheduleRuns
])

// Providers require a plain top-level object. Validate each action against its strict command before dispatch.
const scheduleParameters = z.strictObject({
  action: z.enum([...CRON_ACTIONS, 'run']),
  ...createSchedule.partial().shape,
  ...scheduleIdentity.partial().shape,
  run_id: scheduleRuns.shape.run_id,
  patch: PlanEditPatchSchema.optional()
})

function createCoordinatorCron(projectRoot: boolean) {
  return tool(
    CRON_TOOL_NAME,
    projectRoot
      ? 'Look up recent runs for plans managed by this project. Filter by plan_id or run_id.'
      : 'Manage Personal Assistant plans on explicit request. For add, provide owner, execution, awareness, delivery, instruction, timezone and trigger. Resolve targets with list_work. For changes, pass plan_id and the listed revision as expected_revision. Only update requires a nonempty patch. Use run to start once and runs to check status by plan_id or run_id.',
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

export function createCoordinatorTools(projectRoot = false): CoordinatorTool[] {
  return [
    createCoordinatorCron(projectRoot),
    ...createCoordinatorHistoryTools(tool),
    tool(
      'list_work',
      'Find authorized work, selected-input attachment labels, result files and available targets. Reuse known IDs. Specify work_id to inspect one item and its latest progress. Never guess a recipient.',
      z.strictObject({ input_id, work_id: id.optional() }),
      (origin, args) =>
        !args.input_id && (origin.sourceRefs?.length ?? 0) > 1
          ? { requests: origin.sourceRefs }
          : listWorkTargets(origin, args.work_id).visible
    ),
    delegationTool(
      'dispatch_work',
      'Assign independent work asynchronously or revise existing work. Each assignment requires item, title and message. For uncertain targets or attachment labels use list_work. Use its f labels and write instructions for each recipient with the relevant context. Request a new Git worktree separately. Acceptance does not mean completion.',
      dispatch,
      dispatch.omit({ input_id: true, group: true, new_worktree: true }),
      resolveDispatchInput,
      describeDispatchWork,
      dispatchWork
    ),
    delegationTool(
      'coordinate_project',
      'Ask a project coordinator to manage related work and report back. Use only for a project decision or coordination across work. The current user request is included automatically. Each assignment requires item, title, workspace_id and acceptance. Include message for specific instructions.',
      projectRequest,
      projectRequest.omit({ input_id: true, group: true }),
      resolveProject,
      describeProjectAssignment,
      coordinateProject
    ),
    tool(
      'reply',
      'Report to the assigning coordinator. Routine progress is recorded without waking the owner. Send one final outcome only after checking the result. Use list_work to disambiguate assignments.',
      z.strictObject({
        input_id,
        assignment_id: id.optional(),
        message: z.string().trim().min(1),
        final: z.boolean(),
        needs_attention: z
          .boolean()
          .optional()
          .describe(
            'For non-final reports only. Request a decision or help now. Private schedules record progress without waking the owner.'
          ),
        end_turn: endTurn,
        outcome: z.enum(['success', 'partial', 'failed', 'cancelled']).optional(),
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
      'Send user-visible text in Personal Assistant. Use answer for a response, progress for a durable update. Use report_artifacts for files and render_ui for visual content. This never contacts third parties.',
      z.strictObject({
        input_id,
        message: z.string().trim().min(1),
        kind: z.enum(['answer', 'progress', 'notice']).optional(),
        end_turn: endTurn,
        covered_delivery_ids: z
          .array(id)
          .min(1)
          .max(MAX_WORK_ITEMS)
          .optional()
          .describe(
            'List the delivery_id of each successful result this answer covers from the same request, even for one result. Include the current result when replying to a receipt.'
          ),
        ...workVersion
      }),
      async (origin, args) => {
        if (!origin.scheduledRun) return declareUserText(origin, args)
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
    )
  ]
}
