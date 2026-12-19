import type { Context } from '@earendil-works/chord/context'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { LiveState, Storage, ToolExecutionApi } from '@earendil-works/pi-durable'

import { application } from '@application'

import type { PiApprovalContext } from './piApprovalFacts'

export interface DurableToolRoot {
  agentId: string
  sessionId: string
  contextId: string
  getNativeRootThreadId(): string | undefined
  readSubmission: Storage['submission']
}

export type DurableToolPolicy = Pick<PiApprovalContext, 'getInteractionState' | 'getPermissionMode' | 'isDisabled'>

export type DurableNativeRead = Pick<ToolExecutionApi, 'conversationId' | 'snapshot' | 'taskId'>

/** Pair the Main reply with the product inputs actually placed in the running native root. */
export async function readDurableRootToolTurn(
  native: typeof PiDurableNative,
  root: DurableToolRoot,
  api: DurableNativeRead,
  context: Context,
  belongsToRun: (live: Readonly<LiveState>) => boolean
) {
  const nativeRoot = root.getNativeRootThreadId()
  if (!nativeRoot || String(api.conversationId) !== nativeRoot) return
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const active = runtime?.inspect(root.sessionId)
  if (!runtime || active?.status !== 'active' || !active.assistantMessageId) return
  const live = await api.snapshot(native.LiveDoc, api.conversationId, context)
  const inputs = live?.run?.inputs
  if (!live || !inputs?.length || !belongsToRun(live)) return
  const submissions = await Promise.all(inputs.map((id) => root.readSubmission(id, context)))
  context.abortSignal?.throwIfAborted()
  if (root.getNativeRootThreadId() !== nativeRoot) return
  const { currentTurn } = runtime.getInteractionState(root.sessionId, root.contextId)
  if (currentTurn === 'none') return
  const sourceRefs = new Set(
    submissions.flatMap((source) =>
      source?.type === 'input' &&
      source.status === 'placed' &&
      source.conversationId === api.conversationId &&
      source.requestId
        ? [source.requestId]
        : []
    )
  )
  return {
    identity: {
      agentId: root.agentId,
      sessionId: root.sessionId,
      contextId: root.contextId,
      nativeRoot,
      turnRef: active.assistantMessageId,
      headless: currentTurn === 'headless'
    },
    sourceRefs,
    inputCount: inputs.length,
    lastToolCallId: live.tools?.at(-1)?.callId
  }
}

export function matchesDurableRootCall(
  api: DurableNativeRead,
  callId: string,
  name: string,
  status: 'pending' | 'running'
) {
  return (live: Readonly<LiveState>) =>
    live.tools?.some(
      (slot) => slot.taskId === api.taskId && slot.callId === callId && slot.name === name && slot.status === status
    ) === true
}

export function durableToolPolicySnapshot(approval: DurableToolPolicy, name: string): string {
  const state = approval.getInteractionState()
  return JSON.stringify([
    approval.getPermissionMode() ?? 'default',
    approval.isDisabled(name),
    state.currentTurn,
    state.userResponse === 'unavailable',
    state.readonlyEventTurn === true,
    state.autoApproveHeadlessTools === true
  ])
}
