import type { RemoteFailure } from '@cherrystudio/remote-protocol'
import {
  type AgentInteraction,
  type AgentMethod,
  agentMethods,
  type AgentMutation,
  type AgentParams,
  type AgentResult,
  type AgentSession,
  type CommandReceipt,
  encodeAgentCommand
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError, type RemoteRpcServer } from '@cherrystudio/remote-transport'
import type { DbOrTx } from '@data/db/types'
import { AgentSessionDeliveryRoutingError } from '@data/services/AgentSessionMessageService'
import { remoteCommandService, type RemoteCommandOutcome } from '@data/services/RemoteCommandService'
import { loggerService } from '@logger'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { serializeError } from '@main/ai/utils/serializeError'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { ErrorCode } from '@shared/data/api/errors'

import { projectRegistryInteraction, registryInteractionExecutionId } from './agentAttentionQueries'
import type { RemoteAgentHub } from './agentJournal'
import {
  countPendingInteractionsForSession,
  getSession,
  listPersistedInteractions,
  sha256,
  toSessionSummary
} from './agentQueries'
import type { AgentSubscriptions } from './agentSubscriptions'
import type { UploadOwner } from './RemoteUploads'

const logger = loggerService.withContext('RemoteAgentHandlers')

export interface AgentAccess {
  requireAgent(): UploadOwner
  /** Runs after the pending reply has been queued to the wire, so activation never leaks events ahead of its response. */
  afterReply(fn: () => void): void
}

export type AgentAuth = ReturnType<AgentAccess['requireAgent']>

export type AgentMethodHandler<M extends AgentMethod> = (
  params: AgentParams<M>,
  auth: AgentAuth
) => AgentResult<M> | Promise<AgentResult<M>>

export type AgentHandlerMap<M extends AgentMethod> = {
  [K in M]: AgentMethodHandler<K>
}

export interface AgentHandlerContext {
  readonly access: AgentAccess
  readonly hub: RemoteAgentHub
  readonly subscriptions: AgentSubscriptions
  summaryOf(sessionId: string): AgentSession
  interactionsOf(sessionId: string, includeForm?: boolean): AgentInteraction[]
  /** Same device + grant + commandId with the same body returns the recorded receipt; the owner runs at most once. */
  command<M extends AgentMutation>(
    auth: AgentAuth,
    method: M,
    params: AgentParams<M>,
    sessionId: string | undefined,
    run: () => Promise<RemoteCommandOutcome>
  ): Promise<CommandReceipt>
  /** Atomic receipt admission + domain SQLite transaction + settlement, with durable rejection on RemoteRpcError. */
  applyCommand<M extends AgentMutation>(
    auth: AgentAuth,
    method: M,
    params: AgentParams<M>,
    sessionId: string | undefined,
    write: (tx: DbOrTx) => RemoteCommandOutcome
  ): Promise<{ receipt: CommandReceipt; applied: boolean }>
}

export function assertNever(value: never, context = 'Unexpected value'): never {
  throw new Error(`${context}: ${String(value)}`)
}

const DATA_API_ERROR_TO_REMOTE_REASON = {
  [ErrorCode.BAD_REQUEST]: 'CONFLICT',
  [ErrorCode.UNAUTHORIZED]: 'UNAUTHENTICATED',
  [ErrorCode.NOT_FOUND]: 'NOT_FOUND',
  [ErrorCode.METHOD_NOT_ALLOWED]: 'CONFLICT',
  [ErrorCode.CONFLICT]: 'CONFLICT',
  [ErrorCode.VALIDATION_ERROR]: 'CONFLICT',
  [ErrorCode.RATE_LIMIT_EXCEEDED]: 'RATE_LIMITED',
  [ErrorCode.PERMISSION_DENIED]: 'FORBIDDEN',
  [ErrorCode.INVALID_OPERATION]: 'CONFLICT',
  [ErrorCode.INTERNAL_SERVER_ERROR]: 'INTERNAL',
  [ErrorCode.DATABASE_ERROR]: 'INTERNAL',
  [ErrorCode.SERVICE_UNAVAILABLE]: 'TARGET_UNAVAILABLE',
  [ErrorCode.TIMEOUT]: 'TARGET_UNAVAILABLE',
  [ErrorCode.MIGRATION_ERROR]: 'INTERNAL',
  [ErrorCode.RESOURCE_LOCKED]: 'CONFLICT',
  [ErrorCode.VAULT_LOCKED]: 'CONFLICT',
  [ErrorCode.VAULT_UNAVAILABLE]: 'TARGET_UNAVAILABLE',
  [ErrorCode.CONCURRENT_MODIFICATION]: 'CONFLICT',
  [ErrorCode.DATA_INCONSISTENT]: 'INTERNAL'
} as const satisfies Record<ErrorCode, RemoteFailure['reason']>

export function mapDataApiErrorToRemoteReason(code: ErrorCode): RemoteFailure['reason'] {
  return DATA_API_ERROR_TO_REMOTE_REASON[code]
}

