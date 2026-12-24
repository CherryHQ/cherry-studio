import {
  buildResourceListGroupDropAnchor,
  buildResourceListItemDropAnchor,
  compareResourceOrderKey,
  compareResourceRecency,
  composeResourceListGroupResolvers,
  createPinnedGroupResolver,
  createTimeGroupResolver,
  getResourceTimeBucket,
  moveResourceListStringGroupAfterDrop,
  type ResourceListGroup,
  type ResourceListGroupReorderPayload,
  type ResourceListGroupResolver,
  type ResourceListItemReorderPayload,
  type ResourceListTimeBucket,
  withResourceListGroupIdPrefix
} from '@renderer/utils/chat/resourceListBase'
import type { AgentBackgroundActivity } from '@shared/ai/agentSessionBackgroundTasks'
import type { TopicStatusSnapshotEntry } from '@shared/ai/transport'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type {
  AgentSessionDisplayMode as PreferenceAgentSessionDisplayMode,
  AgentSessionFilter
} from '@shared/data/preference/preferenceTypes'
import type { ConversationListSort } from '@shared/data/types/conversationList'

import { compareConversationListItems } from './conversationListSort'

export type AgentSessionDisplayMode = PreferenceAgentSessionDisplayMode
export type AgentSessionStatusBucket = 'needs-you' | 'active' | 'idle' | 'done'

export type SessionStatusStreamState = {
  readonly isAwaitingApproval: boolean
  readonly isPending: boolean
  readonly isStreaming?: boolean
  readonly status: TopicStatusSnapshotEntry['status'] | undefined
  readonly background?: AgentBackgroundActivity
}

export type SessionDisplayAgent = {
  type?: string
  id: string
  name: string
}

export type SessionDisplayGroupLabels = {
  pinned: string
  time: Record<ResourceListTimeBucket, string>
  agent: {
    unknown: string
    local?: string
  }
  workdir: {
    none: string
  }
  status?: Record<AgentSessionStatusBucket, string>
}

export type SessionDisplayGroupOptions = {
  agentById?: ReadonlyMap<string, SessionDisplayAgent>
  customGroupById?: ReadonlyMap<string, { id: string; name: string }>
  labels: SessionDisplayGroupLabels
  mode: AgentSessionDisplayMode
  now?: Parameters<typeof getResourceTimeBucket>[1]
  pinnedAsSection?: boolean
  streamStateBySessionId?: ReadonlyMap<string, SessionStatusStreamState>
  workdirDisplay?: SessionWorkdirDisplayMaps
}

export type SessionDisplaySortOptions = {
  sort?: ConversationListSort
  sortLocale?: string
  agentRankById?: ReadonlyMap<string, number>
  customGroupRankById?: ReadonlyMap<string, number>
  mode: AgentSessionDisplayMode
  now?: Parameters<typeof getResourceTimeBucket>[1]
  streamStateBySessionId?: ReadonlyMap<string, SessionStatusStreamState>
  workdirDisplay?: Pick<SessionWorkdirDisplayMaps, 'groupIdByPath' | 'groupIdByWorkspaceId' | 'rankByGroupId'>
}

export type SessionListItem = AgentSessionEntity & {
  pinned?: boolean
}

type SessionWorkdirSource = Pick<AgentSessionEntity, 'workspace' | 'workspaceId'>
type WorkspaceDisplaySource = Pick<AgentWorkspaceEntity, 'id' | 'name' | 'path' | 'type' | 'icon'>

export type SessionWorkdirDisplayMaps = {
  groupIdByPath: ReadonlyMap<string, string>
  groupIdByWorkspaceId: ReadonlyMap<string, string>
  iconByGroupId: ReadonlyMap<string, string | null>
  labelByGroupId: ReadonlyMap<string, string>
  pathByGroupId: ReadonlyMap<string, string>
  rankByGroupId: ReadonlyMap<string, number>
  workspaceIdByGroupId: ReadonlyMap<string, string>
}

const SESSION_TIME_BUCKET_RANK: Record<ResourceListTimeBucket, number> = {
  today: 1,
  yesterday: 2,
  'this-week': 3,
  earlier: 4
}

const SESSION_STATUS_BUCKET_RANK: Record<AgentSessionStatusBucket, number> = {
  'needs-you': 1,
  active: 2,
  idle: 3,
  done: 4
}

