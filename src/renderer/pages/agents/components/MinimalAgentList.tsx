import { arrayMove } from '@dnd-kit/helpers'
import { Archive, MessagesSquare, SquarePen } from 'lucide-react'
import { type ReactNode, useMemo, useOptimistic, useTransition } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Skeleton } from '@cherrystudio/ui'
import { useMutation } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  LocalAgentBadge,
  renderAgentEntityIcon,
  RESOURCE_LIST_DEFAULT_ROW_LAYOUT,
  RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
  RESOURCE_LIST_NAVIGATION_ROW_CLASS,
  RESOURCE_LIST_SELECTED_ROW_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS,
  ResourceListGroupHeaderLabel,
  ResourceListLeadingSlot
} from '@renderer/components/chat/resourceList/base'
import { useAgentRemoval } from '@renderer/components/chat/resourceList/useAgentRemoval'
import { CommandContextMenu } from '@renderer/components/command'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { SidebarSortableList } from '@renderer/components/Sidebar'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { toast } from '@renderer/services/toast'
import { compareResourceOrderKey } from '@renderer/utils/chat/resourceListBase'
import { applyOptimisticOrder } from '@renderer/utils/resourceEntity'
import { cn } from '@renderer/utils/style'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { type AgentEntity, AgentTypeSchema } from '@shared/data/api/schemas/agents'

type MinimalAgentListSource = Pick<AgentSessionsSource, 'sessions' | 'isFullyLoaded' | 'reload'>

const logger = loggerService.withContext('MinimalAgentList')
const MINIMAL_AGENT_ROW_CLASS = cn(
  RESOURCE_LIST_NAVIGATION_ROW_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS,
  'px-2.5 has-[[data-resource-list-leading-slot=true]]:px-1.5'
)

function AgentRowContent({ agent, icon, selected }: { agent: AgentEntity; icon: ReactNode; selected?: boolean }) {
  return (
    <>
      {icon && (
        <ResourceListLeadingSlot aria-hidden="true" variant="groupHeader">
          {icon}
        </ResourceListLeadingSlot>
      )}
      <ResourceListGroupHeaderLabel label={agent.name} selected={selected} />
      {agent.type === 'local' && <LocalAgentBadge />}
    </>
  )
}

export function MinimalAgentList({
  source,
  activeSessionId,
  opening,
  onOpenLatestSession,
  onOpenSessionList,
  onActiveAgentDeleted
}: {
  source: MinimalAgentListSource
  activeSessionId: string | null
  opening: boolean
  onOpenLatestSession: (agentId: string) => void | Promise<void>
  onOpenSessionList: (agentId: string) => void
  onActiveAgentDeleted?: (agentId: string) => void | Promise<void>
}) {
  const { agents, isLoading, error, refetch } = useAgents()
  const { deletingAgentId, handleDeleteAgent } = useAgentRemoval({
    agents,
    activeSessionId,
    source,
    refetchAgents: refetch,
    onActiveAgentDeleted
  })
  const { trigger: reorderAgent } = useMutation('PATCH', '/agents/:id/order', { refresh: ['/agents'] })
  const { t } = useTranslation()
  const [iconType] = usePreference('agent.icon_type')
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [isReordering, startReorder] = useTransition()

  // The API puts pinned agents first, but this flat list follows the agents' own order.
  const availableAgents = useMemo(
    () =>
      agents
        .filter((agent) => AgentTypeSchema.safeParse(agent.type).success)
        .sort((a, b) => compareResourceOrderKey(a.orderKey, b.orderKey)),
    [agents]
  )
  const [orderedAgents, setOptimisticOrder] = useOptimistic<typeof availableAgents, string[]>(
    availableAgents,
    applyOptimisticOrder
  )

  const handleReorder = ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
    const agent = orderedAgents[oldIndex]
    const target = orderedAgents[newIndex]
    if (!agent || !target || agent.id === target.id || isReordering || opening) return

    const ids = orderedAgents.map(({ id }) => id)
    startReorder(async () => {
      setOptimisticOrder(arrayMove(ids, oldIndex, newIndex))
      try {
        await reorderAgent({
          params: { id: agent.id },
          body: oldIndex < newIndex ? { after: target.id } : { before: target.id }
        })
      } catch (error) {
        logger.error('Failed to reorder minimal agent list', { error })
        toast.error(t('common.save_failed'))
      }
    })
  }

  const activeAgentId = source.sessions.find((session) => session.id === activeSessionId)?.agentId
  return (
    <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'flex flex-col px-1.5 pt-[3px] pb-3' }}>
      {isLoading && agents.length === 0 && <Skeleton className={cn(RESOURCE_LIST_VISUAL_ROW_CLASS, 'w-full')} />}
      {error && (
        <div role="alert" className="px-3 py-2 text-sm text-muted-foreground">
          <Button variant="ghost" onClick={() => void refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      <SidebarSortableList
        items={orderedAgents}
        itemKey="id"
        disabled={orderedAgents.length < 2 || opening || isReordering || !!error}
        onReorder={handleReorder}
        renderDragOverlay={(agent) => (
          <div aria-hidden className={cn(RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className, 'flex items-center')}>
            <div className={cn(MINIMAL_AGENT_ROW_CLASS, 'bg-sidebar text-foreground')}>
              <AgentRowContent agent={agent} icon={renderAgentEntityIcon(iconType, agent, defaultModelId)} />
            </div>
          </div>
        )}>
        {(agent, guardClick) => (
          <div key={agent.id} className={cn(RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className, 'flex items-center')}>
            <CommandContextMenu
              location="resource.context"
              target={{ agentId: agent.id }}
              contributions={[
                {
                  type: 'command',
                  id: 'edit-agent',
                  label: t('agent.edit.title'),
                  icon: <SquarePen />,
                  run: () => openResourceEditDialog({ kind: 'agent', id: agent.id })
                },
                {
                  type: 'command',
                  id: 'session-list',
                  label: t('minimal.session_list'),
                  icon: <MessagesSquare />,
                  enabled: !opening,
                  run: () => onOpenSessionList(agent.id)
                },
                ...(isProtectedBuiltinAgentRole(agent.configuration?.builtin_role)
                  ? []
                  : [
                      { type: 'separator' as const },
                      {
                        type: 'command' as const,
                        id: 'archive-agent',
                        label: t('common.archive'),
                        icon: <Archive />,
                        enabled: !opening && deletingAgentId === null,
                        run: () => void handleDeleteAgent(agent.id)
                      }
                    ])
              ]}>
              <button
                type="button"
                data-dnd-row-control
                aria-label={agent.name}
                aria-disabled={opening || undefined}
                aria-pressed={activeAgentId === agent.id}
                className={cn(
                  MINIMAL_AGENT_ROW_CLASS,
                  'cursor-pointer focus-visible:inset-ring-1 focus-visible:inset-ring-sidebar-ring',
                  activeAgentId === agent.id ? RESOURCE_LIST_SELECTED_ROW_CLASS : RESOURCE_LIST_INTERACTIVE_ROW_CLASS
                )}
                onClick={guardClick(agent.id, () => void onOpenLatestSession(agent.id))}>
                <AgentRowContent
                  agent={agent}
                  icon={renderAgentEntityIcon(iconType, agent, defaultModelId)}
                  selected={activeAgentId === agent.id}
                />
              </button>
            </CommandContextMenu>
          </div>
        )}
      </SidebarSortableList>
    </ScrollArea>
  )
}
