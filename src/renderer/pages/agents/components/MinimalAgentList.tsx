import { arrayMove } from '@dnd-kit/helpers'
import { Archive, MessagesSquare, SquarePen } from 'lucide-react'
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useOptimistic,
  useState,
  useTransition
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, PageSidePanel, ScrollArea, SearchInput, Skeleton } from '@cherrystudio/ui'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import {
  renderAgentEntityIcon,
  ResourceList,
  RESOURCE_LIST_DEFAULT_ROW_LAYOUT,
  RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
  RESOURCE_LIST_LABEL_CLASS,
  RESOURCE_LIST_SELECTED_ROW_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS
} from '@renderer/components/chat/resourceList/base'
import { useAgentRemoval } from '@renderer/components/chat/resourceList/useAgentRemoval'
import { useOwnerResourceActivation } from '@renderer/components/chat/resourceList/useOwnerResourceActivation'
import { CommandContextMenu } from '@renderer/components/command'
import NewConversationIcon from '@renderer/components/icons/NewConversationIcon'
import { openResourceEditDialog } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { SidebarSortableList } from '@renderer/components/Sidebar'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useAgentSessionHistoryQuery } from '@renderer/hooks/useAgentSessionParts'
import { toast } from '@renderer/services/toast'
import { compareConversationListItems } from '@renderer/utils/chat/conversationListSort'
import { compareResourceOrderKey, getResourceTimeBucket } from '@renderer/utils/chat/resourceListBase'
import { markdownToPlainText } from '@renderer/utils/markdown'
import { getTextFromParts } from '@renderer/utils/message/partsHelpers'
import { matchesSearchText } from '@renderer/utils/pinyin'
import { isWin } from '@renderer/utils/platform'
import { applyOptimisticOrder } from '@renderer/utils/resourceEntity'
import { cn } from '@renderer/utils/style'
import { isProtectedBuiltinAgentRole } from '@shared/ai/builtinAgent'
import { type AgentEntity, AgentTypeSchema } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

const logger = loggerService.withContext('MinimalAgentList')
const sessionMessagesPath = '/agent-sessions/:sessionId/messages'

function AgentResultPreview({ id, sessionId, enabled }: { id: string; sessionId?: string; enabled: boolean }) {
  const { t } = useTranslation()
  const params = { sessionId: sessionId ?? '' }
  const canReadPreview = enabled && !!sessionId
  const { data, isLoading, refetch } = useQuery(sessionMessagesPath, {
    enabled: canReadPreview,
    params,
    query: { limit: 20, deferToolOutputs: true },
    swrOptions: { keepPreviousData: !enabled, dedupingInterval: 0 }
  })
  useDataChange(canReadPreview ? sessionMessagesPath : [], () => void refetch(), { routeParams: params })

  let preview = ''
  for (const message of data?.items ?? []) {
    if (message.role !== 'assistant' || message.status !== 'success') continue
    preview = markdownToPlainText(getTextFromParts(message.data.parts ?? []))
      .replace(/\s+/g, ' ')
      .trim()
    if (preview) break
  }

  return (
    <span id={id} className="truncate font-normal text-xs leading-4 text-muted-foreground">
      {preview || t(isLoading ? 'common.loading' : 'minimal.start_chat_prompt')}
    </span>
  )
}

function AgentRowContent({ agent, children }: { agent: AgentEntity; children?: ReactNode }) {
  return (
    <>
      <span className="flex shrink-0">{renderAgentEntityIcon('emoji', agent, undefined, 32)}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm leading-5" title={agent.name}>
          {agent.name}
        </span>
        {children}
      </span>
    </>
  )
}

type SessionSource = Pick<
  AgentSessionsSource,
  'sessions' | 'loadLatestSession' | 'isFullyLoaded' | 'reload' | 'error' | 'refreshError'
>