export const SESSION_PINNED_GROUP_ID = 'session:pinned'
export const SESSION_PINNED_SECTION_ID = 'session:section:pinned'
export const SESSION_CUSTOM_SECTION_ID = 'session:section:custom'
export const SESSION_AGENT_SECTION_ID = 'session:section:agent'
export const SESSION_WORKDIR_SECTION_ID = 'session:section:workdir'
export const SESSION_NO_PROJECT_GROUP_ID = 'session:no-project'
export const SESSION_NO_PROJECT_SECTION_ID = 'session:section:no-project'
export const SESSION_UNKNOWN_AGENT_GROUP_ID = 'session:agent:unknown'
export const SESSION_NO_WORKDIR_GROUP_ID = 'session:workdir:none'
export const SESSION_STATUS_NEEDS_YOU_GROUP_ID = 'session:status:needs-you'
export const SESSION_STATUS_ACTIVE_GROUP_ID = 'session:status:active'
export const SESSION_STATUS_DONE_GROUP_ID = 'session:status:done'

const SESSION_STATUS_GROUP_IDS: Record<AgentSessionStatusBucket, string> = {
  'needs-you': SESSION_STATUS_NEEDS_YOU_GROUP_ID,
  active: SESSION_STATUS_ACTIVE_GROUP_ID,
  idle: 'session:status:idle',
  done: SESSION_STATUS_DONE_GROUP_ID
}

/**
 * Classifies a session into Needs you / Active / Idle / Done.
 * Approval beats live execution; live execution beats explicit completion so a running session
 * never hides inside Done; explicit completion beats historical errors so users can dismiss them.
 */
export function resolveAgentSessionStatusBucket(
  session: Pick<AgentSessionEntity, 'completedAt'>,
  streamState?: SessionStatusStreamState
): AgentSessionStatusBucket {
  if (streamState?.isAwaitingApproval || streamState?.background === 'attention') return 'needs-you'
  const isLiveStream = streamState?.isStreaming ?? Boolean(streamState?.isPending && !streamState?.isAwaitingApproval)
  if (isLiveStream || streamState?.background === 'working') return 'active'
  if (session.completedAt != null) return 'done'
  if (streamState?.status === 'error') return 'needs-you'
  return 'idle'
}

const SESSION_CUSTOM_GROUP_ID_PREFIX = 'session:custom:'
const SESSION_AGENT_GROUP_ID_PREFIX = 'session:agent:'
const SESSION_WORKSPACE_GROUP_ID_PREFIX = 'session:workspace:'
const SESSION_WORKDIR_GROUP_ID_PREFIX = 'session:workdir:'
const NO_PROJECT_GROUP_RANK = Number.MAX_SAFE_INTEGER
const UNKNOWN_GROUP_RANK = Number.MAX_SAFE_INTEGER - 1

export function getSessionCustomGroupId(groupId: string): string {
  return `${SESSION_CUSTOM_GROUP_ID_PREFIX}${groupId}`
}

export function getCustomGroupIdFromSessionGroupId(groupId: string): string | undefined {
  if (!groupId.startsWith(SESSION_CUSTOM_GROUP_ID_PREFIX)) return undefined
  const customGroupId = groupId.slice(SESSION_CUSTOM_GROUP_ID_PREFIX.length)
  return customGroupId || undefined
}

export function isSessionCustomGroupId(groupId: string): boolean {
  return getCustomGroupIdFromSessionGroupId(groupId) !== undefined
}

function withSessionGroupIdPrefix<T>(resolver: ResourceListGroupResolver<T>): ResourceListGroupResolver<T> {
  return withResourceListGroupIdPrefix('session:', resolver)
}

export function getSessionAgentGroupId(agentId: string) {
  return `${SESSION_AGENT_GROUP_ID_PREFIX}${agentId}`
}

export function getAgentIdFromSessionGroupId(groupId: string): string | undefined {
  if (groupId === SESSION_UNKNOWN_AGENT_GROUP_ID || !groupId.startsWith(SESSION_AGENT_GROUP_ID_PREFIX)) return undefined
  return groupId.slice(SESSION_AGENT_GROUP_ID_PREFIX.length)
}

