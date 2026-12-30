import { application } from '@application'
import type { AgentInteraction, AgentParams, AgentResult, AttentionItem } from '@cherrystudio/remote-protocol/agent'
import { agentSessionMessageService, type PendingApprovalPartRow } from '@data/services/AgentSessionMessageService'
import { agentSessionService, type EligibleAgentSessionMetadata } from '@data/services/AgentSessionService'
import type { ActiveAgentExecution } from '@main/ai/streamManager'
import { type PendingApprovalItem, toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'

import type { RemoteAgentHub } from './agentJournal'
import { pageOf } from './agentPagination'
import { describePersistedInteraction, projectInteractionContent, wireToolCallId } from './agentQueries'
import { describeInteraction, interactionCommandPolicy } from './interactionProjection'
import type { RemoteCatalogTracker } from './RemoteCatalogTracker'

const EXCLUDED_PRESENTATIONS = ['application'] as const

export function registryInteractionExecutionId(entry: Pick<PendingApprovalItem, 'approvalId'>): string {
  return `pending:${entry.approvalId}`
}

export function describeRegistryInteraction(entry: PendingApprovalItem, executionId: string) {
  return describeInteraction(
    {
      interactionId: entry.approvalId,
      revision: String(entry.requestedAt),
      executionId,
      toolCallId: wireToolCallId(entry.toolCallId),
      status: 'pending'
    },
    entry.toolName,
    entry.input,
    interactionCommandPolicy({ providerMetadata: entry.providerMetadata }),
    entry.providerMetadata
  )
}

export function projectRegistryInteraction(
  entry: PendingApprovalItem,
  executionId: string,
  pins?: Map<string, Uint8Array>,
  includeForm = true
): AgentInteraction {
  return projectInteractionContent(
    entry.approvalId,
    entry.input,
    describeRegistryInteraction(entry, executionId),
    pins,
    includeForm
  )
}

function listActiveForegroundExecutions(): ActiveAgentExecution[] {
  const manager = application.get('AiStreamManager')
  return manager.listActiveAgentExecutions?.() ?? []
}

function collectEligibleAttentionSources(agentId?: string): {
  persistedParts: PendingApprovalPartRow[]
  liveApprovals: PendingApprovalItem[]
  activeExecutions: ActiveAgentExecution[]
  sessions: Map<string, EligibleAgentSessionMetadata>
} {
  const persistedParts = agentSessionMessageService.listPendingApprovalParts({ agentId })
  const liveApprovals = toolApprovalRegistry.listPending({ excludePresentations: EXCLUDED_PRESENTATIONS })
  const activeExecutions = listActiveForegroundExecutions()

  const sessions = new Map<string, EligibleAgentSessionMetadata>()
  for (const row of persistedParts) {
    if (!sessions.has(row.sessionId)) {
      sessions.set(row.sessionId, {
        sessionId: row.sessionId,
        agentId: row.agentId,
        name: row.sessionName,
        updatedAt: row.sessionUpdatedAt
      })
    }
  }

  const unverifiedIds: string[] = []
  for (const entry of liveApprovals) {
    if (!sessions.has(entry.sessionId)) unverifiedIds.push(entry.sessionId)
  }
  for (const active of activeExecutions) {
    if (!sessions.has(active.sessionId)) unverifiedIds.push(active.sessionId)
  }
  if (unverifiedIds.length > 0) {
    for (const [id, meta] of agentSessionService.listEligibleSessionMetadataByIds(unverifiedIds, agentId)) {
      sessions.set(id, meta)
    }
  }

  const seenActiveSessions = new Set<string>()
  const eligibleActiveExecutions: ActiveAgentExecution[] = []
  for (const active of activeExecutions) {
    if (!sessions.has(active.sessionId) || seenActiveSessions.has(active.sessionId)) continue
    seenActiveSessions.add(active.sessionId)
    eligibleActiveExecutions.push(active)
  }

  return {
    persistedParts,
    liveApprovals: liveApprovals.filter((entry) => sessions.has(entry.sessionId)),
    activeExecutions: eligibleActiveExecutions,
    sessions
  }
}

export function countAttentionSummary(agentId?: string): {
  pendingInteractionCount: number
  activeExecutionCount: number
} {
  const { persistedParts, liveApprovals, activeExecutions } = collectEligibleAttentionSources(agentId)
  const approvalIds = new Set<string>()
  for (const row of persistedParts) approvalIds.add(row.approvalId)
  for (const entry of liveApprovals) approvalIds.add(entry.approvalId)
  return {
    pendingInteractionCount: approvalIds.size,
    activeExecutionCount: activeExecutions.length
  }
}

export function listAttention(
  hub: RemoteAgentHub,
  catalogTracker: RemoteCatalogTracker,
  params: AgentParams<'agent.attention.list'>
): AgentResult<'agent.attention.list'> {
  const snapshot = catalogTracker.snapshot()
  const { persistedParts, liveApprovals, activeExecutions, sessions } = collectEligibleAttentionSources(params.agentId)

  const persistedByApprovalId = new Map<string, PendingApprovalPartRow>()
  for (const row of persistedParts) {
    if (!persistedByApprovalId.has(row.approvalId)) persistedByApprovalId.set(row.approvalId, row)
  }
  const liveByApprovalId = new Map<string, PendingApprovalItem>()
  for (const entry of liveApprovals) {
    if (!liveByApprovalId.has(entry.approvalId)) liveByApprovalId.set(entry.approvalId, entry)
  }

  const allApprovalIds = new Set<string>([...persistedByApprovalId.keys(), ...liveByApprovalId.keys()])
  const pendingCountBySession = new Map<string, number>()
  const interactionEntries: Array<{ requestedAtMs: number; item: Extract<AttentionItem, { kind: 'interaction' }> }> = []

  for (const approvalId of allApprovalIds) {
    const persisted = persistedByApprovalId.get(approvalId)
    const live = liveByApprovalId.get(approvalId)
    const sessionId = persisted?.sessionId ?? live!.sessionId
    const sessionMeta = sessions.get(sessionId)
    if (!sessionMeta) continue

    pendingCountBySession.set(sessionId, (pendingCountBySession.get(sessionId) ?? 0) + 1)

    // Read-only peek so listing across many sessions never allocates journals or exhausts MAX_JOURNALS.
    const journal = hub.peekJournal(sessionId)
    const journalSummary = journal?.pendingInteractionSummary(approvalId)
    let interaction
    let requestedAtMs: number
    if (journalSummary) {
      interaction = journalSummary
      requestedAtMs = live?.requestedAt ?? persisted?.createdAt ?? sessionMeta.updatedAt
    } else if (persisted) {
      interaction = describePersistedInteraction(
        persisted.messageId,
        String(persisted.messageUpdatedAt),
        persisted.part,
        approvalId
      ).summary
      requestedAtMs = live?.requestedAt ?? persisted.createdAt
    } else {
      interaction = describeRegistryInteraction(live!, registryInteractionExecutionId(live!)).summary
      requestedAtMs = live!.requestedAt
    }

    interactionEntries.push({
      requestedAtMs,
      item: {
        kind: 'interaction',
        sessionId: sessionMeta.sessionId,
        agentId: sessionMeta.agentId,
        sessionTitle: sessionMeta.name,
        updatedAt: new Date(sessionMeta.updatedAt).toISOString(),
        requestedAt: new Date(requestedAtMs).toISOString(),
        interaction
      }
    })
  }

  interactionEntries.sort(
    (a, b) =>
      b.requestedAtMs - a.requestedAtMs ||
      (a.item.sessionId < b.item.sessionId ? -1 : a.item.sessionId > b.item.sessionId ? 1 : 0) ||
      (a.item.interaction.interactionId < b.item.interaction.interactionId
        ? -1
        : a.item.interaction.interactionId > b.item.interaction.interactionId
          ? 1
          : 0)
  )

  const executionEntries: Array<{ updatedAtMs: number; item: Extract<AttentionItem, { kind: 'execution' }> }> = []
  for (const active of activeExecutions) {
    const sessionMeta = sessions.get(active.sessionId)
    if (!sessionMeta) continue
    const journal = hub.peekJournal(active.sessionId)
    const pendingCount = pendingCountBySession.get(active.sessionId) ?? 0
    const status =
      journal && journal.activeExecutionId === active.executionId
        ? (journal.activeExecutionStatus ?? (active.awaitingApproval ? 'awaiting-approval' : 'running'))
        : active.awaitingApproval
          ? 'awaiting-approval'
          : 'running'
    executionEntries.push({
      updatedAtMs: sessionMeta.updatedAt,
      item: {
        kind: 'execution',
        sessionId: sessionMeta.sessionId,
        agentId: sessionMeta.agentId,
        sessionTitle: sessionMeta.name,
        updatedAt: new Date(sessionMeta.updatedAt).toISOString(),
        executionId: active.executionId,
        status,
        ...(pendingCount > 0 ? { pendingInteractionCount: pendingCount } : {})
      }
    })
  }

  executionEntries.sort(
    (a, b) =>
      b.updatedAtMs - a.updatedAtMs ||
      (a.item.sessionId < b.item.sessionId ? -1 : a.item.sessionId > b.item.sessionId ? 1 : 0)
  )

  const summary = {
    pendingInteractionCount: interactionEntries.length,
    activeExecutionCount: executionEntries.length
  }
  catalogTracker.setCachedAttentionSummary(params.agentId, summary)
  const allowedKinds = params.kinds ? new Set(params.kinds) : undefined
  const items: AttentionItem[] = [
    ...(!allowedKinds || allowedKinds.has('interaction') ? interactionEntries.map((entry) => entry.item) : []),
    ...(!allowedKinds || allowedKinds.has('execution') ? executionEntries.map((entry) => entry.item) : [])
  ]

  const page = pageOf(items, params.cursor, params.limit)
  return {
    ...page,
    ...snapshot,
    ...(params.cursor === undefined ? { summary } : {})
  }
}

export function syncCatalog(
  catalogTracker: RemoteCatalogTracker,
  params: AgentParams<'agent.catalog.sync'>
): AgentResult<'agent.catalog.sync'> {
  const diff = catalogTracker.diff(params.catalogEpoch, params.sinceRevision)
  let counts = catalogTracker.getCachedAttentionSummary(params.agentId)
  if (!counts) {
    counts = countAttentionSummary(params.agentId)
    catalogTracker.setCachedAttentionSummary(params.agentId, counts)
  }
  return {
    catalogEpoch: diff.catalogEpoch,
    catalogRevision: diff.catalogRevision,
    attentionRevision: diff.attentionRevision,
    changed: diff.changed,
    domains: diff.domains,
    pendingInteractionCount: counts.pendingInteractionCount,
    activeExecutionCount: counts.activeExecutionCount,
    ...(diff.changedSessionIds !== undefined ? { changedSessionIds: diff.changedSessionIds } : {}),
    ...(diff.truncated !== undefined ? { truncated: diff.truncated } : {})
  }
}
