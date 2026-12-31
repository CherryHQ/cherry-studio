import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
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
import { supportsManagedDeepSeekHarnessGateway } from '@shared/ai/localAgentModel'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { CodeCli } from '@shared/types/codeCli'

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
  const agent = agentService.getAgent(agentId)
  const resolvedCredentials = resolveLocalAgentCredentials(provider)
  const effectiveEnv = mergeEnvironment(resolvedCredentials.env, agent?.configuration?.env_vars)
  const sessionModel = !options?.headless && sessionId ? agentSessionService.getLocalModelTx(db, sessionId) : undefined
  const rawModel = sessionModel ?? getLocalAgentModelSelection(binding)
  const model =
    rawModel.kind === 'cherry' &&
    resolvedCredentials.presetId === CodeCli.DEEPSEEK_HARNESS &&
    !supportsManagedDeepSeekHarnessGateway({ ...resolvedCredentials, env: effectiveEnv })
      ? ({ kind: 'native-default' } as const)
      : rawModel
  const identity = {
    providerId,
    model,
    sessionModelOverride: Boolean(sessionModel) && model === rawModel,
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
  return {
    target,
    hasVisibleHistory: transition?.hasVisibleHistory ?? false,
    latestContext: transition?.latestContext,
    config: {
      ...resolvedCredentials,
      env: effectiveEnv,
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

const LOCAL_PROFILE_PERSONA_FILES = ['SOUL.md', 'USER.md'] as const

async function readPersonaRevisionsAsync(agentId: string): Promise<Record<string, string>> {
  const revisions: Record<string, string> = {}
  let dataRoot: string
  try {
    dataRoot = application.getPath('feature.agents.data')
  } catch {
    return revisions
  }
  const agentDir = agentDataDirectoryPath(dataRoot, agentId)
  const entries = await Promise.all(
    LOCAL_PROFILE_PERSONA_FILES.map(async (relativePath) => {
      try {
        const stat = await fs.stat(path.join(agentDir, relativePath))
        if (stat.isFile()) return [relativePath, `${stat.size}:${stat.mtimeMs}`] as const
      } catch {
        // Missing or unreadable persona file contributes no revision.
      }
      return undefined
    })
  )
  // Insert in fixed declaration order so JSON.stringify hashing never depends on fs.stat completion order.
  for (const entry of entries) {
    if (entry) revisions[entry[0]] = entry[1]
  }
  return revisions
}

export interface LocalAgentProfileSignatures {
  /** Changes here require restarting the CLI process (`env_vars`, `instructions`, persona files, `language`). */
  readonly launchProfileSignature: string
  /** Persistent KB/MCP changes eligible for live `notifications/tools/list_changed` refresh when SSE is active (D2). */
  readonly gatewayCapabilitySignature: string
  /** Enabled Skill IDs: hot-refreshed on `mcp-gateway` runtimes with SSE; rebuilt on `native-plugin` runtimes (F2). */
  readonly skillSignature: string
}

function resolveEnabledSkillIds(agent: AgentEntity, override?: readonly string[]): string[] {
  if (override) return [...override].sort()
  return skillService
    .listSync({ agentId: agent.id }, agent)
    .filter((skill) => skill.isEnabled)
    .map((skill) => skill.id)
    .sort()
}

function computeGatewayCapabilityFromAgent(
  agent: AgentEntity,
  options: { enabledSkillIds?: readonly string[] } = {}
): { gatewayCapabilitySignature: string; skillSignature: string } {
  const skills = resolveEnabledSkillIds(agent, options.enabledSkillIds)
  const mcps = [...(agent.mcps ?? [])].sort().map((id) => {
    const server = mcpServerService.findByIdOrName(id)
    if (!server?.isActive) return { id, active: false }
    return { id: server.id, name: server.name, mount: hostedRegistration(server)?.mountKey(agent.id) }
  })
  // Only persistent agent-bound KBs enter the signature so turn-scoped selections never trigger idle rebuilds (F14).
  const knowledgeBaseIds = [...new Set(agent.knowledgeBaseIds ?? [])].sort()
  const gatewayCapabilitySignature = createHash('sha256')
    .update(JSON.stringify({ mcps, knowledgeBaseIds }))
    .digest('base64url')
  const skillSignature = createHash('sha256').update(JSON.stringify({ skills })).digest('base64url')
  return { gatewayCapabilitySignature, skillSignature }
}

/**
 * Compute split launch, gateway-capability, and skill signatures asynchronously (D2).
 * Excludes `memory/FACT.md`, `disabledTools`, and ephemeral turn-level KB selections so they never restart the CLI.
 */
export async function computeLocalAgentSignaturesAsync(
  agent: AgentEntity | null | undefined,
  options: {
    enabledSkillIds?: readonly string[]
  } = {}
): Promise<LocalAgentProfileSignatures> {
  if (agent?.type !== 'local') {
    return { launchProfileSignature: '', gatewayCapabilitySignature: '', skillSignature: '' }
  }
  const { gatewayCapabilitySignature, skillSignature } = computeGatewayCapabilityFromAgent(agent, options)
  const envVars = Object.entries(agent.configuration?.env_vars ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const memoryOverride = agent.configuration?.prompt_overrides?.memories ?? null
  const language = application.getExisting('PreferenceService')
    ? getEffectiveAgentLanguage(agent)
    : (agent.configuration?.language ?? null)
  const personaRevisions = await readPersonaRevisionsAsync(agent.id)
  const launchProfileSignature = createHash('sha256')
    .update(
      JSON.stringify({
        instructions: agent.instructions ?? '',
        memoryOverride,
        envVars,
        language,
        personaRevisions
      })
    )
    .digest('base64url')
  return { launchProfileSignature, gatewayCapabilitySignature, skillSignature }
}

export function computeLocalAgentSignaturesForAgentId(
  agentId: string,
  options: {
    enabledSkillIds?: readonly string[]
  } = {}
): Promise<LocalAgentProfileSignatures> {
  return computeLocalAgentSignaturesAsync(agentService.getAgent(agentId), options)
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
