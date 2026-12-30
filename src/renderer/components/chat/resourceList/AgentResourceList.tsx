import type { TFunction } from 'i18next'
import { Archive, Pin, PinOff, Plus, Smile, SquarePen, Trash2 } from 'lucide-react'
import { type Dispatch, type SetStateAction, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import {
  ResourceEditDialogHost,
  type ResourceEditDialogTarget
} from '@renderer/components/resourceCatalog/dialogs/edit'
import { useMutation } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useResolvedCommand } from '@renderer/hooks/command'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { usePins } from '@renderer/hooks/usePins'
import { useSidebarAvailable } from '@renderer/hooks/useSidebarAvailable'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { toast } from '@renderer/services/toast'
import { SESSION_UNKNOWN_AGENT_GROUP_ID } from '@renderer/utils/chat/sessionListHelpers'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import {
  createSidebarShortcutTarget,
  getSidebarShortcutResourceIds,
  SIDEBAR_SHORTCUT_PROVIDER_IDS
} from '@renderer/utils/sidebar'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { isBaseLocalAgent } from '@shared/ai/localAgent'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'

import {
  buildResolvedIconTypeMenuAction,
  buildResolvedResourceEntityMenuAction,
  renderAgentEntityIcon,
  ResourceList,
  SessionListOptionsMenu
} from './base'
import { ResourceEntityRail, type ResourceEntityRailItem } from './ResourceEntityRail'
import { useAgentRemoval } from './useAgentRemoval'
import { type ResourceEntityRailReorderAnchor, useResourceEntityRail } from './useResourceEntityRail'

const logger = loggerService.withContext('AgentResourceList')

const AGENT_ENTITY_EDIT_ACTION_ID = 'agent-entity.edit'
const AGENT_ENTITY_TOGGLE_PIN_ACTION_ID = 'agent-entity.toggle-pin'
const AGENT_ENTITY_ICON_TYPE_ACTION_ID = 'agent-entity.icon-type'
const AGENT_ENTITY_ARCHIVE_SESSIONS_ACTION_ID = 'agent-group.archive-sessions'
const AGENT_ENTITY_ARCHIVE_ACTION_ID = 'agent-entity.archive'
const AGENT_ENTITY_PERMANENT_DELETE_ACTION_ID = 'agent-entity.delete-permanently'
const AGENT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID = 'agent-entity.toggle-sidebar'

type AgentResourceListProps = {
  activeAgentId?: string | null
  activeSessionId?: string | null
  dataEnabled?: boolean
  historyRecordsActive?: boolean
  agentSessionsSource: AgentSessionsSource
  onAddAgent?: () => void | Promise<void>
  onOpenHistoryRecords?: () => void
  onSelectSession: (sessionId: string, session: AgentSessionEntity) => void
  onSelectedAgentClick?: () => void | Promise<void>
  onCreateSession: (agentId: string) => Promise<AgentSessionEntity | null>
  onShowMissingAgentSelection?: () => void | Promise<void>
  /**
   * Called after the currently-active agent is deleted so the classic-layout page can
   * settle (select the latest remaining session / clear). This is the classic
   * layout's reset.
   */
  onActiveAgentDeleted?: (agentId: string) => void | Promise<void>
}

function resolveAgentEntityId(
  agentId: string | null | undefined,
  hasLoadedAgentMetadata: boolean,
  agentIdSet: ReadonlySet<string>
) {
  if (!agentId) return SESSION_UNKNOWN_AGENT_GROUP_ID
  if (!hasLoadedAgentMetadata || agentIdSet.has(agentId)) return agentId
  return SESSION_UNKNOWN_AGENT_GROUP_ID
}

interface AgentResourceListDeps {
  activeSessionId?: string | null
  handleDeleteAgent: ReturnType<typeof useAgentRemoval>['handleDeleteAgent']
  handleSelect?: (item: ResourceEntityRailItem) => Promise<void>
  isAgentPinActionDisabled: boolean
  loadLatestSession: AgentSessionsSource['loadLatestSession']
  onCreateSession: (agentId: string) => Promise<AgentSessionEntity | null>
  onSelectSession: (sessionId: string, session: AgentSessionEntity) => void
  onSelectedAgentClick?: () => void | Promise<void>
  refetchAgents: () => Promise<unknown>
  removeSidebarShortcut: ReturnType<typeof useSidebarShortcuts>['remove']
  reorderAgent: (payload: { params: { id: string }; body: ResourceEntityRailReorderAnchor }) => Promise<unknown>
  setAssistantIconType: (value: AssistantIconType) => void | Promise<void>
  setEditDialogTarget: Dispatch<SetStateAction<ResourceEditDialogTarget | null>>
  setSidebarShortcutPinned: ReturnType<typeof useSidebarShortcuts>['setPinned']
  sidebarAgentFavoriteIdSet: ReadonlySet<string>
  t: TFunction
  toggleAgentPin: (agentId: string) => Promise<unknown>
}