export function getWorkdirPathFromSessionGroupId(groupId: string): string | undefined {
  if (groupId === SESSION_NO_WORKDIR_GROUP_ID || !groupId.startsWith(SESSION_WORKDIR_GROUP_ID_PREFIX)) return undefined
  return decodeURIComponent(groupId.slice(SESSION_WORKDIR_GROUP_ID_PREFIX.length))
}

export function getWorkspaceSessionGroupId(workspaceId: string): string {
  return `${SESSION_WORKSPACE_GROUP_ID_PREFIX}${encodeURIComponent(workspaceId)}`
}

export function getFallbackWorkdirSessionGroupId(path: string): string {
  return `${SESSION_WORKDIR_GROUP_ID_PREFIX}${encodeURIComponent(path)}`
}

export function normalizeSessionWorkdirPath(path: string | null | undefined): string | null {
  const trimmed = path?.trim()
  if (!trimmed) return null
  return trimmed.replace(/[\\/]+$/, '') || trimmed
}

export function isSystemWorkspaceSession(session: SessionWorkdirSource): boolean {
  return session.workspace?.type === 'system'
}

export function getPrimarySessionWorkdir(session: SessionWorkdirSource): string | null {
  if (isSystemWorkspaceSession(session)) return null
  return normalizeSessionWorkdirPath(session.workspace?.path)
}

function getPathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter(Boolean)
}

export function getSessionWorkdirFallbackLabel(path: string): string {
  const segments = getPathSegments(path)
  return segments.at(-1) ?? path
}

function getKnownSessionWorkspaceGroupId(
  session: SessionWorkdirSource,
  groupIdByWorkspaceId: ReadonlyMap<string, string>,
  groupIdByPath: ReadonlyMap<string, string>
) {
  if (session.workspaceId) {
    const groupId = groupIdByWorkspaceId.get(session.workspaceId)
    if (groupId) return groupId
  }

  const path = getPrimarySessionWorkdir(session)
  return path ? groupIdByPath.get(path) : undefined
}

export function getSessionWorkdirGroupId(
  session: SessionWorkdirSource,
  display?: Pick<SessionWorkdirDisplayMaps, 'groupIdByPath' | 'groupIdByWorkspaceId'>
): string {
  const knownGroupId = display
    ? getKnownSessionWorkspaceGroupId(session, display.groupIdByWorkspaceId, display.groupIdByPath)
    : undefined
  if (knownGroupId) return knownGroupId

  const path = getPrimarySessionWorkdir(session)
  return path ? getFallbackWorkdirSessionGroupId(path) : SESSION_NO_WORKDIR_GROUP_ID
}

function getUniqueSessionFallbackWorkdirPaths(
  sessions: readonly SessionWorkdirSource[],
  groupIdByWorkspaceId: ReadonlyMap<string, string>,
  groupIdByPath: ReadonlyMap<string, string>
) {
  return Array.from(
    new Set(
      sessions
        .filter((session) => !getKnownSessionWorkspaceGroupId(session, groupIdByWorkspaceId, groupIdByPath))
        .map(getPrimarySessionWorkdir)
        .filter((path): path is string => typeof path === 'string')
    )
  )
}

function createFallbackWorkdirLabelEntries(paths: readonly string[]) {
  const basenameCounts = new Map<string, number>()

  for (const path of paths) {
    const basename = getSessionWorkdirFallbackLabel(path)
    basenameCounts.set(basename, (basenameCounts.get(basename) ?? 0) + 1)
  }

  return paths.map((path) => {
    const segments = getPathSegments(path)
    const basename = segments.at(-1) ?? path
    if ((basenameCounts.get(basename) ?? 0) <= 1) {
      return [path, basename] as const
    }

    const parent = segments.at(-2)
    return [path, parent ? `${parent}/${basename}` : path] as const
  })
}

