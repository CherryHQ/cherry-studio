import type { Schema } from '@earendil-works/pi-schema'
import { omit } from 'es-toolkit'
import * as z from 'zod'

import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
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
  interactiveOnly?: boolean
  requiresInputRef?: boolean
  describeApproval?: (origin: TrustedTurn, args: Record<string, unknown>) => ReturnType<typeof describeDispatchWork>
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
    }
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
      'Only the authorized instructions. For a selected executor, conversation, project or file, use the exact user wording or supply source_excerpts.'
    ),
  attachments: z
    .array(z.string().regex(/^f[1-9][0-9]*$/))
    .min(1)
    .optional()
    .describe('Selected current input labels from list_work, such as f2. Do not use paths or file names.'),
  source_excerpts: z
    .array(z.string().trim().min(1))
    .min(1)
    .optional()
    .describe(
      'Verbatim excerpts for this recipient. These replace the message body. For separate tasks, give each recipient only the relevant excerpts and files.'
    ),
  title: z.string().trim().min(1).max(140).describe('Short user-visible title for the work.'),
  item: z
    .number()
    .int()
    .positive()
    .max(64)
    .describe('Stable position of this deliverable in the request, starting at 1. Reuse the same position on retry.'),
  group: z
    .strictObject({ items: z.array(z.string().trim().min(1).max(140)).min(2).max(64) })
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

function resolveDispatchInput(origin: TrustedTurn, args: z.output<typeof dispatch>) {
  const targets = listWorkTargets(origin)
  const work = targets.work(args.work, args.item)
  return {
    input: {
      message: args.message,
      title: args.title,
      item: args.item,
      group: args.group,
      transfer: args.transfer,
      attachments: args.attachments,
      source_excerpts: args.source_excerpts,
      target_agent_id: targets.agent(args.agent),
      target_session_id: targets.session(args.session),
      workspace_id: targets.workspace(args.workspace),
      environment: targets.environment(args.environment),
      new_worktree: args.new_worktree,
      workRef: work?.workRef,
      expectedRevision: work?.revision
    }
  }
}

const projectRequest = dispatch
  .omit({ new_worktree: true, transfer: true, session: true, agent: true, workspace: true, environment: true })
  .extend({
    project: ref.describe('An active project reference from list_work.'),
    acceptance: z
      .string()
      .trim()
      .min(1)
      .describe('Use the exact part of the user request that defines the expected result.')
  })
function resolveProject(origin: TrustedTurn, args: z.output<typeof projectRequest>) {
  const targets = listWorkTargets(origin)
  const work = targets.work(args.work, args.item)
  return {
    project: targets.workspace(args.project)!,
    message: args.message,
    title: args.title,
    item: args.item,
    group: args.group,
    acceptance: args.acceptance,
    attachments: args.attachments,
    source_excerpts: args.source_excerpts,
    workRef: work?.workRef,
    expectedRevision: work?.revision
  }
}

const scheduleFields = PlanInputSchema.shape
const createSchedule = z.strictObject({
  request,
  item: scheduleFields.item,
  owner: scheduleFields.owner,
  project: ref.optional().describe('Current project reference from list_work, when the project owns the plan.'),
  ownerWork: ref.optional().describe('Current work reference when the work item owns the plan.'),
  execution: scheduleFields.execution,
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
  awareness: scheduleFields.awareness,
  delivery: scheduleFields.delivery,
  instruction: scheduleFields.instruction.describe('Verbatim instruction from the current user input.'),
  condition: scheduleFields.condition.describe('Verbatim condition from the current user input.'),
  attachments: scheduleFields.attachments.describe('Authorized attachment references from this input, such as f1.'),
  timezone: scheduleFields.timezone,
  trigger: scheduleFields.trigger,
  observeOnCreate: scheduleFields.observeOnCreate.describe(
    'Enable only for a change monitor that needs a comparison baseline.'
  ),
  hasDependencies: scheduleFields.hasDependencies,
  deadline: scheduleFields.deadline
})
const changeSchedule = z.strictObject({
  request,
  plan: ref,
  expectedRevision: z.int().positive(),
  action: PlanChangeActionSchema,
  quote: z.string().trim().min(1).max(10_000).describe('Verbatim user authorization for this specific plan change.'),
  patch: PlanEditPatchSchema.optional()
})

function createScheduleManagementTools(): CoordinatorTool[] {
  if (!isPaSchedulingEnabled()) return []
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
        'Apply an explicitly requested plan change using current list_schedule_plans references and revision. Editing here changes the timezone or trigger. Report the returned state.',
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
    {
      ...tool(
        'dispatch_work',
        'Assign one independent deliverable asynchronously or revise existing work. For references and attachments, call list_work first and wait for its result. Use its f labels and copy verbatim user excerpts. Acceptance does not mean completion.',
        dispatch,
        async (origin, args, signal, approvedIdentity) => {
          const { input } = resolveDispatchInput(origin, args)
          const receipt = await dispatchWork(origin, input, signal, approvedIdentity)
          return { accepted: true, work: listWorkTargets(origin).referenceFor(receipt.workRef) }
        }
      ),
      describeApproval(origin, args) {
        const parsed = dispatch.safeParse(args)
        if (!parsed.success)
          throw new DispatchInputCorrection('Invalid dispatch arguments. Use the listed fields and required values.')
        try {
          return describeDispatchWork(origin, resolveDispatchInput(origin, parsed.data).input)
        } catch (error) {
          if (!(error instanceof InvalidWorkMaterialError)) throw error
          throw new DispatchInputCorrection(
            error.field === 'attachments'
              ? 'Attachment selection is unavailable. Wait for list_work and pass only the f labels, such as f1, for the current request.'
              : 'The instruction does not match the current request. Copy verbatim user text into source_excerpts.'
          )
        }
      }
    },
    {
      ...tool(
        'coordinate_project',
        'Ask a project coordinator to manage related work and report back. Use only for a project decision or coordination across work, with selected user excerpts.',
        projectRequest,
        async (origin, args, signal, approvedIdentity) => {
          const receipt = await coordinateProject(origin, resolveProject(origin, args), signal, approvedIdentity)
          return { accepted: true, work: listWorkTargets(origin).referenceFor(receipt.assignmentRef) }
        }
      ),
      describeApproval(origin, args) {
        return describeProjectAssignment(origin, resolveProject(origin, projectRequest.parse(args)))
      }
    },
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
