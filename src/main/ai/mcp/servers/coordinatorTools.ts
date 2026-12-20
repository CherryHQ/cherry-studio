import type { Schema } from '@earendil-works/pi-schema'
import { omit } from 'es-toolkit'
import * as z from 'zod'

import { MAX_WORK_ITEMS } from '@data/services/assistantAssignments'
import { coordinateProject, describeProjectAssignment } from '@main/ai/agentSession/coordinatorAssignments'
import {
  cancelWork,
  describeDispatchWork,
  dispatchWork,
  listWorkTargets
} from '@main/ai/agentSession/coordinatorDispatch'
import { AttachmentCapabilityError } from '@main/ai/agentSession/coordinatorMaterialAccess'
import {
  changeCoordinatorPlan,
  createCoordinatorPlan,
  listCoordinatorPlans
} from '@main/ai/agentSession/coordinatorPlans'
import { publishToUser, requestPlanDelivery } from '@main/ai/agentSession/coordinatorPublication'
import { AssignmentChoiceRequired, AssignmentNotReady, replyToParent } from '@main/ai/agentSession/coordinatorReply'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { InvalidWorkMaterialError } from '@main/ai/messages/coordinatorAttachments'
import { PlanChangeActionSchema, PlanEditPatchSchema, PlanInputSchema } from '@shared/data/api/schemas/paSchedules'

export class DispatchInputCorrection extends Error {}

export interface CoordinatorTool {
  delegation?: boolean
  interactiveOnly?: boolean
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
  ): Promise<{ output: string; isError?: boolean; endTurn?: boolean }>
}

function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  input: S,
  execute: (
    origin: TrustedTurn,
    args: z.output<S>,
    signal: AbortSignal,
    approvedIdentity?: string
  ) => Promise<unknown> | unknown
): CoordinatorTool {
  return {
    name,
    requiresInputRef: name !== 'list_work',
    description,
    parameters: z.toJSONSchema(input, { target: 'draft-7' }) as Schema<Record<string, unknown>>,
    async execute(origin, args, signal, approvedIdentity) {
      signal.throwIfAborted()
      const parsed = input.safeParse(args)
      if (!parsed.success)
        return { isError: true, output: 'Invalid arguments. Use only the listed fields and current references.' }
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
    output:
      'The operation could not be confirmed. Refresh the authorized references and check current work before retrying.'
  }
}

const ref = z.string().min(1).max(40)
const request = ref
  .optional()
  .describe('The request reference supplied with this input. Required when several requests share the same turn.')
const dispatch = z.strictObject({
  request,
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
      'Use only for an explicit transfer to another linked session in the same workspace. Supply both work and session.'
    ),
  work: ref.optional().describe('Current work reference for a revision. Keep its original owner.'),
  agent: ref.optional().describe('Explicitly requested agent. Omit to use Cherry Assistant.'),
  session: ref.optional().describe('Only a session explicitly linked by the user.'),
  workspace: ref.optional().describe('Requested working location. Omit for a separate private directory.'),
  environment: ref.optional().describe('Requested active worktree in this workspace.'),
  new_worktree: z
    .literal(true)
    .optional()
    .describe(
      'Create a new isolated Git worktree from the workspace HEAD for this new assignment. Requires a Git workspace. Never combine with session, environment or work. No automatic merge.'
    )
})

type WorkTargets = ReturnType<typeof listWorkTargets>

function resolveDispatchInput(targets: WorkTargets, args: z.output<typeof dispatch>) {
  const work = targets.work(args.work, args.item)
  return {
    message: args.message,
    title: args.title,
    item: args.item,
    group: args.group,
    transfer: args.transfer,
    attachments: args.attachments,
    target_agent_id: targets.agent(args.agent),
    target_session_id: targets.session(args.session),
    workspace_id: targets.workspace(args.workspace),
    environment: targets.environment(args.environment),
    new_worktree: args.new_worktree,
    workRef: work?.workRef,
    expectedRevision: work?.revision
  }
}

