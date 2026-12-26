import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import { type AgentSubagentDelegation, normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import {
  getLocalAgentModelSelection,
  localAgentModelConfig,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  type LocalAgentModelSelection
} from '@shared/ai/localAgent'

import { type ResolvedSubagentMember, resolveConfiguredSubagentsFromConfig } from './subagentDelegation'
import { inspectTurnBranchTx, resolveBranchOwnershipTx, resolveExecutionTransition } from './threadOwnership'

export type LocalLaunchTarget = {
  providerId: string
  model: LocalAgentModelSelection
  sessionModelOverride?: boolean
  env: LocalAgentConfiguration['env']
  account?: LocalAgentAccount
  encryptedEnv: string | null
  subagentDelegation?: AgentSubagentDelegation
  subagentRoster?: ResolvedSubagentMember[]
} & (
  | {
      kind: 'new'
      handoffCutoffMessageId?: string | null
      supersedesPriorSessionContexts?: boolean
      replaces?: AgentSessionContextRow
    }
  | { kind: 'resume'; context: AgentSessionContextRow }
)

function resolveLocalOwnershipTx(tx: DbOrTx, sessionId: string, head?: string) {
  const anchor = head ?? getAgentSessionHead(tx, sessionId)
  if (!anchor) return undefined
  const view = inspectTurnBranchTx(tx, sessionId, anchor, 'local')
  return {
    branchHead: view.settledHead,
    branchContext: view.branchContext,
    hasVisibleHistory: view.hasVisibleHistory
  }
}

export function resolveLocalContext(sessionId: string, head?: string) {
  const ownership = resolveLocalOwnershipTx(application.get('DbService').getDb(), sessionId, head)
  const row = ownership?.branchContext?.row
  if (row?.runtimeKind === 'local' && row.localProviderId) {
    return { context: row, providerId: row.localProviderId }
  }
  return undefined
}

export function resolveLocalLaunch(
  sessionId: string,
  agentId: string,
  head?: string,
  options?: { headless?: boolean }
) {
  const binding = agentProviderService.getProjection(agentId)
  if (!binding?.enabled) return
  const providerId = binding.providerId
  const provider = agentProviderService.getProviderConfiguration(providerId)
  if (!provider) return
  const db = application.get('DbService').getDb()
  const sessionModel = !options?.headless && sessionId ? agentSessionService.getLocalModelTx(db, sessionId) : undefined
  const model = sessionModel ?? getLocalAgentModelSelection(binding)
  const subagentDelegation =
    !options?.headless && sessionId
      ? normalizeSubagentDelegation(agentSessionService.getSubagentDelegationTx(db, sessionId), agentId)
      : undefined
  const subagentRoster = subagentDelegation
    ? resolveConfiguredSubagentsFromConfig(subagentDelegation, agentId)
    : undefined
  const identity = {
    providerId,
    model,
    sessionModelOverride: Boolean(sessionModel),
    env: provider.env,
    account: provider.account,
    encryptedEnv: provider.encryptedEnv,
    ...(subagentDelegation ? { subagentDelegation, subagentRoster } : {})
  }
  const ownership = sessionId ? resolveLocalOwnershipTx(db, sessionId, head) : undefined
  const plan =
    ownership &&
    resolveExecutionTransition({
      target: {
        kind: 'local',
        agentId,
        agentUpdatedAt: '',
        localProviderId: providerId
      },
      branchContext: ownership.branchContext,
      branchHead: ownership.branchHead,
      hasVisibleHistory: ownership.hasVisibleHistory
    })
  const target: LocalLaunchTarget =
    plan?.kind === 'reuse' && ownership?.branchContext
      ? { ...identity, kind: 'resume', context: ownership.branchContext.row }
      : {
          ...identity,
          kind: 'new',
          ...(plan?.kind === 'create_fresh' && {
            handoffCutoffMessageId: plan.handoffCutoffMessageId,
            supersedesPriorSessionContexts: plan.supersedesPriorSessionContexts
          })
        }
  return {
    target,
    config: {
      ...resolveLocalAgentCredentials(provider),
      ...localAgentModelConfig(model),
      enabled: binding.enabled,
      browserControl: binding.browserControl,
      providerId
    }
  }
}

export function resolveLocalSessionBinding(sessionId: string, agentId: string, head?: string) {
  return resolveLocalLaunch(sessionId, agentId, head)?.config
}

export function localBindingMatches(
  target: LocalLaunchTarget,
  binding: ReturnType<typeof agentProviderService.getBinding>,
  browserControl: LocalAgentConfiguration['browserControl'],
  sessionModel?: LocalAgentModelSelection
): boolean {
  if (!binding?.enabled || binding.browserControl !== browserControl || target.providerId !== binding.providerId) {
    return false
  }
  if (
    target.encryptedEnv !== binding.encryptedEnv ||
    !isDeepStrictEqual(target.account, binding.account) ||
    !isDeepStrictEqual(target.env, binding.env)
  ) {
    return false
  }
  if (Boolean(target.sessionModelOverride) !== Boolean(sessionModel)) return false
  return isDeepStrictEqual(target.model, sessionModel ?? getLocalAgentModelSelection(binding))
}

export function localContext(
  sessionId: string,
  agentId: string,
  anchorMessageId: string,
  target: LocalLaunchTarget,
  browserControl: LocalAgentConfiguration['browserControl'],
  nativeId?: string,
  provisional?: { id: string; nativeConfirmed: boolean },
  db?: DbOrTx,
  headless = false
) {
  const reserve = (tx: DbOrTx) => {
    const binding = agentProviderService.getBindingTx(tx, agentId)
    const sessionModel = !headless ? agentSessionService.getLocalModelTx(tx, sessionId) : undefined
    if (!localBindingMatches(target, binding, browserControl, sessionModel)) return
    const { branchContext, hasVisibleHistory } = resolveBranchOwnershipTx(tx, sessionId, anchorMessageId, 'local')
    const existing = branchContext?.row
    const replaces = target.kind === 'new' ? target.replaces : undefined
    let detached: ReturnType<typeof contexts.detachBranchTx> | undefined
    if (replaces) {
      if (
        existing?.id !== replaces.id ||
        existing.runtimeKind !== 'local' ||
        existing.localProviderId !== target.providerId
      ) {
        return
      }
      detached = contexts.detachBranchTx(tx, existing.id)
    } else if (
      existing &&
      existing.status !== 'reclaimable' &&
      existing.runtimeKind === 'local' &&
      existing.localProviderId === target.providerId
    ) {
      if (!nativeId || !existing.nativeThreadId || existing.nativeThreadId === nativeId) {
        return existing
      }
    }
    const replacesCutoff = replaces
      ? (contexts.latestMessageIdForContextTx(tx, sessionId, replaces.id) ?? anchorMessageId)
      : null
    const handoffCutoff = replaces
      ? replacesCutoff
      : target.kind === 'new'
        ? target.handoffCutoffMessageId !== undefined
          ? target.handoffCutoffMessageId
          : hasVisibleHistory
            ? anchorMessageId
            : null
        : null
    const reserved = contexts.reserveBranchTx(tx, {
      id: provisional?.id,
      sessionId,
      runtimeKind: 'local',
      localProviderId: target.providerId,
      nativeThreadId: nativeId,
      status: 'pending',
      ...(handoffCutoff && {
        handoffCutoffMessageId: handoffCutoff,
        handoffStatus: 'pending' as const
      }),
      ...(detached && {
        projectionState: { referenceHistory: true }
      })
    })
    return reserved
  }
  return db ? reserve(db) : application.get('DbService').withWriteTx(reserve)
}

export function bindLocalContext(contextId: string, nativeId: string) {
  return contexts.bindContext(contextId, nativeId)
}
