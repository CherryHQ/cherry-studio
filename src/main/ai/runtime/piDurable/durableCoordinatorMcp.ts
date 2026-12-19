import type { Context } from '@earendil-works/chord/context'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { HookApi, ToolExecutionApi, ToolHookCall } from '@earendil-works/pi-durable'

import { application } from '@application'
import { loggerService } from '@logger'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { liveCoordinatorDeliveryId, registerCoordinatorArtifacts } from '@main/ai/messages/coordinatorAttachments'
import { READ_FILE_TOOL_NAME, reportArtifactsInputSchema } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import {
  type DurableNativeRead,
  type DurableToolPolicy,
  type DurableToolRoot,
  durableToolPolicySnapshot,
  matchesDurableRootCall,
  readDurableRootToolTurn
} from './durableRootToolAuthority'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableCoordinatorMcp')
const UNAVAILABLE = 'This delivery is unavailable to the current tool call.'
const MEMO = 'cherry.coordinator.mcp-delivery'

type ApprovedDelivery = { deliveryId: string; turnRef: string; policy: string }

export interface DurableCoordinatorMcpHost {
  root: DurableToolRoot
  policy: DurableToolPolicy
  coordinatorRoot?: boolean
}

export function createDurableCoordinatorMcpAuthority(
  native: typeof PiDurableNative,
  { root, policy, coordinatorRoot }: DurableCoordinatorMcpHost
) {
  const { sessionId } = root

  function activeDelivery() {
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (
      runtime?.getInteractionState?.(sessionId).currentTurn === 'headless' &&
      runtime.getLiveAssistantMessageId?.(sessionId)
    )
      return liveCoordinatorDeliveryId(sessionId)
    return undefined
  }

  async function authenticate(
    deliveryId: string,
    api: DurableNativeRead,
    context: Context,
    name: string,
    callId: string,
    status: 'pending' | 'running'
  ) {
    const turn = await readDurableRootToolTurn(
      native,
      root,
      api,
      context,
      matchesDurableRootCall(api, callId, name, status)
    )
    if (!turn?.identity.headless || !turn.sourceRefs.has(deliveryId)) return
    const identity = { ...turn.identity, sourceRef: deliveryId, permission: { callId } }
    if (!createTrustedTurn(identity) || activeDelivery() !== deliveryId) return
    return identity
  }

  return {
    async beforeTool(call: ToolHookCall, api: HookApi, context: Context) {
      try {
        const deliveryId = activeDelivery()
        if (!deliveryId) return undefined
        const turn = call.parent
          ? undefined
          : await authenticate(deliveryId, api, context, call.name, call.id, 'pending')
        if (!turn) return { block: UNAVAILABLE }
        const current = { deliveryId, turnRef: turn.turnRef, policy: durableToolPolicySnapshot(policy, call.name) }
        const approved = await api.memo<ApprovedDelivery>(MEMO, current, context)
        return approved.deliveryId === deliveryId &&
          approved.turnRef === turn.turnRef &&
          approved.policy === current.policy
          ? undefined
          : { block: UNAVAILABLE }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        logger.warn('Could not verify the native delivery before tool approval', { error })
        return { block: UNAVAILABLE }
      }
    },
    async scope(name: string, api: ToolExecutionApi, context: Context) {
      try {
        const approved = await api.memo<ApprovedDelivery>(MEMO, context)
        const deliveryId = activeDelivery()
        if (!approved && !deliveryId) return undefined
        if (!approved || !deliveryId || approved.deliveryId !== deliveryId) throw new Error(UNAVAILABLE)
        const turn = await authenticate(deliveryId, api, context, name, api.callId, 'running')
        if (!turn || turn.turnRef !== approved.turnRef) throw new Error(UNAVAILABLE)
        const isCurrent = () =>
          !context.abortSignal?.aborted &&
          root.getNativeRootThreadId() === turn.nativeRoot &&
          approved.policy === durableToolPolicySnapshot(policy, name) &&
          activeDelivery() === deliveryId &&
          Boolean(createTrustedTurn(turn))
        if (!isCurrent()) throw new Error(UNAVAILABLE)
        return { sessionId, deliveryId, isCurrent }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        if (!(error instanceof Error && error.message === UNAVAILABLE))
          logger.warn('Could not verify the native delivery for tool execution', { error })
        throw new Error(UNAVAILABLE)
      }
    },
    async mcpScope(name: string, api: ToolExecutionApi, context: Context) {
      const delivery = await this.scope(name, api, context)
      if (
        delivery ||
        !coordinatorRoot ||
        name !== buildPiMcpToolName(CHERRY_MCP_SERVER.ASSISTANT_FILES, READ_FILE_TOOL_NAME)
      )
        return delivery
      const turn = await readDurableRootToolTurn(
        native,
        root,
        api,
        context,
        matchesDurableRootCall(api, api.callId, name, 'running')
      )
      if (!turn || turn.identity.headless || !turn.sourceRefs.size) throw new Error(UNAVAILABLE)
      const inputRefs = [...turn.sourceRefs]
      const isCurrent = () =>
        !context.abortSignal?.aborted &&
        !policy.isDisabled(name) &&
        root.getNativeRootThreadId() === turn.identity.nativeRoot &&
        inputRefs.every((sourceRef) =>
          createTrustedTurn({ ...turn.identity, sourceRef, permission: { callId: api.callId } })
        )
      if (!isCurrent()) throw new Error(UNAVAILABLE)
      return { sessionId, inputRefs, isCurrent }
    },
    async reportArtifacts(args: Record<string, unknown>, context: Context) {
      try {
        const signal = context.abortSignal ?? new AbortController().signal
        const registered = await registerCoordinatorArtifacts(
          { sessionId, agentId: root.agentId },
          reportArtifactsInputSchema.parse(args),
          signal
        )
        if (!registered) throw new Error(UNAVAILABLE)
        return { output: [{ type: 'text' as const, text: `Recorded ${registered.length} artifact(s).` }] }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        logger.warn('Could not register deliverables from a native work turn', { error })
        throw new Error('Unable to register the selected deliverables for this delivery.')
      }
    }
  }
}
