import { type ReactElement, type ReactNode, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmojiIcon } from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { loggerService } from '@logger'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import { useSessionMenuPreset } from '@renderer/components/chat/actions/useSessionMenuActions'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { AgentSelector } from '@renderer/components/resourceCatalog/selectors'
import { boundConversationArchivePopup } from '@renderer/components/ScheduledTask/BoundConversationDelete'
import { dataApiService } from '@renderer/data/DataApiService'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionStreamStatuses } from '@renderer/hooks/agent/useAgentSessionStreamStatuses'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useBoundTasks } from '@renderer/hooks/agent/useTaskRuns'
import { useDeleteTask } from '@renderer/hooks/agent/useTasks'
import { useResolvedCommand } from '@renderer/hooks/command'
import { useAgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useConversationNavigation } from '@renderer/hooks/useConversationNavigation'
import { useCurrentDayStart } from '@renderer/hooks/useCurrentDayStart'
import { useOptimisticResourceName } from '@renderer/hooks/useOptimisticResourceName'
import {
  restoreRecycleBinItem,
  restoreRecycleBinItems,
  showRecycleBinBatchUndo,
  showRecycleBinUndo
} from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { type SessionListItem, sortSessionsForDisplayGroups } from '@renderer/utils/chat/sessionListHelpers'
import { getErrorMessage } from '@renderer/utils/error'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { pickNeighbourAfterRemoval } from '@renderer/utils/resourceEntity'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn } from '@shared/ai/transport'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { isAgentSessionNotFoundError } from '@shared/ipc/errors/ai'

import { HistoryRecordsContent } from './components/HistoryRecordsContent'
import { HistorySourceFilterField } from './components/HistorySourceFilter'
import type { HistoryBulkDeleteResult, HistoryRecordDescriptor, HistoryRowState } from './historyRecordsDescriptor'
import {
  ALL_SOURCE_ID,
  buildAgentSources,
  buildAgentStatusItems,
  findAdjacentHistoryRecordAfterBulkDelete,
  getAgentHistoryStatus,
  getSessionAgentSourceId
} from './historyRecordsHelpers'
import { useHistoryRecordsController } from './useHistoryRecordsController'

const logger = loggerService.withContext('AgentHistoryRecords')

function AgentHistoryRowState({
  sessionId,
  children
}: {
  sessionId: string
  children: (state: HistoryRowState) => ReactElement
}) {
  const topicId = useAgentSessionStreamTopic(sessionId)
  useSharedCacheValue(`topic.stream.statuses.${topicId}` as const)
  return children({ isRenaming: false })
}

function isAgentHistorySessionBusy(sessionId: string): boolean {
  const topicId =
    cacheService.getShared(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId)) ?? buildAgentSessionTopicId(sessionId)
  const entry = cacheService.getShared(`topic.stream.statuses.${topicId}` as const)
  const flags = classifyTurn(entry?.status)
  return flags.isStreamLive || flags.isAwaitingApproval || (entry?.awaitingApprovalAnchors?.length ?? 0) > 0
}

function survivingHistoryNeighbor<T extends { id: string }>(
  orderedBeforeDelete: readonly T[],
  refreshed: readonly T[],
  deletedId: string,
  neighborBeforeDelete: T | undefined
): T | undefined {
  const remaining = refreshed.filter((item) => item.id !== deletedId)
  if (neighborBeforeDelete) {
    const stillThere = remaining.find((item) => item.id === neighborBeforeDelete.id)
    if (stillThere) return stillThere
  }
  if (remaining.length === 0) return undefined

  const remainingIds = new Set(remaining.map((item) => item.id))
  const fallback = orderedBeforeDelete.find((item) => item.id !== deletedId && remainingIds.has(item.id))
  return fallback ? remaining.find((item) => item.id === fallback.id) : remaining[0]
}

function formatHistorySessionLabel(name: string | null | undefined, unnamedLabel: string): string {
  return name?.trim() ? name : unnamedLabel
}

const getSessionId = (session: SessionListItem) => session.id

