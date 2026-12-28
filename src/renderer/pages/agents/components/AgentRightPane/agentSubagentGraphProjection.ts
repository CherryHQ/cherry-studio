import { graphlib, layout } from '@dagrejs/dagre'
import { type Edge, MarkerType, type Node, Position } from '@xyflow/react'
import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import { extractSubagentAvatarIdentity } from '@renderer/components/Avatar/SubagentAvatar'
import { getPartParentToolCallId } from '@renderer/components/chat/messages/tools/toolParentMetadata'
import { isSubagentCanonicalTool } from '@renderer/components/chat/messages/tools/toolResponse'
import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { AgentSessionTaskEvents } from '@shared/ai/agentSessionBackgroundTasks'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { readCherryCallMeta, readCherryMeta } from '@shared/data/types/uiParts'

import type { AgentRunTask } from './agentRightPaneProjection'

export const SUBAGENT_GRAPH_ROOT_ID = '__subagent_graph_root__'
export const SUBAGENT_GRAPH_NODE_TYPE = 'subagentGraphNode'
export const SUBAGENT_GRAPH_GROUP_NODE_TYPE = 'subagentGraphGroup'
export const SUBAGENT_GRAPH_NODE_SIZE = { width: 260, height: 118 } as const
export const SUBAGENT_GRAPH_ROOT_SIZE = { width: 268, height: 70 } as const

export type SubagentGraphFilter = 'all' | 'active' | 'hideStopped'
export type SubagentGraphNodeStatus = AgentRunTask['status']

export interface SubagentGraphMessageItem {
  readonly id: string
  readonly senderId: string
  readonly senderLabel: string
  readonly recipientId: string
  readonly recipientLabel: string
  readonly text: string
  readonly preview: string
  readonly isPeer: boolean
}

export interface SubagentGraphNodeData extends Record<string, unknown> {
  readonly nodeId: string
  readonly isRoot: boolean
  readonly label: string
  readonly status: SubagentGraphNodeStatus
  readonly subagentType?: string
  readonly model?: string
  readonly cwd?: string
  readonly shortCwd?: string
  readonly groupId?: string
  readonly groupTitle?: string
  readonly activeText?: string
  readonly summary?: string
  readonly toolCallId?: string
  readonly agentId?: string
  readonly role?: string
  readonly usage?: AgentRunTask['usage']
  readonly sentCount: number
  readonly receivedCount: number
  readonly totalWorkers?: number
  readonly activeWorkers?: number
  readonly completedWorkers?: number
}

export interface SubagentGraphEdgeData extends Record<string, unknown> {
  readonly kind: 'spawn' | 'message'
  readonly active?: boolean
  readonly isPeer?: boolean
  readonly count?: number
  readonly latestPreview?: string
  readonly messages?: readonly SubagentGraphMessageItem[]
}

export interface SubagentGraphGroupNodeData extends Record<string, unknown> {
  readonly groupId: string
  readonly title: string
  readonly total: number
  readonly active: number
  readonly completed: number
  readonly width: number
  readonly height: number
}

export type SubagentGraphNodeModel = Node<SubagentGraphNodeData, typeof SUBAGENT_GRAPH_NODE_TYPE>
export type SubagentGraphGroupNodeModel = Node<SubagentGraphGroupNodeData, typeof SUBAGENT_GRAPH_GROUP_NODE_TYPE>
export type SubagentGraphAnyNodeModel = SubagentGraphNodeModel | SubagentGraphGroupNodeModel
export type SubagentGraphEdgeModel = Edge<SubagentGraphEdgeData>

export interface SubagentGraphGroupSummary {
  readonly id: string
  readonly title: string
  readonly total: number
  readonly active: number
  readonly completed: number
}

export interface SubagentGraphStats {
  readonly total: number
  readonly active: number
  readonly completed: number
  readonly stopped: number
  readonly error: number
  readonly messages: number
}