function createAgentResourceListActions(depsRef: { current: AgentResourceListDeps }) {
  const createSessionForAgent = (agentId: string) =>
    agentId === SESSION_UNKNOWN_AGENT_GROUP_ID ? Promise.resolve(null) : depsRef.current.onCreateSession(agentId)

  const handleActivationError = (error: unknown) => {
    logger.error('Failed to activate agent resource from classic-layout rail', { error })
    toast.error(formatErrorMessageWithPrefix(error, depsRef.current.t('common.error')))
  }

  const handleCreateSession = async (agentId: string) => {
    try {
      const session = await createSessionForAgent(agentId)
      if (session) depsRef.current.onSelectSession(session.id, session)
    } catch (error) {
      handleActivationError(error)
    }
  }

  const handlePickSession = (session: AgentSessionEntity) => depsRef.current.onSelectSession(session.id, session)

  const loadLatestSessionForAgent = (agentId: string) =>
    depsRef.current.loadLatestSession(agentId === SESSION_UNKNOWN_AGENT_GROUP_ID ? null : agentId)

  const reorderAgentEntity = async (agentId: string, anchor: ResourceEntityRailReorderAnchor) => {
    if (agentId === SESSION_UNKNOWN_AGENT_GROUP_ID) return
    await depsRef.current.reorderAgent({ params: { id: agentId }, body: anchor })
  }

  const handleReorderError = (error: unknown) => {
    logger.error('Failed to reorder agent classic-layout rail', { error })
    toast.error(formatErrorMessageWithPrefix(error, depsRef.current.t('agent.session.reorder.error.failed')))
  }

  const openAgentEditor = (agentId: string) => {
    depsRef.current.setEditDialogTarget({ kind: 'agent', id: agentId })
  }

  const handleToggleAgentPin = async (agentId: string) => {
    const { isAgentPinActionDisabled, refetchAgents, t, toggleAgentPin } = depsRef.current
    if (isAgentPinActionDisabled) return

    try {
      await toggleAgentPin(agentId)
    } catch (err) {
      logger.error('Failed to toggle agent pin from classic-layout rail', { agentId, err })
      toast.error(t('common.error'))
      return
    }

    try {
      await refetchAgents()
    } catch (err) {
      logger.warn('Failed to refresh agents after toggling pin from classic-layout rail', { agentId, err })
    }
  }

  const handleArchiveSessions = (agentId: string) => depsRef.current.handleDeleteAgent(agentId, 'archive-sessions')

  const handleContextMenuAction = (item: ResourceEntityRailItem, action: ResolvedAction) => {
    const {
      handleDeleteAgent,
      removeSidebarShortcut,
      setAssistantIconType,
      setSidebarShortcutPinned,
      sidebarAgentFavoriteIdSet
    } = depsRef.current

    if (action.id === AGENT_ENTITY_EDIT_ACTION_ID) {
      openAgentEditor(item.id)
      return
    }
    if (action.id === AGENT_ENTITY_TOGGLE_PIN_ACTION_ID) {
      void handleToggleAgentPin(item.id)
      return
    }
    if (action.id === AGENT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID) {
      const target = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT, item.id)
      if (sidebarAgentFavoriteIdSet.has(item.id)) removeSidebarShortcut(target)
      else setSidebarShortcutPinned(target, true, item.name)
      return
    }
    if (action.id.startsWith(`${AGENT_ENTITY_ICON_TYPE_ACTION_ID}.`)) {
      void setAssistantIconType(action.id.slice(AGENT_ENTITY_ICON_TYPE_ACTION_ID.length + 1) as AssistantIconType)
      return
    }
    if (action.id === AGENT_ENTITY_ARCHIVE_SESSIONS_ACTION_ID) {
      void handleArchiveSessions(item.id)
      return
    }
    if (action.id === AGENT_ENTITY_ARCHIVE_ACTION_ID) {
      void handleDeleteAgent(item.id)
      return
    }
    if (action.id === AGENT_ENTITY_PERMANENT_DELETE_ACTION_ID) {
      void handleDeleteAgent(item.id, 'permanent')
    }
  }

  const handleSelectedEntityClick = (item: ResourceEntityRailItem) => {
    const { activeSessionId, handleSelect, onSelectedAgentClick } = depsRef.current
    if (item.id === SESSION_UNKNOWN_AGENT_GROUP_ID || !activeSessionId) return handleSelect?.(item)
    return onSelectedAgentClick?.()
  }

  return {
    createSessionForAgent,
    handleActivationError,
    handleCreateSession,
    handlePickSession,
    loadLatestSessionForAgent,
    reorderAgentEntity,
    handleReorderError,
    handleContextMenuAction,
    handleSelectedEntityClick
  }
}