interface AgentHistoryActionsDeps {
  activeRecordId: string | null | undefined
  boundTasks: ReturnType<typeof useBoundTasks>
  conversationNav: ReturnType<typeof useConversationNavigation>
  deleteSession: ReturnType<typeof useAgentSessionsSource>['deleteSession']
  deleteSessionWithOutcome: ReturnType<typeof useAgentSessionsSource>['deleteSessionWithOutcome']
  deleteTask: ReturnType<typeof useDeleteTask>['deleteTask']
  onActiveSessionChange: ((sessionId: string | null) => void) | undefined
  onClose: () => void
  onLocalPermanentDeletePendingChange: ((id: string | null) => void) | undefined
  onRecordSelect: ((sessionId: string) => void) | undefined
  pinIdBySessionId: ReturnType<typeof useAgentSessionsSource>['pinIdBySessionId']
  reload: ReturnType<typeof useAgentSessionsSource>['reload']
  renameSessionOptimistically: ReturnType<typeof useOptimisticResourceName<AgentSessionEntity>>['rename']
  restoreSession: ReturnType<typeof useAgentSessionsSource>['restoreSession']
  sessionItems: SessionListItem[]
  streamStatusBySessionId: ReturnType<typeof useAgentSessionStreamStatuses>
  t: (key: string) => string
  timeSortedSessions: SessionListItem[]
  togglePin: ReturnType<typeof useAgentSessionsSource>['togglePin']
  updateSession: ReturnType<typeof useUpdateSession>['updateSession']
}