export interface SubagentGraphLayout {
  readonly nodes: SubagentGraphNodeModel[]
  readonly groupNodes: SubagentGraphGroupNodeModel[]
  readonly edges: SubagentGraphEdgeModel[]
  readonly groups: readonly SubagentGraphGroupSummary[]
  readonly stats: SubagentGraphStats
  readonly allMessages: readonly SubagentGraphMessageItem[]
  readonly messagesByNodeId: ReadonlyMap<string, readonly SubagentGraphMessageItem[]>
}

export interface BuildSubagentGraphInput {
  readonly messages: readonly CherryUIMessage[]
  readonly partsByMessageId: MessagePartRows
  readonly runTasks: readonly AgentRunTask[]
  readonly rootLabel: string
  readonly filter?: SubagentGraphFilter
}

interface RawWorkerRecord {
  readonly id: string
  readonly order: number
  label: string
  status: SubagentGraphNodeStatus
  parentRawId?: string
  parentToolCallId?: string
  toolCallId?: string
  subagentType?: string
  agentId?: string
  role?: string
  model?: string
  cwd?: string
  groupId?: string
  groupTitle?: string
  activeText?: string
  summary?: string
  usage?: AgentRunTask['usage']
}

function isSubagentTaskType(taskType: string | undefined, subagentType: string | undefined): boolean {
  const type = taskType ?? ''
  if (type === 'local_workflow' || type.includes('bash') || type.includes('shell')) return false
  return type === 'subagent' || type === 'local_agent' || Boolean(subagentType)
}

function isSubagentRunTask(task: AgentRunTask): boolean {
  return isSubagentTaskType(task.taskType, task.subagentType)
}

function isSubagentToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCherryCallMeta(part)?.canonicalTool
  if (canonical) return isSubagentCanonicalTool(canonical)
  const wireName = getToolName(part).trim()
  return wireName === 'Agent' || wireName === 'Task'
}

export function isSubagentGraphPart(part: CherryMessagePart): boolean {
  if (part.type === 'text') return Boolean(readCherryMeta(part)?.subagentMessage)
  if (isDataUIPart(part) && part.type === 'data-agent-task-event') return true
  if (!isToolUIPart(part)) return false
  const canonical = readCherryCallMeta(part)?.canonicalTool
  if (canonical) {
    return isSubagentCanonicalTool(canonical) || canonical.kind === 'subagent_control'
  }
  const wireName = getToolName(part).trim()
  return wireName === 'Agent' || wireName === 'Task'
}

export function hasSubagentGraphActivity(
  messages: readonly CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  lateTaskEvents: AgentSessionTaskEvents = {}
): boolean {
  for (const event of Object.values(lateTaskEvents)) {
    if (isSubagentTaskType(event.taskType, event.subagentType)) return true
  }
  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    for (const part of parts) {
      if (isDataUIPart(part) && part.type === 'data-agent-task-event') {
        if (isSubagentTaskType(part.data.taskType, part.data.subagentType)) return true
        continue
      }
      if (isSubagentToolPart(part)) return true
    }
  }
  return false
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function normalizeWorkspaceCwd(rawCwd: string | undefined): string | undefined {
  const trimmed = rawCwd?.trim()
  if (!trimmed || trimmed.toLowerCase() === 'inherit') return undefined
  return trimmed
}

function shortenPath(rawPath: string | undefined): string | undefined {
  const normalized = normalizeWorkspaceCwd(rawPath)
  if (!normalized) return undefined
  const segments = normalized.split(/[/\\]+/).filter(Boolean)
  if (segments.length === 0) return undefined
  return segments.at(-1)
}

function firstLinePreview(text: string, max = 140): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= max) return singleLine
  return `${singleLine.slice(0, max - 1)}…`
}