function SessionDrawerBody({
  agent,
  source,
  activeSessionId,
  onOpen
}: {
  agent: AgentEntity
  source: SessionSource
  activeSessionId: string | null
  onOpen: (target: AgentSessionEntity | 'new') => void
}) {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const dateTime = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }),
    [i18n.language]
  )
  const sessions = useMemo(
    () =>
      source.sessions
        .filter((session) => session.agentId === agent.id)
        .sort(compareConversationListItems({ by: 'lastActivityAt', direction: 'desc' }))
        .map((session) => ({
          session,
          title: session.name.trim() || dateTime.format(new Date(session.lastActivityAt)),
          bucket: getResourceTimeBucket(session.lastActivityAt)
        })),
    [agent.id, dateTime, source.sessions]
  )
  const search = query.trim()
  const groups = Map.groupBy(
    sessions.filter(({ title }) => matchesSearchText(title, search)),
    ({ bucket }) => bucket
  )
  const labels = {
    today: t('agent.session.group.today'),
    yesterday: t('agent.session.group.yesterday'),
    'this-week': t('agent.session.group.this_week'),
    earlier: t('agent.session.group.earlier')
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 px-5 pb-2">
        <SearchInput
          aria-label={t('chat.topics.search.title')}
          placeholder={t('chat.topics.search.placeholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery('')}
          clearLabel={t('globalSearch.clear')}
          containerClassName="h-8 min-w-0 flex-1 rounded-lg"
        />
        <Button size="sm" variant="outline" className="h-8 rounded-lg" onClick={() => onOpen('new')}>
          <NewConversationIcon size={16} />
          {t('chat.add.topic.title')}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-2.5 pb-4' }}>
        {source.error || source.refreshError ? (
          <div role="alert" className="flex items-center justify-center gap-2 p-3 text-sm text-muted-foreground">
            {t('agent.session.get.error.failed')}
            <Button size="sm" variant="ghost" onClick={() => void source.reload()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : !source.isFullyLoaded ? (
          <Skeleton className="h-10 w-full rounded-lg" />
        ) : groups.size === 0 ? (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">
            {t(search ? 'common.no_results' : 'history.records.empty.title')}
          </p>
        ) : null}
        {Array.from(groups, ([bucket, rows]) => (
          <section key={bucket}>
            <h3
              className={cn(
                RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className,
                RESOURCE_LIST_LABEL_CLASS,
                'flex items-center px-2.5 text-muted-foreground'
              )}>
              {labels[bucket]}
            </h3>
            <ul>
              {rows.map(({ session, title }) => {
                const selected = session.id === activeSessionId
                return (
                  <li key={session.id} className={cn(RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className, 'flex items-center')}>
                    <Button
                      variant="ghost"
                      className={cn(
                        'group w-full',
                        RESOURCE_LIST_VISUAL_ROW_CLASS,
                        selected ? RESOURCE_LIST_SELECTED_ROW_CLASS : RESOURCE_LIST_INTERACTIVE_ROW_CLASS
                      )}
                      aria-pressed={selected}
                      data-selected={selected || undefined}
                      onClick={() => onOpen(session)}>
                      <ResourceList.ItemTitle fade title={title}>
                        {title}
                      </ResourceList.ItemTitle>
                    </Button>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </ScrollArea>
    </>
  )
}

export function MinimalAgentList({
  source,
  dataEnabled = true,
  activeSessionId,
  onSelect,
  onCreate,
  onActiveAgentDeleted
}: {
  source: SessionSource
  dataEnabled?: boolean
  activeSessionId: string | null
  onSelect: (session: AgentSessionEntity, created: boolean) => void
  onCreate: (agentId: string) => Promise<AgentSessionEntity>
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
  const previewId = useId()
  const [drawerAgentId, setDrawerAgentId] = useState<string | null>(null)
  const [resolvingSession, setResolvingSession] = useState(false)
  const [isReordering, startReorder] = useTransition()
  const [pendingSelection, setPendingSelection] = useState<{
    from: string | null
    session: AgentSessionEntity
  } | null>(null)
  const pendingSession = pendingSelection?.from === activeSessionId ? pendingSelection.session : null
  const { pages, error: historyError } = useAgentSessionHistoryQuery(pendingSession?.id ?? '')
  const canShowSession = pages.length > 0 || !!historyError
  const opening = resolvingSession || !!pendingSession
  const { activateOwnerResource, cancelOwnerResourceActivation } = useOwnerResourceActivation<
    { agentId: string; target: 'latest' | 'new' | AgentSessionEntity },
    { session: AgentSessionEntity; created: boolean }
  >({
    loadResourceForOwner: async ({ agentId, target }) => {
      if (target === 'new') return null
      const session = target === 'latest' ? await source.loadLatestSession(agentId) : target
      return session ? { session, created: false } : null
    },
    createResourceForOwner: async ({ agentId }) => ({ session: await onCreate(agentId), created: true }),
    onActivateResource: ({ session, created }) => {
      if (created || session.id === activeSessionId) onSelect(session, created)
      else setPendingSelection({ from: activeSessionId, session })
    },
    onError: (error) => {
      logger.error('Failed to open agent conversation', error instanceof Error ? error : { error })
      toast.error(t('agent.session.get.error.failed'))
    }
  })

  // Navigation outside the sidebar can change the selection during an asynchronous lookup.
  useLayoutEffect(() => cancelOwnerResourceActivation, [activeSessionId, cancelOwnerResourceActivation])

  useEffect(() => {
    if (!pendingSelection) return
    if (!pendingSession) {
      setPendingSelection(null)
    } else if (canShowSession) {
      setPendingSelection(null)
      onSelect(pendingSession, false)
    }
  }, [canShowSession, onSelect, pendingSelection, pendingSession])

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
  const drawerAgent = availableAgents.find((agent) => agent.id === drawerAgentId)
  const latestSessions = useMemo(() => {
    const latest = new Map<string, AgentSessionEntity>()
    for (const session of source.sessions) {
      if (!session.agentId) continue
      const previous = latest.get(session.agentId)
      if (
        !previous ||
        session.lastActivityAt > previous.lastActivityAt ||
        (session.lastActivityAt === previous.lastActivityAt && session.id < previous.id)
      ) {
        latest.set(session.agentId, session)
      }
    }
    return latest
  }, [source.sessions])
  return (
    <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'flex flex-col gap-1.5 px-3 pt-1.5 pb-3' }}>
      {isLoading && agents.length === 0 && <Skeleton className="h-11 w-full rounded-lg" />}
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
        className="gap-1.5"
        disabled={orderedAgents.length < 2 || opening || isReordering || !!error}
        onReorder={handleReorder}
        renderDragOverlay={(agent) => (
          <div aria-hidden className="flex h-11 w-full min-w-0 items-center gap-2 rounded-lg bg-sidebar px-2 py-1">
            <AgentRowContent agent={agent} />
          </div>
        )}>
        {(agent, guardClick) => (
          <CommandContextMenu
            key={agent.id}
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
                run: () => setDrawerAgentId(agent.id)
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
            <Button
              type="button"
              data-dnd-row-control
              aria-label={agent.name}
              aria-describedby={`${previewId}-${agent.id}`}
              variant="ghost"
              aria-disabled={opening || undefined}
              aria-pressed={activeAgentId === agent.id}
              className="h-11 w-full min-w-0 justify-start gap-2 rounded-lg px-2 py-1 text-left transition-[color] focus-visible:inset-ring-1 focus-visible:inset-ring-sidebar-ring aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-sidebar-accent-foreground"
              onClick={guardClick(agent.id, async () => {
                if (opening) return
                setResolvingSession(true)
                try {
                  await activateOwnerResource({ agentId: agent.id, target: 'latest' })
                } finally {
                  setResolvingSession(false)
                }
              })}>
              <AgentRowContent agent={agent}>
                <AgentResultPreview
                  id={`${previewId}-${agent.id}`}
                  sessionId={latestSessions.get(agent.id)?.id}
                  enabled={dataEnabled}
                />
              </AgentRowContent>
            </Button>
          </CommandContextMenu>
        )}
      </SidebarSortableList>
      <PageSidePanel
        open={!!drawerAgent}
        onClose={() => setDrawerAgentId(null)}
        title={
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0">{t('minimal.session_list')}</span>
            <span className="truncate text-sm font-normal text-muted-foreground">{drawerAgent?.name}</span>
          </span>
        }
        closeLabel={t('common.close')}
        contentClassName={cn(
          '[-webkit-app-region:no-drag]',
          isWin && 'top-[calc(env(titlebar-area-height,0px)+0.75rem)]'
        )}
        bodyClassName="flex min-h-0 flex-col space-y-0 px-0 pt-2 pb-0">
        {drawerAgent && (
          <SessionDrawerBody
            key={drawerAgent.id}
            agent={drawerAgent}
            source={source}
            activeSessionId={activeSessionId}
            onOpen={(target) => {
              setDrawerAgentId(null)
              void activateOwnerResource({ agentId: drawerAgent.id, target })
            }}
          />
        )}
      </PageSidePanel>
    </ScrollArea>
  )
}