const projectRequest = dispatch
  .omit({ new_worktree: true, transfer: true, session: true, agent: true, workspace: true, environment: true })
  .extend({
    project: ref.describe('An active project reference from list_work.'),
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
  const work = targets.work(args.work, args.item)
  return {
    project: targets.workspace(args.project)!,
    message: args.message,
    title: args.title,
    item: args.item,
    group: args.group,
    acceptance: args.acceptance,
    attachments: args.attachments,
    workRef: work?.workRef,
    expectedRevision: work?.revision
  }
}

function delegationTool<S extends typeof dispatch | typeof projectRequest, Input>(
  name: string,
  description: string,
  schema: S,
  member: z.ZodObject,
  resolve: (targets: WorkTargets, args: z.output<S>) => Input,
  describe: (origin: TrustedTurn, input: Input) => ReturnType<typeof describeDispatchWork>,
  submit: (origin: TrustedTurn, input: Input, signal: AbortSignal, identity?: string) => Promise<string>
): CoordinatorTool {
  const batch = z.strictObject({
    request,
    group: dispatch.shape.group,
    items: z.array(member).min(1).max(MAX_WORK_ITEMS)
  })
  // Keep the provider schema a plain object. Main validates the two mutually exclusive forms.
  const parameters = schema.partial().extend({
    items: batch.shape.items
      .optional()
      .describe(
        'Instead of a single assignment, submit independent items with distinct item numbers. Only request and group may be shared.'
      )
  })
  function parse(row: Record<string, unknown>): z.output<S> {
    const parsed = schema.safeParse(row)
    if (!parsed.success)
      throw new DispatchInputCorrection('Invalid dispatch arguments. Use the listed fields and required values.')
    return parsed.data as z.output<S>
  }

  function parseBatch(args: Record<string, unknown>) {
    const parsed = batch.safeParse(args)
    if (!parsed.success)
      throw new DispatchInputCorrection(
        'Invalid batch. Give each item its own fields and submit new worktrees separately.'
      )
    const { request, group, items } = parsed.data
    const inputs = items.map((row) => parse({ ...row, request, group }))
    if (new Set(inputs.map((row) => row.item)).size !== inputs.length)
      throw new DispatchInputCorrection('Use a distinct item number for each deliverable.')
    return inputs
  }

  function preview(origin: TrustedTurn, input: Input) {
    try {
      return describe(origin, input)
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
      ' Finish other actions first. Use items for multiple deliverables. A fully accepted dispatch ends the turn. Results arrive automatically. Correct only failed items.',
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
        const references = listWorkTargets(origin)
        const results: ({ item: number; ref: string } | { item: number; error: string })[] = []
        for (const input of inputs) {
          signal.throwIfAborted()
          try {
            // A prior item may have created this project's coordinator or the default worker.
            const target = resolve(references, input)
            const identity = many ? preview(origin, target).identity : approvedIdentity
            const ref = await submit(origin, target, signal, identity)
            results.push({ item: input.item, ref })
          } catch (error) {
            signal.throwIfAborted()
            if (!many) throw error
            results.push({ item: input.item, error: toolFailure(error).output })
          }
        }
        const targets = listWorkTargets(origin)
        const items = results.map((result) =>
          'error' in result
            ? { ...result, accepted: false as const }
            : { item: result.item, accepted: true as const, work: targets.referenceFor(result.ref) }
        )
        const isError = items.some((row) => !row.accepted)
        const endTurn = items.every((row) => {
          if (!row.accepted || !row.work) return false
          const joint = targets.visible.work.find((work) => work.ref === row.work)?.joint
          return joint ? joint.missing.length === 0 : !inputs[0].group
        })
        const output = many ? { items } : { accepted: true, work: items[0].work }
        return { output: JSON.stringify(output), ...(isError && { isError }), ...(endTurn && { endTurn }) }
      } catch (error) {
        signal.throwIfAborted()
        return toolFailure(error)
      }
    }
  }
}

