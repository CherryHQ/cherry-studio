import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { hostedRegistration } from '@main/ai/mcp/hostedMcp'
import { skillService } from '@main/ai/skills/SkillService'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import { resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import { mergeEnvironment } from '@main/utils/env'
import {
  getLocalAgentModelSelection,
  localAgentModelConfig,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  type LocalAgentModelSelection
} from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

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
  const identity = {
    providerId,
    model,
    sessionModelOverride: Boolean(sessionModel),
    env: provider.env,
    account: provider.account,
    encryptedEnv: provider.encryptedEnv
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
  const agent = agentService.getAgent(agentId)
  const resolvedCredentials = resolveLocalAgentCredentials(provider)
  return {
    target,
    hasVisibleHistory: transition?.hasVisibleHistory ?? false,
    latestContext: transition?.latestContext,
    config: {
      ...resolvedCredentials,
      env: mergeEnvironment(resolvedCredentials.env, agent?.configuration?.env_vars),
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

const LOCAL_PROFILE_FACT_FILE = path.join('memory', 'FACT.md')
const LOCAL_PROFILE_PERSONA_FILES = ['SOUL.md', 'USER.md'] as const

function readMemoryRevisions(agentId: string, includeFact = true): Record<string, string> {
  const revisions: Record<string, string> = {}
  let dataRoot: string
  try {
    dataRoot = application.getPath('feature.agents.data')
  } catch {
    return revisions
  }
  const agentDir = agentDataDirectoryPath(dataRoot, agentId)
  const files = includeFact
    ? [...LOCAL_PROFILE_PERSONA_FILES, LOCAL_PROFILE_FACT_FILE]
    : [...LOCAL_PROFILE_PERSONA_FILES]
  for (const relativePath of files) {
    try {
      const stat = statSync(path.join(agentDir, relativePath))
      if (stat.isFile()) revisions[relativePath] = `${stat.size}:${stat.mtimeMs}`
    } catch {
      // Missing or unreadable memory file simply contributes no revision.
    }
  }
  return revisions
}

export function computeLocalAgentProfileSignatureFromAgent(
  agent: AgentEntity | null | undefined,
  options: { includeFact?: boolean; enabledSkillIds?: readonly string[] } = {}
): string {
  if (agent?.type !== 'local') return ''
  const skills = options.enabledSkillIds
    ? [...options.enabledSkillIds].sort()
    : skillService
        .listSync({ agentId: agent.id }, agent)
        .filter((skill) => skill.isEnabled)
        .map((skill) => skill.id)
        .sort()
  // The CLI keeps its launch-time server names and leases. Tool approvals are checked live.
  const mcps = [...(agent.mcps ?? [])].sort().map((id) => {
    const server = mcpServerService.findByIdOrName(id)
    if (!server?.isActive) return { id, active: false }
    return { id: server.id, name: server.name, mount: hostedRegistration(server)?.mountKey(agent.id) }
  })
  const knowledgeBaseIds = [...(agent.knowledgeBaseIds ?? [])].sort()
  const disabledTools = [...(agent.disabledTools ?? [])].sort()
  const envVars = Object.entries(agent.configuration?.env_vars ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const memoryOverride = agent.configuration?.prompt_overrides?.memories ?? null
  const language = application.getExisting('PreferenceService')
    ? getEffectiveAgentLanguage(agent)
    : (agent.configuration?.language ?? null)
  const memoryRevisions = readMemoryRevisions(agent.id, options.includeFact !== false)
  return createHash('sha256')
    .update(
      JSON.stringify({
        instructions: agent.instructions ?? '',
        memoryOverride,
        mcps,
        skills,
        knowledgeBaseIds,
        disabledTools,
        envVars,
        language,
        memoryRevisions
      })
    )
    .digest('base64url')
}

export function computeLocalAgentProfileSignature(agentId: string, options: { includeFact?: boolean } = {}): string {
  return computeLocalAgentProfileSignatureFromAgent(agentService.getAgent(agentId), options)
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