export function createAgentHandlerContext(
  access: AgentAccess,
  hub: RemoteAgentHub,
  subscriptions: AgentSubscriptions
): AgentHandlerContext {
  const summaryOf = (sessionId: string): AgentSession => {
    const summary = toSessionSummary(getSession(sessionId), hub.activeExecutionId(sessionId), {
      includeControls: true,
      pendingInteractionCount: countPendingInteractionsForSession(sessionId)
    })
    if (!summary) throw new RemoteRpcError('NOT_FOUND', 'Session not found')
    return summary
  }

  const interactionsOf = (sessionId: string, includeForm = true): AgentInteraction[] => {
    const journal = hub.journal(sessionId)
    const interactions = new Map(journal.interactions(includeForm).map((item) => [item.interactionId, item]))
    const seen = new Set<string>()
    for (const item of listPersistedInteractions(sessionId, includeForm)) {
      if (seen.has(item.interactionId)) continue
      seen.add(item.interactionId)
      const live = interactions.get(item.interactionId)
      if (
        !live ||
        live.executionId !== journal.activeExecutionId ||
        (live.status === 'pending' && item.status !== 'pending')
      )
        interactions.set(item.interactionId, item)
    }
    for (const pending of toolApprovalRegistry.listPending({ excludePresentations: ['application'] })) {
      if (pending.sessionId !== sessionId || interactions.has(pending.approvalId)) continue
      interactions.set(
        pending.approvalId,
        projectRegistryInteraction(pending, registryInteractionExecutionId(pending), journal.pins, includeForm)
      )
    }
    return [...interactions.values()]
  }

  const command = async <M extends AgentMutation>(
    auth: AgentAuth,
    method: M,
    params: AgentParams<M>,
    sessionId: string | undefined,
    run: () => Promise<RemoteCommandOutcome>
  ): Promise<CommandReceipt> => {
    const key = { deviceId: auth.deviceId, grantId: auth.grantId, commandId: params.commandId }
    const admission = remoteCommandService.admit(key, {
      method,
      identityDigest: sha256(encodeAgentCommand(method, params)),
      sessionId
    })
    if (admission.kind === 'exhausted')
      throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Command receipt capacity reached for this device or desktop')
    if (admission.kind === 'conflict')
      throw new RemoteRpcError('IDEMPOTENCY_CONFLICT', 'Command body differs from the recorded command')
    if (admission.kind === 'existing') return admission.receipt
    let outcome: RemoteCommandOutcome
    try {
      outcome = await run()
    } catch (error) {
      if (error instanceof RemoteRpcError) outcome = { status: 'rejected', error: error.data as RemoteFailure }
      else if (error instanceof AgentSessionDeliveryRoutingError && error.code === 'TARGET_UNAVAILABLE') {
        outcome = {
          status: 'rejected',
          error: { reason: 'TARGET_UNAVAILABLE', message: toExecutionFailure(serializeError(error)).message }
        }
      } else {
        logger.error('Remote command failed before settling', error as Error)
        outcome = {
          status: 'interrupted',
          error: { reason: 'INTERNAL', message: 'Command failed before its outcome was known' }
        }
      }
    }
    return remoteCommandService.settle(key, outcome)
  }

  const applyCommand = async <M extends AgentMutation>(
    auth: AgentAuth,
    method: M,
    params: AgentParams<M>,
    sessionId: string | undefined,
    write: (tx: DbOrTx) => RemoteCommandOutcome
  ): Promise<{ receipt: CommandReceipt; applied: boolean }> => {
    const key = { deviceId: auth.deviceId, grantId: auth.grantId, commandId: params.commandId }
    let admission: ReturnType<typeof remoteCommandService.apply>
    try {
      admission = remoteCommandService.apply(
        key,
        {
          method,
          identityDigest: sha256(encodeAgentCommand(method, params)),
          sessionId
        },
        write
      )
    } catch (error) {
      const receipt = await command(auth, method, params, sessionId, async () => {
        throw error
      })
      return { receipt, applied: false }
    }
    if (admission.kind === 'exhausted')
      throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Command receipt capacity reached for this device or desktop')
    if (admission.kind === 'conflict')
      throw new RemoteRpcError('IDEMPOTENCY_CONFLICT', 'Command body differs from the recorded command')
    return { receipt: admission.receipt, applied: admission.kind === 'accepted' }
  }

  return {
    access,
    hub,
    subscriptions,
    summaryOf,
    interactionsOf,
    command,
    applyCommand
  }
}

export function registerHandlerMap<M extends AgentMethod>(
  rpc: RemoteRpcServer<void>,
  access: AgentAccess,
  handlers: AgentHandlerMap<M>
): void {
  const register = <K extends M>(name: K) => {
    const handler = handlers[name]
    rpc.addMethod<AgentParams<K>, AgentResult<K>>(name, agentMethods[name] as never, (params) =>
      Promise.resolve().then(() => handler(params, access.requireAgent()))
    )
  }
  for (const name of Object.keys(handlers) as M[]) register(name)
}