export function createSessionWorkdirDisplayMaps(
  sessions: readonly SessionWorkdirSource[],
  workspaces: readonly WorkspaceDisplaySource[] = []
): SessionWorkdirDisplayMaps {
  const groupIdByPath = new Map<string, string>()
  const groupIdByWorkspaceId = new Map<string, string>()
  const iconByGroupId = new Map<string, string | null>()
  const labelByGroupId = new Map<string, string>()
  const pathByGroupId = new Map<string, string>()
  const rankByGroupId = new Map<string, number>()
  const workspaceIdByGroupId = new Map<string, string>()
  for (const workspace of workspaces) {
    if (workspace.type === 'system') continue
    const path = normalizeSessionWorkdirPath(workspace.path)
    if (!path || groupIdByWorkspaceId.has(workspace.id)) continue

    const groupId = getWorkspaceSessionGroupId(workspace.id)

    groupIdByWorkspaceId.set(workspace.id, groupId)
    if (!groupIdByPath.has(path)) {
      groupIdByPath.set(path, groupId)
    }
    iconByGroupId.set(groupId, workspace.icon ?? null)
    labelByGroupId.set(groupId, workspace.name.trim() || getSessionWorkdirFallbackLabel(path))
    pathByGroupId.set(groupId, path)
    workspaceIdByGroupId.set(groupId, workspace.id)
    rankByGroupId.set(groupId, rankByGroupId.size)
  }

  for (const [path, label] of createFallbackWorkdirLabelEntries(
    getUniqueSessionFallbackWorkdirPaths(sessions, groupIdByWorkspaceId, groupIdByPath)
  )) {
    const groupId = getFallbackWorkdirSessionGroupId(path)
    if (labelByGroupId.has(groupId)) continue

    groupIdByPath.set(path, groupId)
    labelByGroupId.set(groupId, label)
    pathByGroupId.set(groupId, path)
    rankByGroupId.set(groupId, rankByGroupId.size)
  }

  return {
    groupIdByPath,
    groupIdByWorkspaceId,
    iconByGroupId,
    labelByGroupId,
    pathByGroupId,
    rankByGroupId,
    workspaceIdByGroupId
  }
}

export function createSessionWorkdirLabelMap(
  sessions: readonly SessionWorkdirSource[],
  workspaces: readonly WorkspaceDisplaySource[] = []
) {
  return createSessionWorkdirDisplayMaps(sessions, workspaces).labelByGroupId
}

export function createSessionDisplayGroupResolver<T extends SessionListItem>({
  agentById,
  customGroupById,
  labels,
  mode,
  now,
  pinnedAsSection = false,
  streamStateBySessionId,
  workdirDisplay
}: SessionDisplayGroupOptions): ResourceListGroupResolver<T> {
  const pinnedGroupLabel = mode === 'time' || mode === 'status' || !pinnedAsSection ? labels.pinned : ''
  const pinnedResolver = createPinnedGroupResolver<T>({
    isPinned: (session) => session.pinned === true,
    group: {
      id: SESSION_PINNED_GROUP_ID,
      label: pinnedGroupLabel
    } satisfies ResourceListGroup
  })
  const customGroupResolver: ResourceListGroupResolver<T> = (session) => {
    if (!session.groupId) return null
    const group = customGroupById?.get(session.groupId)
    return group ? { id: getSessionCustomGroupId(group.id), label: group.name } : null
  }

  if (mode === 'status') {
    const statusLabels = labels.status ?? {
      'needs-you': 'Needs you',
      active: 'Active',
      idle: 'Idle',
      done: 'Done'
    }
    return composeResourceListGroupResolvers(pinnedResolver, customGroupResolver, (session) => {
      const bucket = resolveAgentSessionStatusBucket(session, streamStateBySessionId?.get(session.id))
      return {
        id: SESSION_STATUS_GROUP_IDS[bucket],
        label: statusLabels[bucket]
      }
    })
  }

  if (mode === 'time') {
    return composeResourceListGroupResolvers(
      pinnedResolver,
      customGroupResolver,
      withSessionGroupIdPrefix(
        createTimeGroupResolver<T>({
          getTimestamp: (session) => session.lastActivityAt,
          labels: labels.time,
          now
        })
      )
    )
  }

  if (mode === 'agent') {
    return composeResourceListGroupResolvers(
      pinnedResolver,
      customGroupResolver,
      withSessionGroupIdPrefix((session) => {
        const agentId = session.agentId
        if (!agentId) {
          return { id: 'agent:unknown', label: labels.agent.unknown }
        }

        const agent = agentById?.get(agentId)
        return agent
          ? {
              id: `agent:${agent.id}`,
              label: agent.type === 'local' && labels.agent.local ? `${agent.name} · ${labels.agent.local}` : agent.name
            }
          : { id: 'agent:unknown', label: labels.agent.unknown }
      })
    )
  }

  return composeResourceListGroupResolvers(pinnedResolver, customGroupResolver, (session) => {
    if (isSystemWorkspaceSession(session)) {
      return { id: SESSION_NO_PROJECT_GROUP_ID, label: '' }
    }

    const groupId = getSessionWorkdirGroupId(session, workdirDisplay)
    if (groupId === SESSION_NO_WORKDIR_GROUP_ID) {
      return { id: SESSION_NO_WORKDIR_GROUP_ID, label: labels.workdir.none }
    }

    const path = getPrimarySessionWorkdir(session)
    return {
      id: groupId,
      label: workdirDisplay?.labelByGroupId.get(groupId) ?? (path ? getSessionWorkdirFallbackLabel(path) : groupId)
    }
  })
}

