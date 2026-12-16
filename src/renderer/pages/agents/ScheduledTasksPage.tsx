import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { lazy, Suspense, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  EmptyState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { ConversationNavigationPane } from '@renderer/components/chat/shell/ConversationNavigationPane'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { McpEventTriggersPanel } from '@renderer/components/McpEventTriggersPanel'
import {
  formatTaskCardTime,
  TASK_RUN_STATUS_KEYS,
  TaskRunSummaryLine
} from '@renderer/components/ScheduledTask/TaskRunSummaryLine'
import { useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useTaskConversation } from '@renderer/hooks/agent/useTaskConversation'
import { TASKS_PAGE_LIMIT, useAllTasks, useCreateTask, useTask } from '@renderer/hooks/agent/useTasks'
import { useCommandHandler } from '@renderer/hooks/command'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useConversationLocateRequest } from '@renderer/hooks/useConversationLocateRequest'
import { useConversationShellPaneState } from '@renderer/hooks/useConversationShellPaneState'
import { toast } from '@renderer/services/toast'
import type { AppRouter } from '@renderer/types/router'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import AgentChat from './AgentChat'
import { McpEventTriggerDetailView } from './components/McpEventTriggerDetailView'
import { ScheduledTaskGroup } from './components/ScheduledTaskSidebar'
import { useAgentConversationBootstrap } from './useAgentConversationBootstrap'

const SelectableTaskFormDialog = lazy(() =>
  import('@renderer/components/ScheduledTask/SelectableTaskFormDialog').then((module) => ({
    default: module.SelectableTaskFormDialog
  }))
)
const routeApi = getRouteApi('/app/scheduled-tasks')