function cleanCardPreview(text: string | undefined): string | undefined {
  if (!text) return undefined
  const stripped = text
    .replace(/^(?:@[a-zA-Z0-9_-]+\s+)+/, '')
    .replace(/^\[(?:done|blocked|update|status|wip|review|ack)\]\s*/i, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped || text.trim() || undefined
}

function mapToolStateToStatus(state: string | undefined): SubagentGraphNodeStatus {
  switch (state) {
    case 'output-available':
      return 'completed'
    case 'output-error':
      return 'error'
    case 'output-denied':
    case 'cancelled':
      return 'stopped'
    default:
      return 'in_progress'
  }
}

function collectOutputSessionIds(output: unknown): string[] {
  const ids: string[] = []
  const push = (value: unknown) => {
    const str = nonEmptyString(value)
    if (str && !ids.includes(str)) ids.push(str)
  }
  if (Array.isArray(output)) {
    for (const item of output) {
      if (isPlainRecord(item) && item.type === 'session') push(item.sessionId)
    }
    return ids
  }
  if (!isPlainRecord(output)) return ids
  if (isPlainRecord(output.details)) push(output.details.sessionId)
  push(output.sessionId)
  push(output.subagent_id)
  push(output.conversation_id)
  return ids
}

function isActiveStatus(status: SubagentGraphNodeStatus): boolean {
  return status === 'in_progress' || status === 'pending'
}

function matchesFilter(status: SubagentGraphNodeStatus, filter: SubagentGraphFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return isActiveStatus(status)
  return status !== 'stopped'
}

export function buildSubagentGraphLayout({
  messages,
  partsByMessageId,
  runTasks,
  rootLabel,
  filter = 'all'
}: BuildSubagentGraphInput): SubagentGraphLayout {
  const workersById = new Map<string, RawWorkerRecord>()
  const aliasToWorkerId = new Map<string, string>()
  const nameToWorkerId = new Map<string, string>()
  let orderSeq = 0

  const registerAlias = (alias: string | undefined, workerId: string) => {
    const trimmed = alias?.trim()
    if (trimmed) aliasToWorkerId.set(trimmed, workerId)
  }

  for (const task of runTasks) {
    if (!isSubagentRunTask(task)) continue
    const record: RawWorkerRecord = {
      id: task.id,
      order: orderSeq++,
      label: task.title.trim() || task.id,
      status: task.status,
      parentRawId: task.parentTaskId,
      toolCallId: task.toolUseId,
      subagentType: task.subagentType,
      role: task.subagentType,
      model: task.model,
      cwd: task.cwd,
      groupId: task.groupId,
      groupTitle: task.groupTitle,
      activeText: task.activeText,
      summary: task.summary,
      usage: task.usage
    }
    workersById.set(record.id, record)
    registerAlias(record.id, record.id)
    registerAlias(record.toolCallId, record.id)
    nameToWorkerId.set(record.label.toLowerCase(), record.id)
  }

  const allParts: CherryMessagePart[] = []
  for (const message of messages) {
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    for (const part of parts) allParts.push(part)
  }

  // First pass over tool parts: enrich existing runTasks and synthesize fallback nodes for runtimes
  // that only emit `kind: 'subagent'` tool calls without `data-agent-task-event`.
  for (const part of allParts) {
    if (!isToolUIPart(part)) continue
    const toolCallId = nonEmptyString(part.toolCallId)
    if (!toolCallId) continue
    const canonical = readCherryCallMeta(part)?.canonicalTool
    const wireName = getToolName(part).trim()
    const isSubagentTool = canonical ? isSubagentCanonicalTool(canonical) : wireName === 'Agent' || wireName === 'Task'
    if (!isSubagentTool) continue

    const input = 'input' in part ? part.input : undefined
    const output = 'output' in part ? part.output : undefined
    const subagentCanonical = canonical?.kind === 'subagent' ? canonical : undefined
    const outputSessionIds = collectOutputSessionIds(output)
    const sessionIds = [
      ...(subagentCanonical?.sessionId ? [subagentCanonical.sessionId] : []),
      ...outputSessionIds
    ].filter((id, index, arr) => arr.indexOf(id) === index)

    const parentToolCallId = getPartParentToolCallId(part)
    const identity = extractSubagentAvatarIdentity(input, canonical)
    const rawLabel =
      nonEmptyString(subagentCanonical?.description) ??
      nonEmptyString(subagentCanonical?.title) ??
      (isPlainRecord(input)
        ? (nonEmptyString(input.name) ?? nonEmptyString(input.description) ?? nonEmptyString(input.Role))
        : undefined) ??
      wireName
    const model =
      nonEmptyString(subagentCanonical?.model) ?? (isPlainRecord(input) ? nonEmptyString(input.model) : undefined)
    const toolStatus = mapToolStateToStatus(part.state)

    // Link against existing task(s) matched by sessionId or toolCallId.
    const matchedIds = new Set<string>()
    for (const sid of sessionIds) {
      const existingId = aliasToWorkerId.get(sid)
      if (existingId) matchedIds.add(existingId)
    }
    const byToolId = aliasToWorkerId.get(toolCallId)
    if (byToolId) matchedIds.add(byToolId)

    if (matchedIds.size > 0) {
      for (const workerId of matchedIds) {
        const record = workersById.get(workerId)
        if (!record) continue
        record.toolCallId ??= toolCallId
        record.parentToolCallId ??= parentToolCallId
        record.model ??= model
        record.subagentType ??= subagentCanonical?.subagentType ?? identity.role
        record.agentId ??= identity.agentId
        record.role ??= identity.role
        registerAlias(toolCallId, workerId)
        for (const sid of sessionIds) {
          if (!aliasToWorkerId.has(sid)) registerAlias(sid, workerId)
        }
      }
      continue
    }

    const fallbackId = sessionIds[0] ?? toolCallId
    const record: RawWorkerRecord = {
      id: fallbackId,
      order: orderSeq++,
      label: rawLabel || fallbackId,
      status: toolStatus,
      parentToolCallId,
      toolCallId,
      subagentType: subagentCanonical?.subagentType ?? identity.role,
      agentId: identity.agentId,
      role: identity.role,
      model
    }
    workersById.set(record.id, record)
    registerAlias(record.id, record.id)
    registerAlias(toolCallId, record.id)
    for (const sid of sessionIds) registerAlias(sid, record.id)
    nameToWorkerId.set(record.label.toLowerCase(), record.id)
  }

  // Resolve parentId for every worker (with cycle protection).
  const parentByWorkerId = new Map<string, string>()
  for (const worker of workersById.values()) {
    const rawParent =
      (worker.parentRawId ? aliasToWorkerId.get(worker.parentRawId) : undefined) ??
      (worker.parentToolCallId ? aliasToWorkerId.get(worker.parentToolCallId) : undefined)
    parentByWorkerId.set(
      worker.id,
      rawParent && rawParent !== worker.id && workersById.has(rawParent) ? rawParent : SUBAGENT_GRAPH_ROOT_ID
    )
  }
  for (const workerId of workersById.keys()) {
    const visited = new Set<string>([workerId])
    let cursor = parentByWorkerId.get(workerId) ?? SUBAGENT_GRAPH_ROOT_ID
    while (cursor !== SUBAGENT_GRAPH_ROOT_ID) {
      if (visited.has(cursor)) {
        parentByWorkerId.set(workerId, SUBAGENT_GRAPH_ROOT_ID)
        break
      }
      visited.add(cursor)
      cursor = parentByWorkerId.get(cursor) ?? SUBAGENT_GRAPH_ROOT_ID
    }
  }

  const resolveParticipantId = (rawId: string | undefined, rawTitle?: string): string => {
    if (rawId) {
      const aliased = aliasToWorkerId.get(rawId.trim())
      if (aliased) return aliased
    }
    if (rawTitle) {
      const normalized = rawTitle.trim().replace(/^@/, '').toLowerCase()
      if (normalized === 'coordinator') return SUBAGENT_GRAPH_ROOT_ID
      const byName = nameToWorkerId.get(normalized)
      if (byName) return byName
    }
    return SUBAGENT_GRAPH_ROOT_ID
  }

  const labelForNode = (nodeId: string): string => {
    if (nodeId === SUBAGENT_GRAPH_ROOT_ID) return rootLabel
    return workersById.get(nodeId)?.label ?? nodeId
  }

  // Collect inter-agent messages from `subagentMessage` metadata and `subagent_control(message)` fallback.
  const collectedMessages: SubagentGraphMessageItem[] = []
  const seenMessageKeys = new Set<string>()
  let messageSeq = 0

  const addMessage = (senderId: string, recipientId: string, text: string, stableId?: string) => {
    const trimmed = text.trim()
    if (!trimmed || senderId === recipientId) return
    const contentKey = `${senderId}\0${recipientId}\0${trimmed}`
    const idKey = stableId ? `id:${stableId}\0${senderId}\0${recipientId}` : undefined
    if (seenMessageKeys.has(contentKey) || (idKey && seenMessageKeys.has(idKey))) return
    seenMessageKeys.add(contentKey)
    if (idKey) seenMessageKeys.add(idKey)
    collectedMessages.push({
      id: stableId ?? `msg:${++messageSeq}`,
      senderId,
      senderLabel: labelForNode(senderId),
      recipientId,
      recipientLabel: labelForNode(recipientId),
      text: trimmed,
      preview: firstLinePreview(trimmed),
      isPeer: senderId !== SUBAGENT_GRAPH_ROOT_ID && recipientId !== SUBAGENT_GRAPH_ROOT_ID
    })
  }

  for (const part of allParts) {
    if (part.type === 'text') {
      const meta = readCherryMeta(part)?.subagentMessage
      if (!meta) continue
      const senderId = resolveParticipantId(meta.senderSessionId, meta.senderTitle)
      const recipientId = resolveParticipantId(meta.recipientSessionId, meta.recipientTitle)
      addMessage(senderId, recipientId, part.text, meta.messageId)
      continue
    }
    if (!isToolUIPart(part)) continue
    const canonical = readCherryCallMeta(part)?.canonicalTool
    if (canonical?.kind !== 'subagent_control' || canonical.action !== 'message' || !canonical.message) continue
    const parentToolId = getPartParentToolCallId(part)
    const senderId = parentToolId ? resolveParticipantId(parentToolId) : SUBAGENT_GRAPH_ROOT_ID
    const targets = canonical.targetIds?.length
      ? canonical.targetIds.map((id) => resolveParticipantId(id, canonical.targetLabel))
      : canonical.targetLabel
        ? [resolveParticipantId(undefined, canonical.targetLabel)]
        : []
    for (const targetId of targets) {
      addMessage(senderId, targetId, canonical.message, nonEmptyString(part.toolCallId))
    }
  }

  // Compute per-node message counts and message lists.
  const sentCounts = new Map<string, number>()
  const receivedCounts = new Map<string, number>()
  const messagesByNodeId = new Map<string, SubagentGraphMessageItem[]>()
  const appendNodeMessage = (nodeId: string, item: SubagentGraphMessageItem) => {
    const list = messagesByNodeId.get(nodeId)
    if (list) list.push(item)
    else messagesByNodeId.set(nodeId, [item])
  }
  for (const msg of collectedMessages) {
    sentCounts.set(msg.senderId, (sentCounts.get(msg.senderId) ?? 0) + 1)
    receivedCounts.set(msg.recipientId, (receivedCounts.get(msg.recipientId) ?? 0) + 1)
    appendNodeMessage(msg.senderId, msg)
    appendNodeMessage(msg.recipientId, msg)
  }

  // Aggregate overall stats and thread/group summaries (across all workers before filtering).
  let activeCount = 0
  let completedCount = 0
  let stoppedCount = 0
  let errorCount = 0
  const groupMap = new Map<string, { id: string; title: string; total: number; active: number; completed: number }>()
  for (const worker of workersById.values()) {
    if (isActiveStatus(worker.status)) activeCount += 1
    else if (worker.status === 'completed') completedCount += 1
    else if (worker.status === 'stopped') stoppedCount += 1
    else if (worker.status === 'error') errorCount += 1

    if (worker.groupId && worker.groupTitle) {
      const existing = groupMap.get(worker.groupId) ?? {
        id: worker.groupId,
        title: worker.groupTitle,
        total: 0,
        active: 0,
        completed: 0
      }
      existing.total += 1
      if (isActiveStatus(worker.status)) existing.active += 1
      else if (worker.status === 'completed') existing.completed += 1
      groupMap.set(worker.groupId, existing)
    }
  }

  const stats: SubagentGraphStats = {
    total: workersById.size,
    active: activeCount,
    completed: completedCount,
    stopped: stoppedCount,
    error: errorCount,
    messages: collectedMessages.length
  }

  // Determine visible workers (preserve ancestors of visible workers so the hierarchy stays connected).
  const visibleWorkerIds = new Set<string>()
  for (const worker of workersById.values()) {
    if (!matchesFilter(worker.status, filter)) continue
    let cursor: string | undefined = worker.id
    while (cursor && cursor !== SUBAGENT_GRAPH_ROOT_ID) {
      visibleWorkerIds.add(cursor)
      cursor = parentByWorkerId.get(cursor)
    }
  }

  const groupOrder = new Map<string, number>()
  let gIdx = 0
  for (const groupId of groupMap.keys()) groupOrder.set(groupId, gIdx++)

  const sortedVisibleWorkers = [...visibleWorkerIds]
    .map((id) => workersById.get(id)!)
    .sort((a, b) => {
      const ga = a.groupId ? (groupOrder.get(a.groupId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER
      const gb = b.groupId ? (groupOrder.get(b.groupId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER
      if (ga !== gb) return ga - gb
      return a.order - b.order
    })

  // Build Dagre layout using spawn hierarchy as the structural backbone.
  const dagreGraph = new graphlib.Graph()
  dagreGraph.setDefaultEdgeLabel(() => ({}))
  dagreGraph.setGraph({
    rankdir: 'TB',
    nodesep: 56,
    ranksep: 92,
    edgesep: 28,
    marginx: 32,
    marginy: 32
  })

  dagreGraph.setNode(SUBAGENT_GRAPH_ROOT_ID, {
    width: SUBAGENT_GRAPH_ROOT_SIZE.width,
    height: SUBAGENT_GRAPH_ROOT_SIZE.height
  })
  for (const worker of sortedVisibleWorkers) {
    dagreGraph.setNode(worker.id, {
      width: SUBAGENT_GRAPH_NODE_SIZE.width,
      height: SUBAGENT_GRAPH_NODE_SIZE.height
    })
  }
  for (const worker of sortedVisibleWorkers) {
    const parentId = parentByWorkerId.get(worker.id) ?? SUBAGENT_GRAPH_ROOT_ID
    const effectiveParent =
      parentId === SUBAGENT_GRAPH_ROOT_ID || visibleWorkerIds.has(parentId) ? parentId : SUBAGENT_GRAPH_ROOT_ID
    dagreGraph.setEdge(effectiveParent, worker.id)
  }

  layout(dagreGraph)

  const positionOf = (id: string, width: number, height: number) => {
    const pos = dagreGraph.node(id)
    if (!pos) return { x: 0, y: 0 }
    return { x: Math.round(pos.x - width / 2), y: Math.round(pos.y - height / 2) }
  }

  const rootStatus: SubagentGraphNodeStatus =
    activeCount > 0 ? 'in_progress' : errorCount > 0 && completedCount === 0 ? 'error' : 'completed'

  const nodes: SubagentGraphNodeModel[] = [
    {
      id: SUBAGENT_GRAPH_ROOT_ID,
      type: SUBAGENT_GRAPH_NODE_TYPE,
      position: positionOf(SUBAGENT_GRAPH_ROOT_ID, SUBAGENT_GRAPH_ROOT_SIZE.width, SUBAGENT_GRAPH_ROOT_SIZE.height),
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      width: SUBAGENT_GRAPH_ROOT_SIZE.width,
      height: SUBAGENT_GRAPH_ROOT_SIZE.height,
      data: {
        nodeId: SUBAGENT_GRAPH_ROOT_ID,
        isRoot: true,
        label: rootLabel,
        status: rootStatus,
        sentCount: sentCounts.get(SUBAGENT_GRAPH_ROOT_ID) ?? 0,
        receivedCount: receivedCounts.get(SUBAGENT_GRAPH_ROOT_ID) ?? 0,
        totalWorkers: stats.total,
        activeWorkers: stats.active,
        completedWorkers: stats.completed
      }
    }
  ]

  for (const worker of sortedVisibleWorkers) {
    const normalizedCwd = normalizeWorkspaceCwd(worker.cwd)
    const sentMessages = (messagesByNodeId.get(worker.id) ?? []).filter((msg) => msg.senderId === worker.id)
    const rawFallbackSummary =
      worker.summary ??
      (worker.status === 'completed' && (!worker.activeText || worker.activeText === 'swarm_wait')
        ? sentMessages.at(-1)?.preview
        : undefined)
    const cleanedSummary = cleanCardPreview(rawFallbackSummary)
    nodes.push({
      id: worker.id,
      type: SUBAGENT_GRAPH_NODE_TYPE,
      position: positionOf(worker.id, SUBAGENT_GRAPH_NODE_SIZE.width, SUBAGENT_GRAPH_NODE_SIZE.height),
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      width: SUBAGENT_GRAPH_NODE_SIZE.width,
      height: SUBAGENT_GRAPH_NODE_SIZE.height,
      data: {
        nodeId: worker.id,
        isRoot: false,
        label: worker.label,
        status: worker.status,
        subagentType: worker.subagentType,
        model: worker.model,
        cwd: normalizedCwd,
        shortCwd: shortenPath(normalizedCwd),
        groupId: worker.groupId,
        groupTitle: worker.groupTitle,
        activeText: worker.activeText,
        summary: cleanedSummary,
        toolCallId: worker.toolCallId,
        agentId: worker.agentId,
        role: worker.role,
        usage: worker.usage,
        sentCount: sentCounts.get(worker.id) ?? 0,
        receivedCount: receivedCounts.get(worker.id) ?? 0
      }
    })
  }

  // Compute non-interactive backdrop group frames for visible workers sharing a plan.json thread.
  const groupBounds = new Map<
    string,
    { minX: number; minY: number; maxX: number; maxY: number; title: string; count: number }
  >()
  for (const node of nodes) {
    if (node.data.isRoot || !node.data.groupId || !node.data.groupTitle) continue
    const minX = node.position.x
    const minY = node.position.y
    const maxX = node.position.x + SUBAGENT_GRAPH_NODE_SIZE.width
    const maxY = node.position.y + SUBAGENT_GRAPH_NODE_SIZE.height
    const existing = groupBounds.get(node.data.groupId)
    if (existing) {
      existing.minX = Math.min(existing.minX, minX)
      existing.minY = Math.min(existing.minY, minY)
      existing.maxX = Math.max(existing.maxX, maxX)
      existing.maxY = Math.max(existing.maxY, maxY)
      existing.count += 1
    } else {
      groupBounds.set(node.data.groupId, {
        minX,
        minY,
        maxX,
        maxY,
        title: node.data.groupTitle,
        count: 1
      })
    }
  }
  const groupNodes: SubagentGraphGroupNodeModel[] = []
  for (const [groupId, bounds] of groupBounds) {
    const summary = groupMap.get(groupId)
    const padX = 16
    const padTop = 36
    const padBottom = 16
    const width = Math.round(bounds.maxX - bounds.minX + padX * 2)
    const height = Math.round(bounds.maxY - bounds.minY + padTop + padBottom)
    groupNodes.push({
      id: `group:${groupId}`,
      type: SUBAGENT_GRAPH_GROUP_NODE_TYPE,
      position: { x: Math.round(bounds.minX - padX), y: Math.round(bounds.minY - padTop) },
      width,
      height,
      selectable: false,
      draggable: false,
      focusable: false,
      zIndex: -1,
      style: { width, height, pointerEvents: 'none' },
      data: {
        groupId,
        title: bounds.title,
        total: summary?.total ?? bounds.count,
        active: summary?.active ?? 0,
        completed: summary?.completed ?? 0,
        width,
        height
      }
    })
  }

  // Group visible messages by directed pair (sender -> recipient).
  const isNodeVisible = (id: string) => id === SUBAGENT_GRAPH_ROOT_ID || visibleWorkerIds.has(id)
  const messagesByPair = new Map<string, SubagentGraphMessageItem[]>()
  for (const msg of collectedMessages) {
    if (!isNodeVisible(msg.senderId) || !isNodeVisible(msg.recipientId)) continue
    const pairKey = `${msg.senderId}→${msg.recipientId}`
    const list = messagesByPair.get(pairKey)
    if (list) list.push(msg)
    else messagesByPair.set(pairKey, [msg])
  }

  const nodeCenterById = new Map<string, { x: number; y: number }>()
  for (const node of nodes) {
    const size = node.data.isRoot ? SUBAGENT_GRAPH_ROOT_SIZE : SUBAGENT_GRAPH_NODE_SIZE
    nodeCenterById.set(node.id, {
      x: node.position.x + size.width / 2,
      y: node.position.y + size.height / 2
    })
  }

  const resolveMessageHandles = (
    sourceId: string,
    targetId: string
  ): { sourceHandle: string; targetHandle: string } => {
    const src = nodeCenterById.get(sourceId)
    const dst = nodeCenterById.get(targetId)
    if (!src || !dst) return { sourceHandle: 'source-bottom', targetHandle: 'target-top' }
    if (Math.abs(src.y - dst.y) < 48) {
      return src.x > dst.x
        ? { sourceHandle: 'source-left', targetHandle: 'target-right' }
        : { sourceHandle: 'source-right', targetHandle: 'target-left' }
    }
    if (src.y > dst.y) {
      return src.x < dst.x
        ? { sourceHandle: 'source-top', targetHandle: 'target-left' }
        : { sourceHandle: 'source-top', targetHandle: 'target-right' }
    }
    return { sourceHandle: 'source-bottom', targetHandle: 'target-top' }
  }

  const edges: SubagentGraphEdgeModel[] = []
  const spawnPairKeys = new Set<string>()

  for (const worker of sortedVisibleWorkers) {
    const parentId = parentByWorkerId.get(worker.id) ?? SUBAGENT_GRAPH_ROOT_ID
    const effectiveParent = isNodeVisible(parentId) ? parentId : SUBAGENT_GRAPH_ROOT_ID
    const pairKey = `${effectiveParent}→${worker.id}`
    spawnPairKeys.add(pairKey)
    const directMessages = messagesByPair.get(pairKey)
    const active = isActiveStatus(worker.status)
    edges.push({
      id: `spawn:${effectiveParent}:${worker.id}`,
      source: effectiveParent,
      target: worker.id,
      sourceHandle: 'source-bottom',
      targetHandle: 'target-top',
      type: 'smoothstep',
      // Keep edges static to avoid xyflow's non-compositable stroke-dashoffset SVG redraw (#20874).
      animated: false,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 12,
        height: 12,
        color: active ? 'var(--primary)' : 'var(--border-strong)'
      },
      data: {
        kind: 'spawn',
        ...(active && { active: true }),
        ...(directMessages?.length && {
          count: directMessages.length,
          latestPreview: directMessages.at(-1)?.preview,
          messages: directMessages
        })
      }
    })
  }

  for (const [pairKey, pairMessages] of messagesByPair) {
    if (spawnPairKeys.has(pairKey)) continue
    const first = pairMessages[0]
    if (!first) continue
    const isPeer = first.isPeer
    const handles = resolveMessageHandles(first.senderId, first.recipientId)
    edges.push({
      id: `msg:${first.senderId}:${first.recipientId}`,
      source: first.senderId,
      target: first.recipientId,
      sourceHandle: handles.sourceHandle,
      targetHandle: handles.targetHandle,
      type: 'default',
      label: String(pairMessages.length),
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 11,
        height: 11,
        color: isPeer ? 'var(--info)' : 'var(--muted-foreground)'
      },
      data: {
        kind: 'message',
        isPeer,
        count: pairMessages.length,
        latestPreview: pairMessages.at(-1)?.preview,
        messages: pairMessages
      }
    })
  }

  return {
    nodes,
    groupNodes,
    edges,
    groups: [...groupMap.values()],
    stats,
    allMessages: collectedMessages,
    messagesByNodeId
  }
}