function getWorkdirGroupRank(
  session: SessionWorkdirSource,
  workdirDisplay?: Pick<SessionWorkdirDisplayMaps, 'groupIdByPath' | 'groupIdByWorkspaceId' | 'rankByGroupId'>
) {
  if (isSystemWorkspaceSession(session)) return NO_PROJECT_GROUP_RANK

  const groupId = getSessionWorkdirGroupId(session, workdirDisplay)
  if (groupId === SESSION_NO_WORKDIR_GROUP_ID) return UNKNOWN_GROUP_RANK
  return workdirDisplay?.rankByGroupId.get(groupId) ?? UNKNOWN_GROUP_RANK
}

function getAgentGroupRank(session: Pick<AgentSessionEntity, 'agentId'>, agentRankById?: ReadonlyMap<string, number>) {
  if (!session.agentId) return UNKNOWN_GROUP_RANK
  return agentRankById?.get(session.agentId) ?? UNKNOWN_GROUP_RANK
}

export function sortSessionsForDisplayGroups<T extends SessionListItem>(
  sessions: readonly T[],
  options: SessionDisplaySortOptions
): T[] {
  const isPinned = (session: T) => session.pinned === true
  const compare = options.sort ? compareConversationListItems<T>(options.sort, options.sortLocale) : undefined
  const customGroupCount = options.customGroupRankById?.size ?? 0
  const getCustomGroupRank = (session: T) =>
    session.groupId ? options.customGroupRankById?.get(session.groupId) : undefined

  const offsetRank = (displayRank: number) =>
    displayRank >= UNKNOWN_GROUP_RANK ? displayRank : displayRank + 1 + customGroupCount

  return sessions
    .map((session, index) => {
      if (isPinned(session)) return { session, index, rank: 0, inCustomGroup: false }
      const customRank = getCustomGroupRank(session)
      if (customRank !== undefined) {
        return { session, index, rank: 1 + customRank, inCustomGroup: true }
      }

      if (options.mode === 'status') {
        const bucket = resolveAgentSessionStatusBucket(session, options.streamStateBySessionId?.get(session.id))
        return {
          session,
          index,
          rank: 1 + customGroupCount + SESSION_STATUS_BUCKET_RANK[bucket],
          inCustomGroup: false
        }
      }

      if (options.mode === 'time') {
        return {
          session,
          index,
          rank:
            1 + customGroupCount + SESSION_TIME_BUCKET_RANK[getResourceTimeBucket(session.lastActivityAt, options.now)],
          inCustomGroup: false
        }
      }

      if (options.mode === 'agent') {
        return {
          session,
          index,
          rank: offsetRank(getAgentGroupRank(session, options.agentRankById)),
          inCustomGroup: false
        }
      }

      const displayRank = isSystemWorkspaceSession(session)
        ? NO_PROJECT_GROUP_RANK
        : getWorkdirGroupRank(session, options.workdirDisplay)
      return {
        session,
        index,
        rank: offsetRank(displayRank),
        inCustomGroup: false
      }
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank
      if (a.session.pinned && b.session.pinned) return a.index - b.index
      if (a.inCustomGroup) {
        return compareResourceOrderKey(a.session.orderKey, b.session.orderKey) || a.index - b.index
      }
      const withinDelta = compare
        ? compare(a.session, b.session)
        : options.mode === 'time' || options.mode === 'status'
          ? compareResourceRecency<T>((session) => session.lastActivityAt)(a.session, b.session)
          : compareResourceOrderKey(a.session.orderKey, b.session.orderKey)
      return withinDelta || a.index - b.index
    })
    .map(({ session }) => session)
}