function createAgentHistoryActions(depsRef: { current: AgentHistoryActionsDeps }) {
  let permanentDeleteLock = false

  const handleSessionSelect = (session: SessionListItem) => {
    const { conversationNav, onClose, onRecordSelect, t } = depsRef.current
    const title = session.name || t('common.unnamed')
    if (conversationNav.navigateToConversation(session.id, title)) return

    onRecordSelect?.(session.id)
    onClose()
  }

  const handleDeleteSession = async (id: string) => {
    const {
      activeRecordId,
      boundTasks,
      deleteSession,
      deleteTask,
      onActiveSessionChange,
      pinIdBySessionId,
      reload,
      restoreSession,
      sessionItems,
      t,
      timeSortedSessions
    } = depsRef.current
    if (pinIdBySessionId.has(id)) return

    const tasks = boundTasks.get(id) ?? []
    let deleteBoundTask = false
    if (tasks.length > 0) {
      const choice = await boundConversationArchivePopup.show({
        conversationName: formatHistorySessionLabel(
          sessionItems.find((candidate) => candidate.id === id)?.name,
          t('common.unnamed')
        ),
        taskNames: tasks.map((task) => task.name)
      })
      if (!choice) return
      deleteBoundTask = choice.deleteTask
    }

    const success = await deleteSession(id)
    if (!success) return

    if (activeRecordId === id) {
      const nextSession = findAdjacentHistoryRecordAfterBulkDelete(
        timeSortedSessions,
        [id],
        id,
        (session) => session.id
      )
      onActiveSessionChange?.(nextSession?.id ?? null)
    }

    const session = sessionItems.find((candidate) => candidate.id === id)
    showRecycleBinUndo({
      itemName: session?.name || t('common.unnamed'),
      onUndo: () =>
        restoreRecycleBinItem({
          id,
          restore: restoreSession,
          getActive: (sessionId) => dataApiService.get(`/agent-sessions/${sessionId}`),
          isNotFound: isAgentSessionNotFoundError,
          refresh: reload
        })
    })
    if (deleteBoundTask) for (const task of tasks) await deleteTask(task.agentId, task.id)
  }

  const handlePermanentDeleteSession = (id: string) => {
    const {
      activeRecordId: initialActiveRecordId,
      boundTasks,
      deleteSessionWithOutcome,
      deleteTask,
      onActiveSessionChange,
      onLocalPermanentDeletePendingChange,
      reload,
      sessionItems,
      t,
      timeSortedSessions: orderedBeforeDelete
    } = depsRef.current
    const wasActiveAtStart = initialActiveRecordId === id
    const neighborBeforeDelete = pickNeighbourAfterRemoval(orderedBeforeDelete, id)

    if (permanentDeleteLock) return Promise.resolve()
    permanentDeleteLock = true
    const current = sessionItems.find((session) => session.id === id)
    const tasks = boundTasks.get(id) ?? []
    return permanentDeletePopup
      .show({
        kind: 'conversation',
        target: 'session',
        workspace: current?.workspace,
        environment: current?.environment,
        sessionId: id,
        boundTaskNames: tasks.map((task) => task.name),
        name: formatHistorySessionLabel(current?.name, t('common.unnamed')),
        action: async (deleteBoundTask) => {
          if (depsRef.current.pinIdBySessionId.has(id)) {
            throw new Error(t('recycle_bin.delete.pinned'))
          }
          if (isAgentHistorySessionBusy(id) || depsRef.current.streamStatusBySessionId.get(id)?.isPending) {
            throw new Error(t('recycle_bin.delete.busy'))
          }

          // Hold missing-session recovery until this attempt settles. The by-id NOT_FOUND
          // notification can arrive before the IPC reply and is not user navigation.
          onLocalPermanentDeletePendingChange?.(id)
          try {
            const outcome = await deleteSessionWithOutcome(id, { permanent: true, showFeedback: false })
            if (outcome.status !== 'succeeded') {
              await reload().catch((refreshError) => {
                logger.warn('Failed to refresh sessions after permanent delete failed', refreshError as Error, {
                  sessionId: id
                })
              })
              throw new Error(
                outcome.status === 'failed'
                  ? outcome.error || t('agent.session.delete.error.failed')
                  : t('recycle_bin.delete.stale')
              )
            }
            if (deleteBoundTask) for (const task of tasks) await deleteTask(task.agentId, task.id)

            const activeId = depsRef.current.activeRecordId
            const clearedDuringDelete = activeId == null && wasActiveAtStart
            if (activeId !== id && !clearedDuringDelete) return

            const nextSession = survivingHistoryNeighbor(
              orderedBeforeDelete,
              depsRef.current.timeSortedSessions,
              id,
              neighborBeforeDelete
            )
            onActiveSessionChange?.(nextSession?.id ?? null)
          } finally {
            onLocalPermanentDeletePendingChange?.(null)
          }
        }
      })
      .then(() => undefined)
      .finally(() => {
        permanentDeleteLock = false
      })
  }

  const handleBulkDeleteSessions = async (ids: string[]): Promise<HistoryBulkDeleteResult> => {
    const { deleteSessionWithOutcome, reload, restoreSession, t } = depsRef.current
    const outcomes = await Promise.allSettled(ids.map((id) => deleteSessionWithOutcome(id, { showFeedback: false })))
    const staleIds: string[] = []
    const result = outcomes.reduce<HistoryBulkDeleteResult>(
      (summary, outcome, index) => {
        const id = ids[index]
        if (outcome.status === 'rejected') {
          summary.failed.push({ id, error: getErrorMessage(outcome.reason) })
        } else if (outcome.value.status === 'succeeded') {
          summary.succeeded.push(id)
        } else {
          if (outcome.value.status === 'stale') staleIds.push(id)
          summary.failed.push({
            id,
            error: outcome.value.status === 'failed' ? outcome.value.error : t('recycle_bin.already_moved')
          })
        }
        return summary
      },
      { succeeded: [], failed: [] }
    )

    if (result.succeeded.length === 0) {
      if (staleIds.length === ids.length) toast.info(t('recycle_bin.already_moved'))
      else toast.error(t('recycle_bin.move_failed'))
    }

    if (result.succeeded.length > 0) {
      const deletedIds = [...result.succeeded]
      showRecycleBinBatchUndo({
        itemCount: deletedIds.length,
        onUndo: () =>
          restoreRecycleBinItems({
            ids: deletedIds,
            restore: restoreSession,
            getActive: (sessionId) => dataApiService.get(`/agent-sessions/${sessionId}`),
            isNotFound: isAgentSessionNotFoundError,
            refresh: reload
          })
      })
    }

    return result
  }

  const handleRenameSession = async (id: string, name: string) => {
    const { renameSessionOptimistically, sessionItems, t, updateSession } = depsRef.current
    const session = sessionItems.find((candidate) => candidate.id === id)
    const trimmedName = name.trim()
    if (!session || !trimmedName || trimmedName === session.name) return

    const renamed = await renameSessionOptimistically(session, trimmedName, async () =>
      Boolean(await updateSession({ id, name: trimmedName, isNameManuallyEdited: true }, { showSuccessToast: false }))
    )
    if (renamed) {
      toast.success(t('common.saved'))
    }
  }

  const handleToggleSessionPin = (sessionId: string) => depsRef.current.togglePin(sessionId)

  const onActiveRecordChange = (session: SessionListItem | null) =>
    depsRef.current.onActiveSessionChange?.(session?.id ?? null)

  return {
    handleSessionSelect,
    handleDeleteSession,
    handlePermanentDeleteSession,
    handleBulkDeleteSessions,
    handleRenameSession,
    handleToggleSessionPin,
    onActiveRecordChange
  }
}

