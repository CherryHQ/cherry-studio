import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { History, Plus } from 'lucide-react'
import { lazy, type ReactNode, Suspense, use, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { ConversationBackButton } from '@renderer/components/chat/shell/ConversationBackButton'
import { ConversationNavigationPane } from '@renderer/components/chat/shell/ConversationNavigationPane'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { useMarkConversationRead } from '@renderer/components/ConversationNotificationRuntime'
import { ActivityLifecycleContext } from '@renderer/components/layout/KeepAliveActivity'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useTaskRunAttention, useTaskRuns } from '@renderer/hooks/agent/useTaskRuns'
import { TASKS_PAGE_LIMIT, useAllTasks, useCreateTask, useTask } from '@renderer/hooks/agent/useTasks'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { useConversationShellPaneState } from '@renderer/hooks/useConversationShellPaneState'
import type { AppRouter } from '@renderer/types/router'
import { isEmoji } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { AgentTaskRunListItem } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

import { RunProcessDialog, TaskRunIndicator } from './components/ScheduledTaskRuns'
import { ScheduledTaskGroup } from './components/ScheduledTaskSidebar'
import { RecentRunsFilter, RecentRunsView, TaskDetailActions, TaskDetailView } from './components/ScheduledTaskViews'

const AgentConversation = lazy(() => import('./AgentConversation'))
const SelectableTaskFormDialog = lazy(() =>
  import('@renderer/components/ScheduledTask/SelectableTaskFormDialog').then((module) => ({
    default: module.SelectableTaskFormDialog
  }))
)
const routeApi = getRouteApi('/app/scheduled-tasks')