export function AgentResourceList({
  activeAgentId,
  activeSessionId,
  dataEnabled = true,
  historyRecordsActive = false,
  agentSessionsSource,
  onAddAgent,
  onOpenHistoryRecords,
  onSelectSession,
  onSelectedAgentClick,
  onCreateSession,
  onShowMissingAgentSelection,
  onActiveAgentDeleted
}: AgentResourceListProps) {
  const sidebarAvailable = useSidebarAvailable()
  const { t } = useTranslation()
  const permanentDeleteShortcut = useResolvedCommand('resource.delete_permanently').shortcutLabel
  // Agent rail icon style is stored under its own key so it no longer mutates the assistant's.
  const [assistantIconType, setAssistantIconType] = usePreference('agent.icon_type')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [sessionDisplayMode, setSessionDisplayMode] = usePreference('agent.session.display_mode')
  const { agents, isLoading: isAgentsLoading, error: agentsError, refetch: refetchAgents } = useAgents()
  const {
    sessions,
    isLoading,
    isLoadingAll,
    isFullyLoaded,
    isPinsLoading,
    isValidating,
    error: sessionsError,
    loadLatestSession
  } = agentSessionsSource
  const {
    isLoading: isAgentPinsLoading,
    isRefreshing: isAgentPinsRefreshing,
    isMutating: isAgentPinsMutating,
    pinnedIds: agentPinnedIds,
    togglePin: toggleAgentPin
  } = usePins('agent', { enabled: dataEnabled })
  const { deletingAgentId, handleDeleteAgent, canPermanentDeleteAgent } = useAgentRemoval({
    agents,
    activeSessionId,
    source: agentSessionsSource,
    refetchAgents,
    onActiveAgentDeleted
  })
  const { trigger: reorderAgent } = useMutation('PATCH', '/agents/:id/order', { refresh: ['/agents'] })
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const agentPinnedIdSet = useMemo(() => new Set(agentPinnedIds), [agentPinnedIds])
  const agentIdSet = useMemo(() => new Set(agents.map((agent) => agent.id)), [agents])
  const hasLoadedAgentMetadata = !isAgentsLoading && !agentsError
  const isAgentPinActionDisabled = isAgentPinsLoading || isAgentPinsRefreshing || isAgentPinsMutating
  const {
    shortcuts: sidebarShortcuts,
    setPinned: setSidebarShortcutPinned,
    remove: removeSidebarShortcut
  } = useSidebarShortcuts()
  const sidebarAgentFavoriteIdSet = useMemo(
    () => getSidebarShortcutResourceIds(sidebarShortcuts, SIDEBAR_SHORTCUT_PROVIDER_IDS.AGENT),
    [sidebarShortcuts]
  )
  const hasUnlinkedAgentSessions = useMemo(
    () =>
      sessions.some(
        (session) =>
          resolveAgentEntityId(session.agentId, hasLoadedAgentMetadata, agentIdSet) === SESSION_UNKNOWN_AGENT_GROUP_ID
      ),
    [agentIdSet, hasLoadedAgentMetadata, sessions]
  )

  const [depsRef] = useState<{ current: AgentResourceListDeps }>(() => ({
    current: {
      activeSessionId,
      handleDeleteAgent,
      isAgentPinActionDisabled,
      loadLatestSession,
      onCreateSession,
      onSelectSession,
      onSelectedAgentClick,
      refetchAgents,
      removeSidebarShortcut,
      reorderAgent,
      setAssistantIconType,
      setEditDialogTarget,
      setSidebarShortcutPinned,
      sidebarAgentFavoriteIdSet,
      t,
      toggleAgentPin
    }
  }))
  const [actions] = useState(() => createAgentResourceListActions(depsRef))

  const entities = useMemo<ResourceEntityRailItem[]>(() => {
    const unlinkedAgentEntity: ResourceEntityRailItem[] = hasUnlinkedAgentSessions
      ? [
          {
            id: SESSION_UNKNOWN_AGENT_GROUP_ID,
            name: t('agent.session.group.unknown_agent'),
            tooltip: t('agent.session.group.unknown_agent_tip'),
            reorderable: false
          }
        ]
      : []

    return [
      ...agents.map((agent) => {
        const icon = renderAgentEntityIcon(assistantIconType, agent, defaultModelId)

        return {
          id: agent.id,
          name: agent.name,
          orderKey: agent.orderKey,
          pinned: agentPinnedIdSet.has(agent.id),
          icon,
          trailingAction: (
            <ResourceList.GroupHeaderActionButton
              type="button"
              aria-label={t('agent.session.new')}
              onClick={() => {
                void actions.handleCreateSession(agent.id)
              }}>
              <NewConversationIcon className="block" />
            </ResourceList.GroupHeaderActionButton>
          )
        }
      }),
      ...unlinkedAgentEntity
    ]
  }, [actions, agentPinnedIdSet, agents, assistantIconType, defaultModelId, hasUnlinkedAgentSessions, t])

  const activeAgentEntityId = resolveAgentEntityId(activeAgentId, hasLoadedAgentMetadata, agentIdSet)
  const { items, listStatus, selectedId, handleSelect, handleReorder } = useResourceEntityRail({
    entities,
    activeEntityId: activeAgentEntityId,
    isLoading: isAgentsLoading || isLoading || isLoadingAll || !isFullyLoaded || isPinsLoading,
    isError: !!(agentsError || sessionsError),
    onPickResource: actions.handlePickSession,
    loadResourceForEntity: actions.loadLatestSessionForAgent,
    onCreateResource: actions.createSessionForAgent,
    onActivationError: actions.handleActivationError,
    reorder: actions.reorderAgentEntity,
    refetchEntities: refetchAgents,
    onReorderError: actions.handleReorderError
  })

  useLayoutEffect(() => {
    depsRef.current = {
      activeSessionId,
      handleDeleteAgent,
      handleSelect,
      isAgentPinActionDisabled,
      loadLatestSession,
      onCreateSession,
      onSelectSession,
      onSelectedAgentClick,
      refetchAgents,
      removeSidebarShortcut,
      reorderAgent,
      setAssistantIconType,
      setEditDialogTarget,
      setSidebarShortcutPinned,
      sidebarAgentFavoriteIdSet,
      t,
      toggleAgentPin
    }
  }, [
    activeSessionId,
    depsRef,
    handleDeleteAgent,
    handleSelect,
    isAgentPinActionDisabled,
    loadLatestSession,
    onCreateSession,
    onSelectSession,
    onSelectedAgentClick,
    refetchAgents,
    removeSidebarShortcut,
    reorderAgent,
    setAssistantIconType,
    setSidebarShortcutPinned,
    sidebarAgentFavoriteIdSet,
    t,
    toggleAgentPin
  ])

  const getContextMenuActions = useCallback(
    (item: ResourceEntityRailItem): ResolvedAction[] => {
      if (item.id === SESSION_UNKNOWN_AGENT_GROUP_ID) return []

      const pinned = agentPinnedIdSet.has(item.id)
      const sidebarPinned = sidebarAgentFavoriteIdSet.has(item.id)
      const owner = agents.find((agent) => agent.id === item.id)
      const deleteSessionsOnly = isProtectedBuiltinAgentRole(owner?.configuration?.builtin_role)

      return [
        buildResolvedResourceEntityMenuAction({
          id: AGENT_ENTITY_EDIT_ACTION_ID,
          label: t('agent.edit.title'),
          icon: <SquarePen size={14} />,
          order: 10
        }),
        buildResolvedResourceEntityMenuAction({
          id: AGENT_ENTITY_TOGGLE_PIN_ACTION_ID,
          label: pinned ? t('agent.unpin.title') : t('agent.pin.title'),
          icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
          order: 20,
          availability: { visible: true, enabled: !isAgentPinActionDisabled }
        }),
        buildResolvedResourceEntityMenuAction({
          id: AGENT_ENTITY_TOGGLE_SIDEBAR_ACTION_ID,
          availability: { visible: sidebarAvailable, enabled: sidebarAvailable },
          label: sidebarPinned ? t('launchpad.unpin_from_sidebar') : t('launchpad.pin_to_sidebar'),
          icon: <SidebarShortcutIcon size={14} pinned={sidebarPinned} />,
          order: 22
        }),
        ...(isBaseLocalAgent(owner)
          ? []
          : [
              buildResolvedIconTypeMenuAction(
                AGENT_ENTITY_ICON_TYPE_ACTION_ID,
                t('agent.icon.type'),
                <Smile size={14} />,
                25,
                assistantIconType,
                t
              )
            ]),
        buildResolvedResourceEntityMenuAction({
          id: AGENT_ENTITY_ARCHIVE_SESSIONS_ACTION_ID,
          commandId: AGENT_ENTITY_ARCHIVE_SESSIONS_ACTION_ID,
          label: t('agent.session.archive.trigger'),
          icon: <Archive size={14} />,
          group: 'danger',
          order: 29,
          availability: { visible: true, enabled: deletingAgentId === null }
        }),
        ...(deleteSessionsOnly
          ? []
          : [
              buildResolvedResourceEntityMenuAction({
                id: AGENT_ENTITY_ARCHIVE_ACTION_ID,
                label: t('common.archive'),
                icon: <Archive size={14} />,
                group: 'danger',
                order: 30,
                availability: { visible: true, enabled: deletingAgentId === null }
              })
            ]),
        ...(owner && !deleteSessionsOnly
          ? [
              buildResolvedResourceEntityMenuAction({
                id: AGENT_ENTITY_PERMANENT_DELETE_ACTION_ID,
                label: t('common.delete_permanently'),
                icon: <Trash2 size={14} />,
                danger: true,
                group: 'danger',
                order: 32,
                ...(permanentDeleteShortcut ? { shortcut: permanentDeleteShortcut } : {}),
                availability: { visible: true, enabled: canPermanentDeleteAgent(item.id) }
              })
            ]
          : [])
      ]
    },
    [
      agentPinnedIdSet,
      agents,
      assistantIconType,
      canPermanentDeleteAgent,
      deletingAgentId,
      isAgentPinActionDisabled,
      sidebarAvailable,
      permanentDeleteShortcut,
      sidebarAgentFavoriteIdSet,
      t
    ]
  )

  return (
    <>
      <ResourceEntityRail
        active={dataEnabled}
        variant="agent"
        items={items}
        selectedId={selectedId}
        selectedClickId={activeAgentEntityId}
        selectionSuppressed={historyRecordsActive}
        status={listStatus}
        ariaLabel={t('agent.sidebar_title')}
        defaultGroupLabel={t('agent.sidebar_title')}
        addIcon={<Plus />}
        addLabel={t('agent.add.title')}
        onAdd={onAddAgent ?? (() => onShowMissingAgentSelection?.())}
        headerActions={
          <SessionListOptionsMenu
            placement="agent-rail"
            historyRecordsActive={historyRecordsActive}
            mode={sessionDisplayMode}
            onChange={(nextMode) => void setSessionDisplayMode(nextMode)}
            onOpenHistoryRecords={onOpenHistoryRecords}
          />
        }
        permanentDelete={{
          isItemEligible: (item) => canPermanentDeleteAgent(item.id),
          onDelete: (item) => handleDeleteAgent(item.id, 'permanent')
        }}
        onSelect={handleSelect}
        onSelectedClick={actions.handleSelectedEntityClick}
        onReorder={handleReorder}
        reorderEnabled={isFullyLoaded && !isLoadingAll && !isValidating}
        getContextMenuActions={getContextMenuActions}
        onContextMenuAction={actions.handleContextMenuAction}
      />
      <ResourceEditDialogHost
        target={editDialogTarget}
        onOpenChange={(open) => {
          if (!open) setEditDialogTarget(null)
        }}
      />
    </>
  )
}
