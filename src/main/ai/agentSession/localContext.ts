import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import {
  type AgentSubagentDelegation,
  normalizeSubagentDelegation,
  subagentDelegationEquals
} from '@shared/ai/agentSubagentDelegation'
import {
  getLocalAgentModelSelection,
  getLocalAgentPreset,
  localAgentModelConfig,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  type LocalAgentModelSelection
} from '@shared/ai/localAgent'

import { type ResolvedSubagentMember, resolveConfiguredSubagentsFromConfig } from './subagentDelegation'
import {
  inspectTurnBranchTx,
  planSessionTransitionTx,
  resolveBranchContextAllocationTx,
  resolveBranchOwnershipTx
} from './threadOwnership'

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
  const canMountSubagents =
    !options?.headless &&
    Boolean(sessionId) &&
    getLocalAgentPreset(provider.presetId)?.sessionMcp !== 'unsupported' &&
    !agentSessionService.isDelegatedSubagentSession(sessionId)
  const subagentDelegation = canMountSubagents
    ? normalizeSubagentDelegation(agentSessionService.getSubagentDelegationTx(db, sessionId), agentId)
    : undefined
  const subagentRoster = canMountSubagents ? resolveConfiguredSubagentsFromConfig(subagentDelegation, agentId) : []
  const identity = {
    providerId,
    model,
    sessionModelOverride: Boolean(sessionModel),
    env: provider.env,
    account: provider.account,
    encryptedEnv: provider.encryptedEnv,
    subagentRoster,
    ...(subagentDelegation ? { subagentDelegation } : {})
  }
  const anchor = sessionId ? (head ?? getAgentSessionHead(db, sessionId)) : undefined
  const transition = anchor
    ? planSessionTransitionTx(
        db,
        sessionId,
        {
          kind: 'local',
          localProviderId: providerId
        },
        anchor
      )
    : undefined
  const plan = transition?.plan
  const target: LocalLaunchTarget =
    plan?.kind === 'reuse' || plan?.kind === 'resume_with_delta'
      ? { ...identity, kind: 'resume', context: contexts.context(plan.context.id) }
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
    hasVisibleHistory: transition?.hasVisibleHistory ?? false,
    latestContext: transition?.latestContext,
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

/** Verify that a live local connection's launch subagent snapshot still matches DB config and member availability. */
export function subagentDelegationMatchesTarget(
  target: Pick<LocalLaunchTarget, 'subagentDelegation' | 'subagentRoster'>,
  sessionId: string,
  agentId: string
): boolean {
  let currentSubagentDelegation = target.subagentDelegation
  let loadedCurrentDelegation = false
  try {
    currentSubagentDelegation = agentSessionService.getSubagentDelegation(sessionId)
    loadedCurrentDelegation = true
  } catch {
    // Keep launch snapshot when session row is unavailable in isolated unit tests.
  }
  if (!subagentDelegationEquals(target.subagentDelegation, currentSubagentDelegation, agentId)) {
    return false
  }
  if (loadedCurrentDelegation && (target.subagentDelegation || currentSubagentDelegation)) {
    const expectedRoster =
      target.subagentRoster ?? resolveConfiguredSubagentsFromConfig(target.subagentDelegation, agentId)
    const currentRoster = resolveConfiguredSubagentsFromConfig(currentSubagentDelegation, agentId)
    if (!isDeepStrictEqual(expectedRoster, currentRoster)) {
      return false
    }
  }
  return true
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
  let detached: ReturnType<typeof contexts.detachBranchTx> | undefined
  const reserve = (tx: DbOrTx) => {
    const binding = agentProviderService.getBindingTx(tx, agentId)
    const sessionModel = !headless ? agentSessionService.getLocalModelTx(tx, sessionId) : undefined
    if (!localBindingMatches(target, binding, browserControl, sessionModel)) return
    const replaces = target.kind === 'new' ? target.replaces : undefined
    let handoffCutoff: string | null = null
    if (replaces) {
      const { branchContext } = resolveBranchOwnershipTx(tx, sessionId, anchorMessageId, 'local')
      const existing = branchContext?.row
      const compatibleExisting =
        existing &&
        existing.status !== 'reclaimable' &&
        existing.runtimeKind === 'local' &&
        existing.localProviderId === target.providerId
          ? existing
          : undefined
      const transition = !compatibleExisting
        ? planSessionTransitionTx(tx, sessionId, { kind: 'local', localProviderId: target.providerId }, anchorMessageId)
        : undefined
      const matchingActive =
        transition?.plan.kind === 'reuse' || transition?.plan.kind === 'resume_with_delta'
          ? contexts.contextTx(tx, transition.plan.context.id)
          : undefined
      const targetRow =
        existing?.id === replaces.id ? existing : matchingActive?.id === replaces.id ? matchingActive : undefined
      if (!targetRow || targetRow.runtimeKind !== 'local' || targetRow.localProviderId !== target.providerId) {
        return
      }
      detached = contexts.detachBranchTx(tx, targetRow.id)
      handoffCutoff =
        existing?.id === replaces.id
          ? (contexts.latestMessageIdForContextTx(tx, sessionId, replaces.id) ?? anchorMessageId)
          : (transition?.preTurnBranchHead ?? anchorMessageId)
    } else {
      const allocation = resolveBranchContextAllocationTx(
        tx,
        sessionId,
        { kind: 'local', localProviderId: target.providerId },
        anchorMessageId,
        { canReuse: (row) => !nativeId || !row.nativeThreadId || row.nativeThreadId === nativeId }
      )
      if (allocation.kind === 'reuse') {
        return allocation.context
      }
      handoffCutoff =
        target.kind === 'new'
          ? target.handoffCutoffMessageId !== undefined
            ? target.handoffCutoffMessageId
            : allocation.hasVisibleHistory
              ? anchorMessageId
              : null
          : null
    }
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
      })
    })
    return reserved
  }
  const result = db ? reserve(db) : application.get('DbService').withWriteTx(reserve)
  if (!db && detached) contexts.notifyReclaimable([detached])
  return result
}

/** Reserve a fresh local context for an edit that rebuilds its context from product history. */
export function reserveLocalBranchTx(tx: DbOrTx, sessionId: string, agentId: string, anchorMessageId: string) {
  const root = ensureAgentSessionRootTx(tx, sessionId)
  const existing = resolveBranchOwnershipTx(tx, sessionId, anchorMessageId, 'local').branchContext?.row
  const providerId =
    agentProviderService.getBindingTx(tx, agentId)?.providerId ??
    (existing?.runtimeKind === 'local' ? existing.localProviderId : undefined)
  if (!providerId) return undefined
  const cutoff = anchorMessageId && anchorMessageId !== root ? anchorMessageId : null
  return contexts.reserveBranchTx(tx, {
    sessionId,
    runtimeKind: 'local',
    localProviderId: providerId,
    status: 'pending',
    ...(cutoff && { handoffCutoffMessageId: cutoff, handoffStatus: 'pending' as const })
  })
}

export function bindLocalContext(contextId: string, nativeId: string) {
  return contexts.bindContext(contextId, nativeId)
}