const scheduleFields = PlanInputSchema.shape
const createSchedule = z.strictObject({
  request,
  item: scheduleFields.item,
  owner: scheduleFields.owner,
  project: ref.optional().describe('Current project reference from list_work, when the project owns the plan.'),
  ownerWork: ref.optional().describe('Current work reference when the work item owns the plan.'),
  execution: scheduleFields.execution.describe(
    'Use remind for a fixed notice, work for a bound session, or coordinate when the plan requires decisions or delegation.'
  ),
  target: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.enum(['work', 'session']), ref }),
      z.strictObject({
        kind: z.literal('coordinator'),
        project: ref.optional().describe('An already bound project coordinator from list_work.')
      })
    ])
    .optional()
    .describe(
      'For a project-owned coordinate plan, omit target to use the project coordinator. To use global Personal Assistant within the same project, provide a coordinator target without its project field.'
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
const changeSchedule = z.strictObject({
  request,
  plan: ref,
  expectedRevision: z.int().positive(),
  action: PlanChangeActionSchema,
  patch: PlanEditPatchSchema.optional()
})

function createScheduleManagementTools(): CoordinatorTool[] {
  return [
    {
      ...tool(
        'list_schedule_plans',
        'Read current Personal Assistant plans and available actions for this request.',
        z.strictObject({ request }),
        (origin) => listCoordinatorPlans(origin)
      ),
      interactiveOnly: true
    },
    {
      ...tool(
        'create_schedule_plan',
        'Save an explicitly requested recurring or future action in Personal Assistant. Resolve references with list_work. Keep management, execution, awareness and delivery separate. Report the saved plan state separately from execution.',
        createSchedule,
        (origin, input) => createCoordinatorPlan(origin, omit(input, ['request']))
      ),
      interactiveOnly: true
    },
    {
      ...tool(
        'change_schedule_plan',
        'Apply an explicitly requested plan change using current list_schedule_plans references and revision. You can edit the instruction, delivery, condition, timezone or trigger. Conditional delivery requires a condition and cannot be used for reminders. Report the returned state.',
        changeSchedule,
        (origin, input) => changeCoordinatorPlan(origin, omit(input, ['request']))
      ),
      interactiveOnly: true
    }
  ]
}

export function createCoordinatorTools(): CoordinatorTool[] {
  return [
    ...createScheduleManagementTools(),
    tool(
      'list_work',
      'Find authorized work, selected-input attachment labels, result files and available targets. Refresh references each turn. Never guess a recipient.',
      z.strictObject({ request }),
      (origin) => listWorkTargets(origin).visible
    ),
    delegationTool(
      'dispatch_work',
      'Assign independent work asynchronously or revise existing work. Each assignment requires item, title and message. For references and attachments, call list_work first and wait for its result. Use its f labels and write instructions for each recipient with the relevant context. Request a new Git worktree separately. Acceptance does not mean completion.',
      dispatch,
      dispatch.omit({ request: true, group: true, new_worktree: true }),
      resolveDispatchInput,
      describeDispatchWork,
      async (origin, args, signal, identity) => (await dispatchWork(origin, args, signal, identity)).workRef
    ),
    delegationTool(
      'coordinate_project',
      'Ask a project coordinator to manage related work and report back. Use only for a project decision or coordination across work. The current user request is included automatically. Each assignment requires item, title, project and acceptance. Include message for specific instructions.',
      projectRequest,
      projectRequest.omit({ request: true, group: true }),
      resolveProject,
      describeProjectAssignment,
      async (origin, args, signal, identity) => (await coordinateProject(origin, args, signal, identity)).assignmentRef
    ),
    tool(
      'reply',
      'Report to the assigning coordinator. A progress update leaves the assignment open. Send one final outcome only after checking the result. Use list_work to disambiguate assignments.',
      z.strictObject({
        request,
        assignment: ref.optional(),
        message: z.string().trim().min(1),
        final: z.boolean(),
        outcome: z.enum(['success', 'partial', 'failed', 'cancelled']).optional(),
        attachments: z.array(ref).min(1).optional()
      }),
      async (origin, args) => {
        await replyToParent(origin, args)
        return { reported: true, final: args.final }
      }
    ),
    tool(
      'send_to_user',
      'Publish a reply in Personal Assistant. Your other text is private. Use answer for a direct or final response and progress for an interim update. To attach completed results supply the work and its file references from list_work. This never contacts a third party.',
      z.strictObject({
        request,
        message: z.string().trim().min(1),
        kind: z.enum(['answer', 'progress', 'notice']).optional(),
        work: ref.optional(),
        attachments: z.array(ref).min(1).optional()
      }),
      async (origin, args) => {
        if (!origin.scheduledRun) return publishToUser(origin, args)
        await requestPlanDelivery(origin, args)
        return { queued: true }
      }
    ),
    tool(
      'cancel_work',
      'Cancel the current request for one selected work item. Check the outcome before reporting success.',
      z.strictObject({ work: ref, request }),
      async (origin, args) => {
        const work = listWorkTargets(origin).work(args.work)!
        await cancelWork(origin, work.deliveryId)
        return { requested: true }
      }
    )
  ]
}