export function hasSessionStatusFilter(hidden: readonly AgentSessionFilter[] = []) {
  return hidden.some((key) => key === 'active' || key === 'idle' || key === 'needs-you' || key === 'done')
}

export function filterSessionList<T extends SessionListItem>(
  items: readonly T[],
  hidden: readonly AgentSessionFilter[] = [],
  streamStates?: ReadonlyMap<string, SessionStatusStreamState>
): readonly T[] {
  if (!hidden.length) return items
  return items.filter((session) => {
    const source = session.linkedSource ?? (session.importMetadata ? 'imported' : 'ordinary')
    return (
      !hidden.includes(source) &&
      !hidden.includes(session.workspace.type) &&
      !hidden.includes(resolveAgentSessionStatusBucket(session, streamStates?.get(session.id)))
    )
  })
}

export type SessionListViewOptions = {
  hiddenFilters?: readonly AgentSessionFilter[]
  sort?: ConversationListSort
  sortLocale?: string
  agentById: ReadonlyMap<string, SessionDisplayAgent>
  agentRankById: ReadonlyMap<string, number>
  customGroups?: readonly { id: string; name: string }[]
  labels: SessionDisplayGroupLabels
  mode: AgentSessionDisplayMode
  now: SessionDisplaySortOptions['now']
  streamStateBySessionId?: ReadonlyMap<string, SessionStatusStreamState>
  /** `undefined` lists every agent; `null` lists nothing until an agent is chosen. */
  visibleAgentId: string | null | undefined
  workspaces: readonly WorkspaceDisplaySource[]
}

export type SessionOptimisticMove =
  | ResourceListItemReorderPayload
  | {
      payload: ResourceListItemReorderPayload
      targetCustomGroupId?: string | null
    }

/** Builds the list as displayed, so rendering and event handlers cannot disagree on order. */
export function deriveSessionListView<T extends SessionListItem>(
  items: readonly T[],
  {
    agentById,
    agentRankById,
    customGroups = [],
    hiddenFilters = [],
    labels,
    mode,
    now,
    sort,
    sortLocale,
    streamStateBySessionId,
    visibleAgentId,
    workspaces
  }: SessionListViewOptions,
  optimisticMove?: SessionOptimisticMove | null
) {
  const customGroupById = new Map(customGroups.map((group) => [group.id, group] as const))
  const customGroupRankById = new Map(customGroups.map((group, index) => [group.id, index] as const))
  const matching = filterSessionList(items, hiddenFilters, streamStateBySessionId)
  const workdirDisplay = createSessionWorkdirDisplayMaps(matching, workspaces)
  const sorted = sortSessionsForDisplayGroups(matching, {
    agentRankById,
    customGroupRankById,
    mode,
    now,
    sort,
    sortLocale,
    streamStateBySessionId,
    workdirDisplay
  })
  const provisionalVisibleItems =
    visibleAgentId === undefined
      ? sorted
      : visibleAgentId
        ? sorted.filter((session) => session.agentId === visibleAgentId)
        : []
  const hasAgentSection =
    mode === 'agent' && (agentById.size > 0 || provisionalVisibleItems.some((session) => !session.pinned))
  const groupBy = createSessionDisplayGroupResolver<T>({
    agentById,
    customGroupById,
    labels,
    mode,
    now,
    pinnedAsSection: mode !== 'time' && mode !== 'status' && (mode !== 'agent' || hasAgentSection),
    streamStateBySessionId,
    workdirDisplay
  })
  const ordered = optimisticMove
    ? 'payload' in optimisticMove
      ? applyOptimisticSessionDisplayMove(sorted, optimisticMove.payload, optimisticMove.targetCustomGroupId, groupBy)
      : applyOptimisticSessionDisplayMove(sorted, optimisticMove, undefined, groupBy)
    : sorted
  const visibleItems =
    visibleAgentId === undefined
      ? ordered
      : visibleAgentId
        ? ordered.filter((session) => session.agentId === visibleAgentId)
        : []

  return { groupBy, items: visibleItems, workdirDisplay }
}