interface AgentHistoryRecordsProps {
  activeRecordId?: string | null
  onClose: () => void
  onRecordSelect?: (sessionId: string) => void
  onActiveRecordChange?: (sessionId: string | null) => void
  /** Active while this list is permanently deleting `id`; `null` when that attempt settles. */
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  toolbarLeading?: ReactNode
}

const AgentHistoryRecords = ({
  activeRecordId,
  onClose,
  onRecordSelect,
  onActiveRecordChange: onActiveSessionChange,
  onLocalPermanentDeletePendingChange,
  toolbarLeading
}: AgentHistoryRecordsProps) => {
  const { t } = useTranslation()
  const groupNow = useCurrentDayStart()
  const conversationNav = useConversationNavigation('agents')
  const { shortcutLabel: permanentDeleteShortcut } = useResolvedCommand('resource.delete_permanently')

  const {
    sessions,
    pinIdBySessionId,
    isLoadingAll: isSessionsLoading,
    deleteSession,
    deleteSessionWithOutcome,
    reload,
    restoreSession,
    togglePin
  } = useAgentSessionsSource()
  const { agents } = useAgents()
  const { updateSession } = useUpdateSession()
  const { deleteTask } = useDeleteTask()
  const boundTasks = useBoundTasks()
  const { items: optimisticSessions, rename: renameSessionOptimistically } = useOptimisticResourceName(sessions)

  const isSessionPinned = useCallback((sessionId: string) => pinIdBySessionId.has(sessionId), [pinIdBySessionId])
  const sessionItems = useMemo<SessionListItem[]>(
    () => optimisticSessions.map((session) => ({ ...session, pinned: isSessionPinned(session.id) })),
    [isSessionPinned, optimisticSessions]
  )
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const agentRankById = useMemo(() => new Map(agents.map((agent, index) => [agent.id, index])), [agents])

  const timeSortedSessions = useMemo(
    () => sortSessionsForDisplayGroups(sessionItems, { mode: 'time', now: groupNow }),
    [groupNow, sessionItems]
  )
  const agentSortedSessions = useMemo(
    () => sortSessionsForDisplayGroups(sessionItems, { agentRankById, mode: 'agent', now: groupNow }),
    [agentRankById, groupNow, sessionItems]
  )

  const sessionIds = useMemo(() => sessionItems.map((session) => session.id), [sessionItems])
  const streamStatusBySessionId = useAgentSessionStreamStatuses(sessionIds)

  const unknownAgentLabel = t('agent.session.group.unknown_agent')
  const unnamedLabel = t('common.unnamed')
  const statusItems = useMemo(() => buildAgentStatusItems(t), [t])
  const agentSources = useMemo(
    () => buildAgentSources(sessionItems, agentById, agentRankById, unknownAgentLabel, t),
    [agentById, agentRankById, sessionItems, t, unknownAgentLabel]
  )
  const additionalAgentSourceItems = useMemo(
    () =>
      agentSources
        .filter((source) => source.id !== ALL_SOURCE_ID && !agentById.has(source.id))
        .map((source) => ({
          id: source.id,
          name: source.label,
          editDisabled: true,
          pinDisabled: true
        })),
    [agentById, agentSources]
  )

  const [depsRef] = useState<{ current: AgentHistoryActionsDeps }>(() => ({
    current: {
      activeRecordId,
      boundTasks,
      conversationNav,
      deleteSession,
      deleteSessionWithOutcome,
      deleteTask,
      onActiveSessionChange,
      onClose,
      onLocalPermanentDeletePendingChange,
      onRecordSelect,
      pinIdBySessionId,
      reload,
      renameSessionOptimistically,
      restoreSession,
      sessionItems,
      streamStatusBySessionId,
      t,
      timeSortedSessions,
      togglePin,
      updateSession
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeRecordId,
      boundTasks,
      conversationNav,
      deleteSession,
      deleteSessionWithOutcome,
      deleteTask,
      onActiveSessionChange,
      onClose,
      onLocalPermanentDeletePendingChange,
      onRecordSelect,
      pinIdBySessionId,
      reload,
      renameSessionOptimistically,
      restoreSession,
      sessionItems,
      streamStatusBySessionId,
      t,
      timeSortedSessions,
      togglePin,
      updateSession
    }
  }, [
    activeRecordId,
    boundTasks,
    conversationNav,
    deleteSession,
    deleteSessionWithOutcome,
    deleteTask,
    depsRef,
    onActiveSessionChange,
    onClose,
    onLocalPermanentDeletePendingChange,
    onRecordSelect,
    pinIdBySessionId,
    reload,
    renameSessionOptimistically,
    restoreSession,
    sessionItems,
    streamStatusBySessionId,
    t,
    timeSortedSessions,
    togglePin,
    updateSession
  ])
  const [actions] = useState(() => createAgentHistoryActions(depsRef))

  const getSessionActionContext = useCallback(
    (session: AgentSessionEntity) => ({
      isBusy: isAgentHistorySessionBusy(session.id),
      onDelete: () => {
        void actions.handleDeleteSession(session.id)
      },
      onDeletePermanently: () => actions.handlePermanentDeleteSession(session.id),
      permanentDeleteShortcut,
      onTogglePin: () => {
        void actions.handleToggleSessionPin(session.id)
      },
      pinned: isSessionPinned(session.id),
      startEdit: () => undefined,
      t
    }),
    [actions, isSessionPinned, permanentDeleteShortcut, t]
  )
  const sessionMenuPreset = useSessionMenuPreset<AgentSessionEntity>({ getActionContext: getSessionActionContext })

  const getSourceId = useCallback(
    (session: SessionListItem) => getSessionAgentSourceId(session, agentById),
    [agentById]
  )
  const statusOf = useCallback(
    (session: SessionListItem) => getAgentHistoryStatus(streamStatusBySessionId.get(session.id)),
    [streamStatusBySessionId]
  )
  const matchesSearch = useCallback(
    (session: SessionListItem, keywords: string) => {
      const agent = session.agentId ? agentById.get(session.agentId) : undefined
      return (
        [session.name, agent?.name].some((value) => value && matchesSearchText(value, keywords)) ||
        Boolean(session.description?.toLowerCase().includes(keywords))
      )
    },
    [agentById]
  )
  const rowDescriptor = useMemo(
    () => ({
      getName: (session: SessionListItem) => formatHistorySessionLabel(session.name, unnamedLabel),
      getUpdatedAt: (session: SessionListItem) => session.lastActivityAt,
      getSourceLabel: (session: SessionListItem) =>
        (session.agentId ? agentById.get(session.agentId)?.name : undefined) ?? unknownAgentLabel,
      renderAvatar: (session: SessionListItem) => {
        const agent = session.agentId ? agentById.get(session.agentId) : undefined
        return (
          <AssistantAvatarImage
            src={agent?.avatarSrc}
            alt=""
            size={20}
            className="rounded-full object-cover"
            fallback={
              <EmojiIcon
                emoji={getAgentAvatarFromConfiguration(agent?.configuration, undefined, agent?.id)}
                size={20}
                className="text-foreground"
              />
            }
          />
        )
      },
      rowHeight: 32,
      getSelectLabel: (session: SessionListItem) =>
        `${t('common.select')} ${formatHistorySessionLabel(session.name, unnamedLabel)}`,
      renderRowState: (session: SessionListItem, render: (state: HistoryRowState) => ReactElement) => (
        <AgentHistoryRowState sessionId={session.id}>{render}</AgentHistoryRowState>
      ),
      getRowActions: (session: SessionListItem, openRename: (id: string, name: string) => void) => {
        const contextOverride = { startEdit: () => openRename(session.id, session.name ?? '') }
        const actionsList = sessionMenuPreset.getActions(session)
        return {
          target: { sessionId: session.id, agentId: session.agentId ?? undefined },
          actions: actionsList,
          onAction: (action: ResolvedAction) => sessionMenuPreset.onAction(session, action, contextOverride)
        }
      },
      onOpen: actions.handleSessionSelect,
      onTogglePin: (session: SessionListItem) => actions.handleToggleSessionPin(session.id)
    }),
    [actions, agentById, sessionMenuPreset, t, unknownAgentLabel, unnamedLabel]
  )

  const descriptor: HistoryRecordDescriptor<SessionListItem> = {
    mode: 'agent',
    getId: getSessionId,
    isPinned: isSessionPinned,
    getSourceId,
    statusOf,
    matchesSearch,
    onBulkDelete: actions.handleBulkDeleteSessions,
    onActiveRecordChange: actions.onActiveRecordChange,
    ...rowDescriptor,
    sources: agentSources,
    renderSourceFilter: (selectedId, onSelect) => {
      const source = selectedId ? agentSources.find((candidate) => candidate.id === selectedId) : undefined
      const agent = selectedId ? agentById.get(selectedId) : undefined
      return (
        <HistorySourceFilterField
          label={
            selectedId ? source?.label || agent?.name || t('common.unnamed') : t('history.records.filter.selectAgent')
          }
          hasValue={!!selectedId}
          clearLabel={t('common.clear')}
          onClear={() => onSelect(null)}
          icon={
            selectedId ? (
              source?.icon ? (
                source.icon
              ) : (
                <AssistantAvatarImage
                  src={agent?.avatarSrc}
                  alt=""
                  size={16}
                  className="rounded-full object-cover"
                  fallback={
                    <EmojiIcon
                      emoji={getAgentAvatarFromConfiguration(agent?.configuration, undefined, agent?.id)}
                      size={16}
                      className="text-foreground"
                    />
                  }
                />
              )
            ) : undefined
          }
          selector={(trigger) => (
            <AgentSelector
              value={selectedId}
              onChange={onSelect}
              trigger={trigger}
              additionalItems={additionalAgentSourceItems}
            />
          )}
        />
      )
    },
    statusOptions: statusItems,
    onRename: actions.handleRenameSession,
    strings: {
      sourceLabel: t('common.agent'),
      searchPlaceholder: t('history.records.searchSession'),
      titleColumnLabel: t('history.records.table.session'),
      emptyTitle: t('history.records.empty.sessionsTitle'),
      emptyDescription: t('history.records.empty.sessionsDescription'),
      loadingTitle: t('history.records.loading.sessionsTitle'),
      loadingDescription: t('history.records.loading.sessionsDescription'),
      pinLabel: t('selector.common.pin'),
      unpinLabel: t('selector.common.unpin'),
      deleteLabel: t('common.archive'),
      renameDialogTitle: t('agent.session.edit.title')
    }
  }

  const controller = useHistoryRecordsController({
    descriptor,
    timeSorted: timeSortedSessions,
    sourceSorted: agentSortedSessions,
    activeRecordId
  })

  return (
    <HistoryRecordsContent
      descriptor={descriptor}
      controller={controller}
      isLoading={isSessionsLoading}
      toolbarLeading={toolbarLeading}
    />
  )
}

export default AgentHistoryRecords
