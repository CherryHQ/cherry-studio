import { and, eq } from 'drizzle-orm'

import { application } from '@application'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { readAgentSessionPath, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { matchImportedToolText } from '@data/services/importedHistoryText'
import { providerService } from '@data/services/ProviderService'
import { resolveClaudeConfigDirForProvider } from '@main/ai/runtime/claudeCode'
import { getShellEnv } from '@main/utils/shellEnv'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { MessageSnapshot } from '@shared/data/types/message'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { ContextHandoffAgent, ContextHandoffFromAgent, ContextHandoffPartData } from '@shared/data/types/uiParts'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'

import { DEFAULT_HANDOFF_MAX_TOKENS } from './sessionHistory'
import {
  isLiveRuntimeKind,
  planSessionTransitionTx,
  type ProductMessageId,
  type ResolvedBranchContext,
  type TargetAgentRuntime
} from './threadOwnership'

export type HistoryDirective =
  | { readonly kind: 'none' }
  | { readonly kind: 'full'; readonly maxTokens: number }
  | {
      readonly kind: 'delta'
      readonly afterMessageId: ProductMessageId
      readonly deltaMessageCount: number
      readonly maxTokens: number
    }

export interface TurnHandoverPlan {
  readonly history: HistoryDirective
  readonly handoff?: ContextHandoffPartData
}

function readSessionModelOverride(sessionId: string): UniqueModelId | null {
  try {
    const model = agentSessionService.getById(sessionId).model ?? null
    return model && isUniqueModelId(model) ? model : null
  } catch {
    return null
  }
}

function safeContextTx(db: DbOrTx, contextId: string): AgentSessionContextRow | undefined {
  try {
    return agentSessionContextService.contextTx(db, contextId)
  } catch {
    return undefined
  }
}

async function resolveClaudeConfigDirForTarget(
  agent: AgentEntity,
  sessionModel?: string | null,
  headless = false,
  activeContextId?: string
): Promise<string | null> {
  if (activeContextId) {
    try {
      const active = agentSessionContextService.context(activeContextId)
      if (active.runtimeKind === 'claude-code') {
        return active.runtimeMeta?.configDir ?? null
      }
    } catch {
      // Context row may not exist in synthetic unit tests; fall back to provider/path resolution.
    }
  }
  const uniqueModelId = headless ? agent.model : (sessionModel ?? agent.model)
  let provider: ReturnType<typeof providerService.getByProviderId> | null = null
  if (uniqueModelId && isUniqueModelId(uniqueModelId)) {
    try {
      const { providerId } = parseUniqueModelId(uniqueModelId)
      provider = providerService.getByProviderId(providerId)
    } catch {
      provider = null
    }
  }
  const loginShellEnv = provider ? await getShellEnv().catch(() => process.env) : undefined
  return resolveClaudeConfigDirForProvider(provider, loginShellEnv)
}

/** Resolve the runtime identity targeted when running an Agent against a session. */
export async function resolveTargetAgentRuntime(
  sessionId: string,
  agent: AgentEntity,
  options: { headless?: boolean; sessionModel?: string | null; activeContextId?: string } = {}
): Promise<TargetAgentRuntime | undefined> {
  if (!isLiveRuntimeKind(agent.type)) return undefined
  if (agent.type === 'pi-durable') {
    return { kind: 'pi-durable', agentId: agent.id, agentUpdatedAt: agent.updatedAt }
  }
  if (agent.type === 'local') {
    let localProviderId: string | null = agent.localRuntime?.providerId ?? null
    try {
      localProviderId = agentProviderService.getProjection(agent.id)?.providerId ?? localProviderId
    } catch {
      // Fall back to embedded localRuntime.providerId when provider binding is absent.
    }
    return {
      kind: 'local',
      agentId: agent.id,
      agentUpdatedAt: agent.updatedAt,
      localProviderId
    }
  }
  const sessionModel = options.sessionModel !== undefined ? options.sessionModel : readSessionModelOverride(sessionId)
  return {
    kind: 'claude-code',
    agentId: agent.id,
    agentUpdatedAt: agent.updatedAt,
    claudeConfigDir: await resolveClaudeConfigDirForTarget(
      agent,
      sessionModel,
      options.headless === true,
      options.activeContextId
    )
  }
}

function runtimeFallbackName(context?: ResolvedBranchContext): string {
  switch (context?.row.runtimeKind) {
    case 'pi-durable':
      return 'Cherry Agent'
    case 'claude-code':
      return 'Claude Code'
    case 'local':
      return context.row.localProviderId ?? 'Local Agent'
    default:
      return 'Previous Agent'
  }
}

function buildTransitionAgents(
  lastCommittedAgent: MessageSnapshot | null,
  latestContext: ResolvedBranchContext | undefined,
  toAgentEntity: AgentEntity
): { fromAgent: ContextHandoffFromAgent; toAgent: ContextHandoffAgent } {
  let fromAgentEntity: AgentEntity | null = null
  if (lastCommittedAgent?.id) {
    try {
      fromAgentEntity = agentService.getAgent(lastCommittedAgent.id)
    } catch {
      fromAgentEntity = null
    }
  }
  const fromType = fromAgentEntity?.type ?? latestContext?.row.runtimeKind
  const fromEmoji = lastCommittedAgent?.emoji?.trim() || fromAgentEntity?.configuration?.avatar?.trim() || undefined
  const fromAvatarFileId = lastCommittedAgent?.avatarFileId ?? fromAgentEntity?.avatarFileId
  const fromAgent: ContextHandoffFromAgent = lastCommittedAgent
    ? {
        id: lastCommittedAgent.id,
        name: lastCommittedAgent.name,
        ...(fromType !== undefined ? { type: fromType } : {}),
        ...(fromEmoji !== undefined ? { emoji: fromEmoji } : {}),
        ...(fromAvatarFileId !== undefined ? { avatarFileId: fromAvatarFileId } : {})
      }
    : {
        name: runtimeFallbackName(latestContext),
        ...(latestContext?.row.runtimeKind !== undefined ? { type: latestContext.row.runtimeKind } : {})
      }
  const toEmoji = toAgentEntity.configuration?.avatar?.trim() || undefined
  const toAgent: ContextHandoffAgent = {
    id: toAgentEntity.id,
    name: toAgentEntity.name,
    type: toAgentEntity.type,
    ...(toEmoji !== undefined ? { emoji: toEmoji } : {}),
    ...(toAgentEntity.avatarFileId !== undefined ? { avatarFileId: toAgentEntity.avatarFileId } : {})
  }
  return { fromAgent, toAgent }
}

function buildContextHandoffData(
  mode: ContextHandoffPartData['mode'],
  lastCommittedAgent: MessageSnapshot | null,
  latestContext: ResolvedBranchContext | undefined,
  toAgentEntity: AgentEntity,
  deltaMessageCount?: number
): ContextHandoffPartData {
  const { fromAgent, toAgent } = buildTransitionAgents(lastCommittedAgent, latestContext, toAgentEntity)
  return {
    mode,
    fromAgent,
    toAgent,
    ...(deltaMessageCount !== undefined ? { deltaMessageCount } : {})
  }
}

/** Read-only preview of what switching/sending next on a session will do. */
export async function previewSessionTransition(
  sessionId: string,
  branchHeadId?: string
): Promise<AgentSessionTransitionPreview> {
  let session: ReturnType<typeof agentSessionService.getById>
  try {
    session = agentSessionService.getById(sessionId)
  } catch {
    return { kind: 'none' }
  }
  if (!session?.agentId || session.deletedAt) return { kind: 'none' }
  const agent = agentService.getAgent(session.agentId)
  if (!agent || !isLiveRuntimeKind(agent.type)) return { kind: 'none' }

  const db = application.get('DbService').getDb()
  const head = branchHeadId ?? getAgentSessionHead(db, sessionId)
  if (!head) return { kind: 'none' }

  const target = await resolveTargetAgentRuntime(sessionId, agent, {
    sessionModel: session.model ?? null,
    headless: false
  })
  if (!target) return { kind: 'none' }

  const { plan, latestContext, hasVisibleHistory, lastCommittedAgent } = planSessionTransitionTx(
    db,
    sessionId,
    target,
    head
  )
  if (!hasVisibleHistory || followsOnlyGuideLinesTx(db, sessionId, head)) return { kind: 'none' }
  if (plan.kind === 'reuse' && (!lastCommittedAgent?.id || lastCommittedAgent.id === agent.id)) {
    return { kind: 'none' }
  }

  const kind: AgentSessionTransitionPreview['kind'] =
    plan.kind === 'resume_with_delta' ? 'delta' : plan.kind === 'create_fresh' ? 'full' : 'native_reuse'
  const { fromAgent, toAgent } = buildTransitionAgents(lastCommittedAgent, latestContext, agent)
  return {
    kind,
    fromAgent,
    toAgent,
    ...(plan.kind === 'resume_with_delta' ? { deltaMessageCount: plan.deltaMessageCount } : {})
  }
}

function hasImportedToolHistoryTx(db: DbOrTx, sessionId: string, preTurnHead: string): boolean {
  const path = readAgentSessionPath(db, sessionId, preTurnHead)
  const boundary = path.findLastIndex((row) => row.data.parts?.some((part) => part.type === 'data-clear'))
  return path
    .slice(boundary + 1)
    .some(
      (row) =>
        row.role === 'system' &&
        Boolean(row.provenance) &&
        Boolean(row.data.parts?.some((part) => part.type === 'text' && matchImportedToolText(part.text)))
    )
}

type TurnHandoverInput = {
  sessionId: string
  userMessageId: string
  agent: AgentEntity
  target: TargetAgentRuntime
  admittedContextId?: string
}

/** Decide the single authoritative history injection directive and timeline handoff divider for an admitted turn. */
export function resolveTurnHandover(db: DbOrTx, input: TurnHandoverInput): TurnHandoverPlan {
  const { handoff, ...plan } = planTurnHandover(db, input)
  return handoff && !followsOnlyGuideLinesTx(db, input.sessionId, input.userMessageId) ? { ...plan, handoff } : plan
}

/**
 * Whether lines of the new-user guide are all that was answered up to `head`. The model receives them as
 * history, but no other context is handed over, so the timeline says nothing about a handoff. A first send
 * that failed and is tried again changes nothing about that.
 */
function followsOnlyGuideLinesTx(db: DbOrTx, sessionId: string, head: string): boolean {
  const path = readAgentSessionPath(db, sessionId, head)
  const isAnswered = path.some(
    (row) => row.role === 'assistant' && !row.data.guideLine && (row.status === 'success' || row.status === 'paused')
  )
  return !isAnswered && path.some((row) => row.data.guideLine)
}

function planTurnHandover(db: DbOrTx, input: TurnHandoverInput): TurnHandoverPlan {
  const userRow = db
    .select({
      parentId: agentSessionMessageTable.parentId,
      contextId: agentSessionMessageTable.contextId,
      inputContextId: agentSessionMessageTable.inputContextId
    })
    .from(agentSessionMessageTable)
    .where(
      and(eq(agentSessionMessageTable.sessionId, input.sessionId), eq(agentSessionMessageTable.id, input.userMessageId))
    )
    .get()
  const preTurnHead = userRow ? (userRow.parentId ?? getAgentSessionHead(db, input.sessionId)) : undefined
  if (!preTurnHead) return { history: { kind: 'none' } }

  const effectiveContextId = input.admittedContextId ?? userRow?.contextId ?? userRow?.inputContextId ?? undefined
  const effectiveContext = effectiveContextId ? safeContextTx(db, effectiveContextId) : undefined
  const { plan, latestContext, hasVisibleHistory, lastCommittedAgent } = planSessionTransitionTx(
    db,
    input.sessionId,
    input.target,
    preTurnHead
  )
  if (!hasVisibleHistory) {
    // Preserve the serializer fallback for imported tool-only transcripts (`system` rows with provenance).
    if (
      (!effectiveContext || !agentSessionMessageService.hasContextModelInput(input.sessionId, effectiveContext.id)) &&
      hasImportedToolHistoryTx(db, input.sessionId, preTurnHead)
    ) {
      return { history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS } }
    }
    return { history: { kind: 'none' } }
  }

  if (effectiveContext?.handoffStatus === 'pending' && effectiveContext.handoffCutoffMessageId !== null) {
    return {
      history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
      handoff: buildContextHandoffData('full', lastCommittedAgent, latestContext, input.agent)
    }
  }

  if (
    effectiveContext &&
    (userRow?.contextId === effectiveContext.id || userRow?.inputContextId === effectiveContext.id) &&
    effectiveContext.handoffStatus === 'none'
  ) {
    return {
      history: { kind: 'none' },
      ...(lastCommittedAgent?.id && lastCommittedAgent.id !== input.agent.id
        ? { handoff: buildContextHandoffData('native_reuse', lastCommittedAgent, latestContext, input.agent) }
        : {})
    }
  }

  if (plan.kind === 'resume_with_delta' && (!effectiveContext || effectiveContext.id === plan.context.id)) {
    return {
      history: {
        kind: 'delta',
        afterMessageId: plan.lastSeenMessageId,
        deltaMessageCount: plan.deltaMessageCount,
        maxTokens: DEFAULT_HANDOFF_MAX_TOKENS
      },
      handoff: buildContextHandoffData('delta', lastCommittedAgent, latestContext, input.agent, plan.deltaMessageCount)
    }
  }

  if (
    plan.kind === 'create_fresh' &&
    plan.handoffCutoffMessageId !== null &&
    (!effectiveContext || (effectiveContext.status !== 'active' && effectiveContext.handoffStatus !== 'delivered'))
  ) {
    return {
      history: { kind: 'full', maxTokens: DEFAULT_HANDOFF_MAX_TOKENS },
      handoff: buildContextHandoffData('full', lastCommittedAgent, latestContext, input.agent)
    }
  }

  if (plan.kind === 'reuse' && lastCommittedAgent?.id && lastCommittedAgent.id !== input.agent.id) {
    return {
      history: { kind: 'none' },
      handoff: buildContextHandoffData('native_reuse', lastCommittedAgent, latestContext, input.agent)
    }
  }

  return { history: { kind: 'none' } }
}