export function normalizeSessionDropPayload(payload: ResourceListItemReorderPayload): ResourceListItemReorderPayload {
  return payload
}

export function buildSessionDropAnchor(payload: ResourceListItemReorderPayload): OrderRequest {
  return buildResourceListItemDropAnchor(payload)
}

export function buildSessionWorkdirGroupDropAnchor(
  payload: ResourceListGroupReorderPayload,
  overWorkspaceId: string
): OrderRequest {
  return buildResourceListGroupDropAnchor(payload, overWorkspaceId)
}

export function buildSessionAgentGroupDropAnchor(
  payload: ResourceListGroupReorderPayload,
  overAgentId: string
): OrderRequest {
  return buildResourceListGroupDropAnchor(payload, overAgentId)
}

export function canDropSessionItemInDisplayGroup({
  mode,
  manualOrder = false,
  sourceGroupId,
  targetGroupId
}: {
  mode: AgentSessionDisplayMode
  manualOrder?: boolean
  sourceGroupId: string
  targetGroupId: string
}) {
  // Crossing the pinned boundary stays disallowed so pin/unpin remains explicit.
  if (sourceGroupId === SESSION_PINNED_GROUP_ID || targetGroupId === SESSION_PINNED_GROUP_ID) {
    return sourceGroupId === targetGroupId
  }
  if (isSessionCustomGroupId(sourceGroupId) || isSessionCustomGroupId(targetGroupId)) {
    return true
  }
  return (manualOrder || (mode !== 'time' && mode !== 'status')) && sourceGroupId === targetGroupId
}

export function applyOptimisticSessionDisplayMove<T extends SessionListItem>(
  sessions: readonly T[],
  payload: ResourceListItemReorderPayload,
  targetCustomGroupId?: string | null,
  groupBy?: ResourceListGroupResolver<T>
): T[] {
  const activeIndex = sessions.findIndex((session) => session.id === payload.activeId)
  if (activeIndex < 0) return [...sessions]

  const activeSession = sessions[activeIndex]
  const movedSession =
    targetCustomGroupId === undefined || (activeSession.groupId ?? null) === targetCustomGroupId
      ? activeSession
      : ({
          ...activeSession,
          groupId: targetCustomGroupId
        } as T)

  const next = sessions.filter((session) => session.id !== payload.activeId)
  let insertIndex = next.length

  if (payload.overType === 'item') {
    const overIndex = next.findIndex((session) => session.id === payload.overId)
    if (overIndex >= 0) {
      insertIndex = payload.position === 'before' ? overIndex : overIndex + 1
    }
  } else if (groupBy) {
    const lastTargetIndex = next.findLastIndex((session) => groupBy(session)?.id === payload.targetGroupId)
    if (lastTargetIndex >= 0) {
      insertIndex = lastTargetIndex + 1
    }
  }

  next.splice(insertIndex, 0, movedSession)
  return next
}

export function moveSessionWorkdirGroupAfterDrop<T extends { id: string }>(
  workspaces: readonly T[],
  activeWorkspaceId: string,
  overWorkspaceId: string,
  payload: Pick<ResourceListGroupReorderPayload, 'sourceIndex' | 'targetIndex'>
): T[] {
  const activeIndex = workspaces.findIndex((workspace) => workspace.id === activeWorkspaceId)
  const overIndex = workspaces.findIndex((workspace) => workspace.id === overWorkspaceId)

  if (activeIndex < 0 || overIndex < 0 || activeIndex === overIndex) {
    return [...workspaces]
  }

  const next = workspaces.filter((workspace) => workspace.id !== activeWorkspaceId)
  const adjustedOverIndex = next.findIndex((workspace) => workspace.id === overWorkspaceId)
  const insertIndex = payload.sourceIndex < payload.targetIndex ? adjustedOverIndex + 1 : adjustedOverIndex
  next.splice(insertIndex, 0, workspaces[activeIndex])

  return next
}

export function moveSessionAgentGroupAfterDrop(
  agentIds: readonly string[],
  activeAgentId: string,
  overAgentId: string,
  payload: Pick<ResourceListGroupReorderPayload, 'sourceIndex' | 'targetIndex'>
): string[] {
  return moveResourceListStringGroupAfterDrop(agentIds, activeAgentId, overAgentId, payload)
}