export default function ScheduledTasksPage() {
  const { t } = useTranslation()
  const { taskId, runId } = routeApi.useSearch<AppRouter>()
  const navigate = useNavigate()
  const mode = taskId ? 'task' : 'recent'
  const active = useAllTasks('active')
  const paused = useAllTasks(['paused', 'missed'])
  const completed = useAllTasks('completed')
  const { task, error: taskError, isLoading: taskLoading, refetch: refreshTask } = useTask(taskId ?? null)
  const selectedTask = task?.id === taskId && !taskError ? task : null
  const [filter, setFilter] = useState<AgentTaskRunFilter>('all')
  const recent = useTaskRuns({ filter, enabled: mode === 'recent' })
  const taskRuns = useTaskRuns({ taskId, includeRunId: runId, enabled: mode === 'task' })
  const attention = useTaskRunAttention()
  const hasMoreActiveTasks = (active.total ?? active.tasks.length) > active.tasks.length
  const { data: upcomingQuery, refetch: refetchUpcoming } = useQuery('/agent-tasks', {
    query: { status: 'active', sortBy: 'nextRun', limit: 3 },
    enabled: mode === 'recent' && hasMoreActiveTasks,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange('/agent-tasks', () => {
    if (mode === 'recent' && hasMoreActiveTasks) void refetchUpcoming()
  })
  const upcoming = useMemo(
    () =>
      (hasMoreActiveTasks ? (upcomingQuery?.items ?? []) : active.tasks)
        .filter((item) => item.nextRun)
        .sort((a, b) => new Date(a.nextRun!).getTime() - new Date(b.nextRun!).getTime())
        .slice(0, 3),
    [active.tasks, hasMoreActiveTasks, upcomingQuery?.items]
  )

  const allTasks = useMemo(
    () => [...active.tasks, ...paused.tasks, ...completed.tasks],
    [active.tasks, paused.tasks, completed.tasks]
  )
  const tasksById = useMemo(() => {
    const map = new Map(allTasks.map((item) => [item.id, item]))
    if (selectedTask) map.set(selectedTask.id, selectedTask)
    return map
  }, [allTasks, selectedTask])
  const ids = useMemo(
    () => [...new Set([...allTasks, ...upcoming].map((item) => item.agentId))].sort(),
    [allTasks, upcoming]
  )
  const { data: owners } = useQuery('/agents', {
    query: { ids, limit: Math.max(3 * TASKS_PAGE_LIMIT, ids.length) },
    enabled: ids.length > 0
  })
  const names = useMemo(() => new Map(owners?.items.map((agent) => [agent.id, agent.name])), [owners])
  const agentLabels = useMemo(
    () =>
      new Map<string, ReactNode>(
        owners?.items.map((agent) => {
          const avatar = agent.configuration?.avatar
          return [agent.id, avatar && isEmoji(avatar) ? `${avatar} ${agent.name}` : agent.name]
        })
      ),
    [owners]
  )
  const unreadByTask = useMemo(
    () => new Map(attention?.unread.map((entry) => [entry.taskId, entry.count])),
    [attention]
  )
  const runningTasks = useMemo(() => new Set(attention?.running.map((run) => run.taskId)), [attention])
  const unreadTotal = attention?.unread.reduce((sum, entry) => sum + entry.count, 0) ?? 0

  const [clickedProcessRun, setProcessRun] = useState<AgentTaskRunListItem | null>(null)
  // The dialog follows the run as it settles; the clicked copy stands in once the run leaves the list.
  const processRun = clickedProcessRun
    ? ([...recent.runs, ...taskRuns.runs].find((run) => run.id === clickedProcessRun.id) ?? clickedProcessRun)
    : null
  const isActiveTab = useIsActiveTab()
  const [openedConversation, setConversation] = useState<{
    source: 'bound' | 'report'
    sessionId: string
    taskId: string
    title: string
    messageId?: string
  } | null>(null)
  const activity = use(ActivityLifecycleContext)
  const bindingWatcher = useRef<{
    target: NonNullable<typeof openedConversation>
    dispose: () => void
    cancelSuspended?: () => void
  } | null>(null)

  useEffect(() => {
    const target = openedConversation
    if (target?.source !== 'bound') {
      bindingWatcher.current?.dispose()
      return
    }

    if (bindingWatcher.current?.target === target) {
      bindingWatcher.current.cancelSuspended?.()
      bindingWatcher.current.cancelSuspended = undefined
    } else {
      bindingWatcher.current?.dispose()
      const dispose = () => {
        if (bindingWatcher.current?.dispose !== dispose) return
        bindingWatcher.current.cancelSuspended?.()
        bindingWatcher.current = null
        unsubscribe()
      }
      const invalidate = () => {
        if (bindingWatcher.current?.dispose !== dispose) return
        dispose()
        setConversation((current) => (current === target ? null : current))
      }
      const unsubscribe = dataApiService.onDataChanged(['/agent-sessions', '/agent-tasks/:taskId'], (effects) => {
        const taskChanged = effects.some(
          (effect) =>
            effect.endpoint === '/agent-tasks/:taskId' &&
            (!effect.entityIds || effect.entityIds.includes(target.taskId))
        )
        if (!taskChanged) return

        // AgentTaskService.notifyReadModelChange includes the session projection for link changes.
        // A refetch alone can miss an unbind followed by a rebind to the same session.
        const sessionLinksChanged = effects.some(
          (effect) => effect.endpoint === '/agent-sessions' && effect.kind === 'projection' && !effect.entityIds
        )
        if (sessionLinksChanged) {
          invalidate()
        } else if (activity?.isHidden()) {
          // Session removal can publish the task separately while useTask is suspended.
          void dataApiService.get(`/agent-tasks/${target.taskId}`).then(
            (latest) => {
              if (!latest.reuseSession || latest.reuseSessionId !== target.sessionId) invalidate()
            },
            (error) => {
              if (isDataApiNotFoundError(error)) invalidate()
            }
          )
        }
      })
      bindingWatcher.current = { target, dispose }
    }

    const watcher = bindingWatcher.current
    return () => {
      if (bindingWatcher.current !== watcher) return
      if (activity?.isHidden()) watcher.cancelSuspended = activity.onSuspendedCleanup(watcher.dispose)
      else watcher.dispose()
    }
  }, [activity, openedConversation])

  const conversationTask = openedConversation ? tasksById.get(openedConversation.taskId) : undefined
  const bindingChanged =
    openedConversation?.source === 'bound' &&
    conversationTask !== undefined &&
    (!conversationTask.reuseSession || conversationTask.reuseSessionId !== openedConversation.sessionId)
  const conversation = bindingChanged ? null : openedConversation
  // Rebinding the same session later should not reopen it.
  useEffect(() => {
    if (bindingChanged) setConversation(null)
  }, [bindingChanged])

  const conversationTitle = conversation
    ? (conversationTask?.name ??
      [...recent.runs, ...taskRuns.runs].find((run) => run.scheduleId === conversation.taskId)?.taskName ??
      conversation.title)
    : undefined
  useMarkConversationRead('agent', isActiveTab ? conversation?.sessionId : undefined)
  // <Activity> re-runs effects when the tab returns, even without a route change.
  const conversationRouteRef = useRef({ taskId, runId })
  useEffect(() => {
    if (conversationRouteRef.current.taskId === taskId && conversationRouteRef.current.runId === runId) return
    conversationRouteRef.current = { taskId, runId }
    setConversation(null)
  }, [taskId, runId])
  const [paneOpen, setPaneOpen] = usePreference('topic.tab.show')
  const shell = useConversationShellPaneState({ persistedPaneOpen: paneOpen, setPersistedPaneOpen: setPaneOpen })
  useCommandHandler('app.sidebar.toggle', shell.toggleShellPane, { enabled: isActiveTab })

  // Keep the lazy form mounted after first use so Dialog can finish its exit animation.
  const [createOpen, setCreateOpen] = useState<boolean>()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const { createTask } = useCreateTask()
  const {
    data: availableAgents,
    isLoading: agentsLoading,
    error: agentsError,
    refetch: refreshAgents
  } = useQuery('/agents', {
    query: { limit: 500 },
    enabled: createOpen === true
  })

  const showRecent = () => {
    setConversation(null)
    void navigate({ to: '/app/scheduled-tasks', search: {}, replace: true })
  }
  const selectTask = (id: string) => {
    setConversation(null)
    void navigate({ to: '/app/scheduled-tasks', search: { taskId: id }, replace: true })
  }
  const viewConversation = (run: AgentTaskRunListItem, conversationId: string) => {
    const isReport = conversationId === run.reportSessionId
    setConversation({
      source: isReport ? 'report' : 'bound',
      sessionId: conversationId,
      taskId: run.scheduleId,
      title: run.taskName,
      messageId: isReport ? (run.reportMessageId ?? undefined) : undefined
    })
  }
  const handleTaskDeleted = async (id: string) => {
    if (taskId === id) await navigate({ to: '/app/scheduled-tasks', search: {}, replace: true })
  }
  const changeCreateOpen = (open: boolean) => {
    setCreateOpen(open)
    if (!open) requestAnimationFrame(() => triggerRef.current?.focus())
  }
  const listProps = {
    tasks: tasksById,
    agentLabels,
    onViewConversation: viewConversation,
    onViewProcess: setProcessRun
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
        <Button
          variant="ghost"
          aria-pressed={mode === 'recent'}
          className={cn(
            'mb-1 h-9 w-full justify-start gap-2 rounded-lg px-2.5 text-[13px] font-normal shadow-none',
            mode === 'recent'
              ? 'bg-resource-list-row-selected font-medium text-resource-list-row-selected-foreground hover:bg-resource-list-row-selected'
              : 'hover:bg-resource-list-row-hover'
          )}
          onClick={showRecent}>
          <History aria-hidden className="size-4 text-muted-foreground" />
          <span className="flex-1 text-left">{t('scheduledTasks.recent.title')}</span>
          {unreadTotal > 0 && (
            <span
              className="min-w-4.5 rounded-full bg-secondary px-1.5 text-center text-[11px] leading-4.5 font-medium text-secondary-foreground tabular-nums"
              aria-label={t('scheduledTasks.recent.unread', { count: unreadTotal })}>
              {unreadTotal}
            </span>
          )}
        </Button>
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
            renderIndicator={(item) => (
              <TaskRunIndicator task={item} running={runningTasks.has(item.id)} unread={!!unreadByTask.get(item.id)} />
            )}
          />
        ))}
      </div>
    </ConversationNavigationPane>
  )

  const toggle = (
    <ConversationSidebarToggleButton sidebarOpen={shell.shellPaneOpen} onSidebarToggle={shell.toggleShellPane} />
  )
  const toolbarClass = 'flex min-h-(--navbar-height) flex-wrap items-center gap-2 px-3 py-1.5'
  let toolbar: ReactNode
  let center: ReactNode
  if (mode === 'recent') {
    toolbar = (
      <div className={toolbarClass}>
        {toggle}
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{t('scheduledTasks.recent.title')}</h1>
        <RecentRunsFilter value={filter} onChange={setFilter} />
      </div>
    )
    center = (
      <RecentRunsView
        runs={recent.runs}
        upcoming={upcoming}
        hasMore={recent.hasMore}
        loading={recent.isLoading}
        error={recent.error}
        onRetry={() => void recent.refetch()}
        onLoadMore={recent.loadMore}
        {...listProps}
      />
    )
  } else {
    toolbar = (
      <div className={toolbarClass}>
        {toggle}
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{selectedTask?.name}</h1>
        {selectedTask && (
          <TaskDetailActions
            task={selectedTask}
            agentName={names.get(selectedTask.agentId) ?? selectedTask.agentId}
            onDeleted={() => handleTaskDeleted(selectedTask.id)}
          />
        )}
      </div>
    )
    center = selectedTask ? (
      <TaskDetailView
        task={selectedTask}
        agentLabel={agentLabels.get(selectedTask.agentId) ?? selectedTask.agentId}
        runs={taskRuns.runs}
        focusRunId={runId}
        hasMore={taskRuns.hasMore}
        loading={taskRuns.isLoading}
        error={taskRuns.error}
        onRetry={() => void taskRuns.refetch()}
        onLoadMore={taskRuns.loadMore}
        onOpenConversation={(sessionId) =>
          setConversation({ source: 'bound', sessionId, taskId: selectedTask.id, title: selectedTask.name })
        }
        {...listProps}
      />
    ) : (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground"
        role={taskError ? 'alert' : 'status'}>
        <p>{taskError ? t('scheduledTasks.unavailable') : taskLoading ? t('common.loading') : null}</p>
        {!!taskError && (
          <Button variant="outline" onClick={() => void refreshTask()}>
            {t('common.retry')}
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <ConversationShell
        pane={pane}
        paneOpen={shell.shellPaneOpen}
        panePosition="left"
        onPaneCollapse={() => shell.setShellPaneOpenManually(false)}
        onPaneAutoCollapseChange={shell.handlePaneAutoCollapseChange}
        paneManualToggle={shell.paneManualToggle}
        topBar={
          conversation ? (
            <div className={toolbarClass}>
              {toggle}
              <ConversationBackButton onClick={() => setConversation(null)} />
              <h1 className="min-w-0 truncate text-sm font-medium">{conversationTitle}</h1>
              <span className="text-muted-foreground">/</span>
              <span className="text-sm text-muted-foreground">{t('agent.tasks.runMode.conversation.label')}</span>
            </div>
          ) : (
            toolbar
          )
        }
        center={
          <>
            {/* Keep the list mounted so Back preserves the loaded pages and scroll position. */}
            <div className="h-full min-h-0" hidden={!!conversation}>
              {center}
            </div>
            {conversation && (
              <Suspense fallback={<p role="status">{t('common.loading')}</p>}>
                <AgentConversation
                  key={conversation.sessionId}
                  sessionId={conversation.sessionId}
                  initialMessageId={conversation.messageId}
                  hideNavbar
                  unavailable={
                    <p className="m-auto text-sm text-muted-foreground" role="alert">
                      {t('scheduledTasks.unavailable')}
                    </p>
                  }
                />
              </Suspense>
            )}
          </>
        }
      />
      <RunProcessDialog run={processRun} onClose={() => setProcessRun(null)} />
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
