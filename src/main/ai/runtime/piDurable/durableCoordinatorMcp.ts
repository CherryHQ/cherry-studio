import type { Context } from '@earendil-works/chord/context'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { HookApi, ToolExecutionApi, ToolHookCall } from '@earendil-works/pi-durable'

import { application } from '@application'
import { loggerService } from '@logger'
import { declareCoordinatorArtifacts, declareCoordinatorView } from '@main/ai/agentSession/coordinatorDeliverables'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { liveCoordinatorDeliveryId, registerCoordinatorArtifacts } from '@main/ai/messages/coordinatorAttachments'
import { reportArtifactsInputSchema } from '@shared/ai/builtinTools'

import {
  type DurableNativeRead,
  type DurableToolPolicy,
  type DurableToolRoot,
  durableToolPolicySnapshot,
  matchesDurableRootCall,
  readDurableRootToolTurn,
  selectRootToolInput
} from './durableRootToolAuthority'

const logger = loggerService.withContext('DurableCoordinatorMcp')
const UNAVAILABLE = 'This delivery is unavailable to the current tool call.'
const MEMO = 'cherry.coordinator.mcp-delivery'

type ApprovedDelivery = { deliveryId: string; turnRef: string; policy: string; writeTarget?: string }

export interface DurableCoordinatorMcpHost {
  root: DurableToolRoot
  policy: DurableToolPolicy
  coordinatorRoot?: boolean
  resolveWriteTarget?(path: unknown, context: Context): Promise<string>
}

export function createDurableCoordinatorMcpAuthority(
  native: typeof PiDurableNative,
  { root, policy, coordinatorRoot, resolveWriteTarget }: DurableCoordinatorMcpHost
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

  async function declarationTurn(
    name: string,
    callId: string,
    inputId: unknown,
    api: DurableNativeRead,
    context: Context,
    status: 'pending' | 'running',
    approvedPolicy: string
  ) {
    const turn = await readDurableRootToolTurn(
      native,
      root,
      api,
      context,
      matchesDurableRootCall(api, callId, name, status)
    )
    if (!turn || !coordinatorRoot) return
    const checkPermission = () =>
      !context.abortSignal?.aborted &&
      !policy.isDisabled(name) &&
      root.getNativeRootThreadId() === turn.identity.nativeRoot &&
      approvedPolicy === durableToolPolicySnapshot(policy, name)
    const identity = { ...turn.identity, permission: { callId }, checkPermission }
    const sources = [...turn.sourceRefs].filter((sourceRef) => createTrustedTurn({ ...identity, sourceRef }))
    const selected = selectRootToolInput(sources, inputId)
    if ('error' in selected) return
    const origin = createTrustedTurn({ ...identity, sourceRef: selected.sourceRef, sourceRefs: sources })
    return origin?.scheduledRun ? undefined : origin
  }

  return {
    async beforeTool(call: ToolHookCall, api: HookApi, context: Context, declaration = false) {
      try {
        const deliveryId = declaration ? undefined : activeDelivery()
        if (!deliveryId && !declaration) return
        if (call.parent) return { block: UNAVAILABLE }
        const snapshot = durableToolPolicySnapshot(policy, call.name)
        const turn = deliveryId
          ? await authenticate(deliveryId, api, context, call.name, call.id, 'pending')
          : await declarationTurn(call.name, call.id, call.arguments.input_id, api, context, 'pending', snapshot)
        if (!turn)
          return {
            block: declaration
              ? 'Choose a current input_id from list_work. Only a live coordinator root can declare a response.'
              : UNAVAILABLE
          }
        const writeTarget =
          resolveWriteTarget && (call.name === 'write' || call.name === 'edit')
            ? await resolveWriteTarget(call.arguments.path, context)
            : undefined
        const current = {
          deliveryId: turn.sourceRef,
          turnRef: turn.turnRef,
          policy: snapshot,
          ...(writeTarget && { writeTarget })
        }
        const approved = await api.memo<ApprovedDelivery>(MEMO, current, context)
        return approved.deliveryId === turn.sourceRef &&
          approved.turnRef === turn.turnRef &&
          approved.policy === snapshot &&
          approved.writeTarget === writeTarget
          ? undefined
          : { block: UNAVAILABLE }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        logger.warn('Could not verify the native delivery before tool approval', { error })
        return { block: UNAVAILABLE }
      }
    },
    async declare(
      name: string,
      args: Record<string, unknown>,
      api: ToolExecutionApi,
      context: Context,
      view?: () => Promise<{ text: string; isError: boolean }>
    ) {
      try {
        const approved = await api.memo<ApprovedDelivery>(MEMO, context)
        if (!approved) throw new Error(UNAVAILABLE)
        const turn = await declarationTurn(name, api.callId, args.input_id, api, context, 'running', approved.policy)
        if (!turn || approved.deliveryId !== turn.sourceRef || approved.turnRef !== turn.turnRef)
          throw new Error(UNAVAILABLE)
        const result = await view?.()
        if (result?.isError) return { output: [{ type: 'text' as const, text: result.text }], isError: true }
        const declaration = result
          ? declareCoordinatorView(turn, result.text)
          : await declareCoordinatorArtifacts(turn, args, context.abortSignal ?? new AbortController().signal)
        // Pi bounds model text before committing a result. Keep the complete file list in native details.
        if (declaration.pa && 'files' in declaration.pa) {
          const { pa } = declaration
          const receipt = { message_id: pa.id, delivered: pa.files.length }
          return {
            output: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
            details: { structuredContent: { pa } }
          }
        }
        return { output: [{ type: 'text' as const, text: JSON.stringify(declaration) }] }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        logger.warn('Could not authorize a coordinator response', { error })
        throw new Error('Response unavailable. Check current work and permissions. Use reply for an assigned project.')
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
        return { sessionId, deliveryId, isCurrent, writeTarget: approved.writeTarget }
      } catch (error) {
        context.abortSignal?.throwIfAborted()
        if (!(error instanceof Error && error.message === UNAVAILABLE))
          logger.warn('Could not verify the native delivery for tool execution', { error })
        throw new Error(UNAVAILABLE)
      }
    },
    async mcpScope(name: string, api: ToolExecutionApi, context: Context, attachment: boolean) {
      const delivery = await this.scope(name, api, context)
      if (delivery || !coordinatorRoot || !attachment) return delivery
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