export default function ScheduledTasksPage() {
  const { t } = useTranslation()
  const { taskId, runId, notificationId } = routeApi.useSearch<AppRouter>()
  const navigate = useNavigate()
  const active = useAllTasks('active')
  const paused = useAllTasks(['paused', 'missed'])
  const completed = useAllTasks('completed')
  const { task, error: taskError, isLoading: taskLoading, refetch: refreshTask } = useTask(taskId ?? null)
  const selectedTask = task?.id === taskId && !taskError ? task : null
  const { data: notification, error: notificationError } = useQuery('/notifications/:id', {
    params: { id: notificationId ?? '' },
    enabled: !!notificationId,
    swrOptions: { shouldRetryOnError: false }
  })
  const conversation = useTaskConversation(selectedTask, runId)
  const selectedRun = conversation.result?.selectedRun
  const explicitRun = runId && selectedRun?.id === runId ? selectedRun : undefined
  const resultError =
    selectedTask &&
    (runId ? !explicitRun || explicitRun.status === 'failed' : selectedTask.runSummary?.status === 'failed') &&
    notificationId &&
    notification?.id === notificationId &&
    !notificationError &&
    notification.target?.kind === 'scheduled-task' &&
    notification.target.taskId === selectedTask.id &&
    (!notification.target.runId || notification.target.runId === runId)
      ? notification.target.result?.errorSummary
      : undefined
  const runHint =
    resultError ??
    explicitRun?.error ??
    ((explicitRun?.status ?? selectedTask?.runSummary?.status) === 'skipped' && selectedRun?.status === 'skipped'
      ? selectedRun.result
      : null)
  const bootstrap = useAgentConversationBootstrap({
    session: conversation.session,
    sessionLoading: conversation.sessionLoading,
    sessionSource: conversation.session ? 'query' : 'none'
  })
  const currentTabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const { locateMessageId, locateToEnd, clearLocate } = useConversationLocateRequest({
    navigationTabId: currentTabId ?? undefined,
    activeConversationId: conversation.result?.session?.id,
    visibleConversationId: bootstrap.session?.id
  })
  const [paneOpen, setPaneOpen] = usePreference('topic.tab.show')
  const shell = useConversationShellPaneState({ persistedPaneOpen: paneOpen, setPersistedPaneOpen: setPaneOpen })
  useCommandHandler('app.sidebar.toggle', shell.toggleShellPane, { enabled: isActiveTab })
  // Keep the lazy form mounted after first use so Dialog can finish its exit animation.
  const [createOpen, setCreateOpen] = useState<boolean>()
  const [selectedEventSub, setSelectedEventSub] = useState<McpEventSubscriptionSummary | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const creatingConversation = useRef(false)
  const { createTask } = useCreateTask()
  const { trigger: createConversation } = useMutation('POST', '/agent-sessions', {
    refresh: ['/agent-sessions', '/agent-workspaces']
  })
  const ids = useMemo(
    () =>
      [
        ...new Set([
          ...active.tasks.map((item) => item.agentId),
          ...paused.tasks.map((item) => item.agentId),
          ...completed.tasks.map((item) => item.agentId),
          ...(selectedEventSub ? [selectedEventSub.agentId] : [])
        ])
      ].sort(),
    [active.tasks, paused.tasks, completed.tasks, selectedEventSub]
  )
  const { data: owners } = useQuery('/agents', { query: { ids, limit: 3 * TASKS_PAGE_LIMIT }, enabled: ids.length > 0 })
  const names = useMemo(() => new Map(owners?.items.map((agent) => [agent.id, agent.name])), [owners])
  const {
    data: availableAgents,
    isLoading: agentsLoading,
    error: agentsError,
    refetch: refreshAgents
  } = useQuery('/agents', {
    query: { limit: 500 },
    enabled: createOpen === true
  })
  const selectTask = (id: string) => {
    setSelectedEventSub(null)
    void navigate({ to: '/app/scheduled-tasks', search: { taskId: id }, replace: true })
  }
  const selectEventSubscription = (sub: McpEventSubscriptionSummary) => {
    setSelectedEventSub(sub)
    if (taskId || runId) {
      void navigate({ to: '/app/scheduled-tasks', search: {}, replace: true })
    }
  }
  const startNewTaskConversation = async (agentId: string) => {
    if (creatingConversation.current) return
    creatingConversation.current = true
    try {
      const session = await createConversation({ body: { agentId, name: '', workspace: { type: 'system' } } })
      await navigate({ to: '/app/agents', search: { sessionId: session.id } })
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('agent.session.create.error.failed')))
    } finally {
      creatingConversation.current = false
    }
  }
  const selectRun = (id: string) => {
    if (taskId) void navigate({ to: '/app/scheduled-tasks', search: { taskId, runId: id }, replace: true })
  }
  const handleTaskDeleted = async (id: string) => {
    if (taskId === id) await navigate({ to: '/app/scheduled-tasks', search: {}, replace: true })
  }
  const changeCreateOpen = (open: boolean) => {
    setCreateOpen(open)
    if (!open) requestAnimationFrame(() => triggerRef.current?.focus())
  }
  // The pane content clips its children, so half of the pane padding sits inside it as room for focus halos.
  const pane = (
    <ConversationNavigationPane className="border-r-[0.5px] border-border p-[3px] text-foreground">
      <ResourceList.Header className="px-[3px] pt-[3px]">
        <ResourceList.HeaderItem
          ref={triggerRef}
          icon={<Plus />}
          label={t('scheduledTasks.add')}
          onClick={() => setCreateOpen(true)}
        />
      </ResourceList.Header>
      <div className="min-h-0 flex-1 scroll-py-[3px] overflow-y-auto px-[3px] pt-px pb-3">
        {(
          [
            ['active', active],
            ['paused', paused],
            ['completed', completed]
          ] as const
        ).map(([status, source]) => (
          <ScheduledTaskGroup
            key={status}
            status={status}
            source={source}
            selectedTaskId={taskId}
            agents={names}
            onSelect={selectTask}
            onDeleted={handleTaskDeleted}
          />
        ))}
        <McpEventTriggersPanel
          selectedSubscriptionId={!taskId ? selectedEventSub?.id : null}
          agentNames={names}
          onSelect={selectEventSubscription}
          onDeleted={(subId) => {
            if (selectedEventSub?.id === subId) setSelectedEventSub(null)
          }}
          onSubscriptionUpdated={(updated) => {
            setSelectedEventSub((current) => (current?.id === updated.id ? updated : current))
          }}
        />
      </div>
    </ConversationNavigationPane>
  )
  const activeEventDetail = !taskId ? selectedEventSub : null
  const toolbar = (
    <div className="flex min-h-(--navbar-height) flex-wrap items-center gap-2 px-3 py-1.5">
      <ConversationSidebarToggleButton sidebarOpen={shell.shellPaneOpen} onSidebarToggle={shell.toggleShellPane} />
      <span className="min-w-0 flex-1 truncate text-sm font-medium">
        {activeEventDetail
          ? `${activeEventDetail.serverName} · ${activeEventDetail.eventName}`
          : (selectedTask?.name ?? t('settings.scheduledTasks.title'))}
      </span>
      {(explicitRun || (!runId && selectedTask?.runSummary)) && (
        <Tooltip content={runHint} placement="bottom" asChild>
          <span className="text-xs" tabIndex={runHint ? 0 : undefined}>
            {explicitRun
              ? t(TASK_RUN_STATUS_KEYS[explicitRun.status])
              : selectedTask?.runSummary && <TaskRunSummaryLine summary={selectedTask.runSummary} />}
          </span>
        </Tooltip>
      )}
      {conversation.result && (!!conversation.result.logs.length || !!selectedRun) && (
        <Select value={runId ?? conversation.result.runId ?? ''} onValueChange={selectRun}>
          <SelectTrigger className="w-auto max-w-full" aria-label={t('scheduledTasks.conversation')}>
            <SelectValue placeholder={t('scheduledTasks.conversation')} />
          </SelectTrigger>
          <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))]">
            {runId && conversation.result.startedAt && !conversation.result.logs.some((log) => log.id === runId) && (
              <SelectItem value={runId}>{formatTaskCardTime(conversation.result.startedAt)}</SelectItem>
            )}
            {conversation.result.logs.map((log) => (
              <SelectItem key={log.id} value={log.id}>
                {formatTaskCardTime(log.startedAt)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {conversation.newerRunId && (
        <Button size="sm" variant="outline" onClick={() => selectRun(conversation.newerRunId!)}>
          {t('scheduledTasks.latest')}
        </Button>
      )}
      {conversation.hasMore && (
        <Button variant="ghost" size="sm" disabled={conversation.loading} onClick={() => void conversation.loadMore()}>
          {t('scheduledTasks.older')}
        </Button>
      )}
    </div>
  )
  const pending = taskLoading || conversation.loading || conversation.sessionLoading
  const error = taskError ?? conversation.error
  const waitingForFirstRun =
    (selectedTask?.status === 'active' || selectedTask?.status === 'paused') &&
    !selectedTask.runSummary &&
    !conversation.result?.total
  const empty = (
    <div
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground"
      role={error ? 'alert' : 'status'}>
      {!error && !pending && !taskId ? (
        <EmptyState title={t('scheduledTasks.select')} />
      ) : (
        <p>
          {error
            ? t('scheduledTasks.unavailable')
            : pending
              ? t('common.loading')
              : conversation.hasMore
                ? t('scheduledTasks.moreHistory')
                : waitingForFirstRun
                  ? t('agent.tasks.reuseSession.pending')
                  : t('scheduledTasks.noConversation')}
        </p>
      )}
      {!!error && resultError && <p className="whitespace-pre-wrap break-words">{resultError}</p>}
      {!!error && (
        <Button
          variant="outline"
          onClick={() => {
            void refreshTask()
            conversation.retry()
          }}>
          {t('common.retry')}
        </Button>
      )}
      {conversation.hasMore && (
        <Button variant="outline" disabled={conversation.loading} onClick={() => void conversation.loadMore()}>
          {t('scheduledTasks.older')}
        </Button>
      )}
    </div>
  )
  const storedResult =
    selectedRun && !error && !pending ? (
      <div className="h-full min-h-0 overflow-y-auto p-6 text-sm select-text">
        <p className="mb-4 text-muted-foreground">{t('scheduledTasks.noConversation')}</p>
        <p>
          {t('agent.tasks.logs.runAt')}: {formatTaskCardTime(selectedRun.startedAt)}
        </p>
        <p>
          {t('agent.tasks.logs.status')}: {t(TASK_RUN_STATUS_KEYS[selectedRun.status])}
        </p>
        {selectedRun.result !== null && (
          <section className="mt-4">
            <h2>{t('agent.tasks.logs.result')}</h2>
            <p className="whitespace-pre-wrap break-words">{selectedRun.result}</p>
          </section>
        )}
        {(resultError || selectedRun.error !== null) && (
          <section className="mt-4">
            <h2>{t('common.error')}</h2>
            <p className="whitespace-pre-wrap break-words">{resultError ?? selectedRun.error}</p>
          </section>
        )}
        {selectedRun.result === null && selectedRun.error === null && !resultError && (
          <p className="mt-4">{t('scheduledTasks.noStoredResult')}</p>
        )}
      </div>
    ) : (
      empty
    )
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <AgentChat
        conversationBootstrap={bootstrap}
        locateMessageId={locateMessageId}
        locateToEnd={locateToEnd}
        onLocateMessageHandled={clearLocate}
        pane={pane}
        paneOpen={shell.shellPaneOpen}
        panePosition="left"
        onPaneCollapse={() => shell.setShellPaneOpenManually(false)}
        onPaneAutoCollapseChange={shell.handlePaneAutoCollapseChange}
        paneManualToggle={shell.paneManualToggle}
        showResourceListControls={false}
        onStartNewTaskConversation={(agentId) => void startNewTaskConversation(agentId)}
        conversationToolbar={toolbar}
        centerSurface={
          activeEventDetail
            ? {
                content: (
                  <McpEventTriggerDetailView
                    subscription={activeEventDetail}
                    agentName={names.get(activeEventDetail.agentId)}
                    onOpenSession={(sid) => void navigate({ to: '/app/agents', search: { sessionId: sid } })}
                    onDeleted={(subId) => {
                      if (selectedEventSub?.id === subId) setSelectedEventSub(null)
                    }}
                  />
                )
              }
            : !conversation.session
              ? { content: storedResult }
              : null
        }
      />
      {conversation.session && !!error && (
        <div role="alert" className="flex items-center gap-2 px-3 py-1 text-sm">
          {t('agent.tasks.logs.loadError')}
          <Button variant="ghost" onClick={conversation.retry}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {createOpen !== undefined && (
        <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
          <SelectableTaskFormDialog
            agentNotice={
              !agentsLoading &&
              (agentsError || !availableAgents?.items.length) && (
                <div role="status" className="flex items-center gap-2 p-3">
                  {agentsError ? t('agent.tasks.error.loadFailed') : t('settings.scheduledTasks.noAgents')}
                  {agentsError ? (
                    <Button onClick={() => void refreshAgents()}>{t('common.retry')}</Button>
                  ) : (
                    <Button
                      onClick={() => {
                        changeCreateOpen(false)
                        void navigate({ to: '/app/agents' })
                      }}>
                      {t('title.work')}
                    </Button>
                  )}
                </div>
              )
            }
            open={createOpen}
            agents={availableAgents?.items ?? []}
            onOpenChange={changeCreateOpen}
            onCreate={async (agentId, form) => {
              const created = await createTask(agentId, form)
              if (!created) return false
              selectTask(created.id)
              return true
            }}
          />
        </Suspense>
      )}
    </div>
  )
}
