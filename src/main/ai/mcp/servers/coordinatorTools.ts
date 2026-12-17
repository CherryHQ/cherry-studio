import type { Schema } from '@earendil-works/pi-schema'
import * as z from 'zod'

import { cancelWork, dispatchWork, listWorkTargets } from '@main/ai/agentSession/coordinatorDispatch'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'

export interface CoordinatorTool {
  name: string
  description: string
  parameters: Schema<Record<string, unknown>>
  execute(
    origin: TrustedTurn,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ output: string; isError?: boolean }>
}

function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  input: S,
  execute: (origin: TrustedTurn, args: z.output<S>, signal: AbortSignal) => Promise<unknown> | unknown
): CoordinatorTool {
  return {
    name,
    description,
    parameters: z.toJSONSchema(input, { target: 'draft-7' }) as Schema<Record<string, unknown>>,
    async execute(origin, args, signal) {
      signal.throwIfAborted()
      const parsed = input.safeParse(args)
      if (!parsed.success)
        return { isError: true, output: 'Invalid arguments. Use only the listed fields and current references.' }
      return { output: JSON.stringify(await execute(origin, parsed.data, signal)) }
    }
  }
}

const ref = z.string().min(1).max(40)
const dispatch = z.strictObject({
  message: z.string().trim().min(1).describe('Only the authorized instructions for this deliverable.'),
  title: z.string().trim().min(1).max(140).describe('Short user-visible title for the work.'),
  item: z
    .number()
    .int()
    .positive()
    .max(64)
    .describe('Stable position of this deliverable in the request, starting at 1. Reuse the same position on retry.'),
  work: ref.optional().describe('Current work reference for a revision. Keep its original owner.'),
  agent: ref.optional().describe('Explicitly requested agent. Omit to use Cherry Assistant.'),
  session: ref.optional().describe('Only a session explicitly linked by the user.'),
  workspace: ref.optional().describe('Requested working location. Omit for a separate private directory.'),
  environment: ref.optional().describe('Requested active worktree in this workspace.')
})

export function createCoordinatorTools(): CoordinatorTool[] {
  return [
    tool(
      'list_work',
      'Find authorized work and available targets. Refresh references each turn. Never guess a recipient.',
      z.strictObject({}),
      (origin) => listWorkTargets(origin).visible
    ),
    tool(
      'dispatch_work',
      'Assign one independent deliverable asynchronously or revise existing work. Use current list_work references. Acceptance does not mean completion.',
      dispatch,
      async (origin, args, signal) => {
        const targets = listWorkTargets(origin)
        const work = targets.work(args.work, args.item)
        const receipt = await dispatchWork(
          origin,
          {
            message: args.message,
            title: args.title,
            item: args.item,
            target_agent_id: targets.agent(args.agent),
            target_session_id: targets.session(args.session),
            workspace_id: targets.workspace(args.workspace),
            environment: targets.environment(args.environment),
            workRef: work?.workRef,
            expectedRevision: work?.revision
          },
          signal
        )
        const entry = listWorkTargets(origin).referenceFor(receipt.workRef)
        return { accepted: true, work: entry }
      }
    ),
    tool(
      'cancel_work',
      'Cancel the current request for one selected work item. Check the outcome before reporting success.',
      z.strictObject({ work: ref }),
      async (origin, args) => {
        const work = listWorkTargets(origin).work(args.work)!
        await cancelWork(origin, work.deliveryId)
        return { requested: true }
      }
    )
  ]
}
