import type { Context } from '@earendil-works/chord/context'
import type * as Pi from '@earendil-works/pi-durable'
import { Type } from 'typebox'

import { application } from '@application'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { readScheduledTurnTx } from '@main/ai/agents/paScheduleRuns'
import {
  PA_SCHEDULE_DELIVERY_TOOL,
  recordPlanCheckDecision,
  requestPlanDelivery
} from '@main/ai/agents/paScheduleSettlement'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'

import {
  type DurableNativeRead,
  type DurableToolRoot,
  durableToolPolicySnapshot,
  matchesDurableRootCall,
  readDurableRootToolTurn
} from './durableRootToolAuthority'
import { type PiApprovalContext, readPiApprovalFacts } from './piApprovalFacts'

export const PA_SCHEDULE_DELIVERY_EXTENSION = 'cherry.schedule-delivery'
type NoticeScope = 'work' | 'project' | 'global'
const UNAVAILABLE = 'This tool requires the existing, authorized scheduled root turn.'
const APPROVAL_MEMO = 'cherry.schedule-delivery.approval'
const name = PA_SCHEDULE_DELIVERY_TOOL

function readNoticeTurn(scope: NoticeScope, sessionId: string, inputId: string, replyId: string) {
  const tx = application.get('DbService').getDb()
  const scheduled = readScheduledTurnTx(tx, sessionId, inputId, replyId)
  if (!scheduled || scheduled.run.operationKind === 'initialize' || scheduled.plan.delivery === 'silent') return
  const { plan } = scheduled
  if (scope === 'work') return plan.execution === 'work' ? scheduled : undefined
  if (plan.execution !== 'coordinate' || plan.targetSessionId !== sessionId) return
  return (scope === 'project') === Boolean(plan.targetWorkspaceId) ? scheduled : undefined
}

/** The approval host can grant only the current plan's local staging call. */
export function currentPaScheduleNoticeAllowed(scope: NoticeScope, sessionId: string): boolean {
  const active = application.getExisting('AgentSessionRuntimeService')?.inspect(sessionId)
  if (active?.status !== 'active' || !active.assistantMessageId) return false
  const run = agentTaskRunService.getManagedTurnRunTx(
    application.get('DbService').getDb(),
    sessionId,
    active.assistantMessageId
  )
  return !!run?.inputMessageId && !!readNoticeTurn(scope, sessionId, run.inputMessageId, active.assistantMessageId)
}

export function createPaScheduleDeliveryTools(
  native: typeof Pi,
  root: DurableToolRoot,
  approval: PiApprovalContext,
  scope: NoticeScope
) {
  async function origin(
    api: DurableNativeRead,
    context: Context,
    belongsToRun: (live: Readonly<Pi.LiveState>) => boolean,
    permission: object,
    checkPermission?: () => boolean
  ) {
    const turn = await readDurableRootToolTurn(native, root, api, context, belongsToRun)
    if (!turn?.identity.headless || turn.inputCount !== 1 || turn.sourceRefs.size !== 1) return
    const [sourceRef] = turn.sourceRefs
    const { sessionId, turnRef } = turn.identity
    if (!readNoticeTurn(scope, sessionId, sourceRef, turnRef)) return
    return createTrustedTurn({ ...turn.identity, sourceRef, permission, checkPermission })
  }

  return native.defineExtension({
    name: PA_SCHEDULE_DELIVERY_EXTENSION,
    tools: [
      native.defineTool({
        name,
        description:
          'Record the decision for this scheduled run. A requested notice is eligible for the plan’s existing local outlet after the run succeeds. Use notify for every always plan. Only conditional plans accept no-change or unable.',
        parameters: Type.Union([
          Type.Object(
            {
              outcome: Type.Literal('notify'),
              message: Type.String({ minLength: 1, maxLength: 16_000 }),
              attachments: Type.Optional(Type.Array(Type.String({ format: 'uuid' }), { maxItems: 32 }))
            },
            { additionalProperties: false }
          ),
          Type.Object({ outcome: Type.Literal('no-change') }, { additionalProperties: false }),
          Type.Object({ outcome: Type.Literal('unable') }, { additionalProperties: false })
        ]),
        callers: ['model'],
        replay: 'unsafe',
        async execute(args, api, context) {
          const accepted = await api.memo<string>(APPROVAL_MEMO, context)
          const currentPolicy = durableToolPolicySnapshot(approval, name)
          const checkPermission = () =>
            !context.abortSignal?.aborted &&
            root.getNativeRootThreadId() === String(api.conversationId) &&
            currentPolicy === durableToolPolicySnapshot(approval, name) &&
            currentPaScheduleNoticeAllowed(scope, root.sessionId)
          if (!checkPermission()) throw new Error(UNAVAILABLE)
          const facts = await readPiApprovalFacts(approval, name, args)
          const trusted = await origin(
            api,
            context,
            matchesDurableRootCall(api, api.callId, name, 'running'),
            Object.freeze({ ...facts, callId: api.callId }),
            checkPermission
          )
          if (
            !trusted?.scheduledRun ||
            facts.disabled ||
            facts.mandatoryBlock ||
            !checkPermission() ||
            accepted !== JSON.stringify([trusted.scheduledRun.id, currentPolicy])
          )
            throw new Error(UNAVAILABLE)
          if (args.outcome === 'notify') {
            await requestPlanDelivery(trusted, { message: args.message, attachments: args.attachments })
          } else {
            recordPlanCheckDecision(trusted, args.outcome)
          }
          return { output: [{ type: 'text', text: 'Decision recorded for this scheduled run.' }] }
        }
      })
    ],
    hooks: [
      native.hook(native.GenerationTask, {
        async beforeRequest({ messages }, api, context) {
          const visible = await origin(api, context, (live) => live.run?.taskId === api.taskId, approval)
          if (visible && !approval.isDisabled(name)) return
          return {
            messages: messages.map((message) =>
              message.role === 'system' && message.toolsAdded?.some((tool) => tool.name === name)
                ? { ...message, toolsAdded: message.toolsAdded.filter((tool) => tool.name !== name) }
                : message
            )
          }
        }
      }),
      native.hook(native.ToolTask, {
        async beforeTool(call, api, context) {
          if (call.name !== name) return undefined
          if (call.parent) return { block: UNAVAILABLE }
          const trusted = await origin(api, context, matchesDurableRootCall(api, call.id, name, 'pending'), approval)
          if (!trusted?.scheduledRun || approval.isDisabled(name)) return { block: UNAVAILABLE }
          const policy = durableToolPolicySnapshot(approval, name)
          const accepted = JSON.stringify([trusted.scheduledRun.id, policy])
          if ((await api.memo(APPROVAL_MEMO, accepted, context)) !== accepted) return { block: UNAVAILABLE }
          if (
            policy !== durableToolPolicySnapshot(approval, name) ||
            !currentPaScheduleNoticeAllowed(scope, root.sessionId)
          )
            return { block: UNAVAILABLE }
          return undefined
        }
      })
    ]
  })
}
