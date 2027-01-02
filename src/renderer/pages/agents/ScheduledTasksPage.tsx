import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { History, Plus } from 'lucide-react'
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { MessageListInitialLoading } from '@renderer/components/chat/messages/layout/MessageListLoading'
import { ScheduledRunNavigationContext } from '@renderer/components/chat/messages/ScheduledRunNavigationContext'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { ConversationBackButton } from '@renderer/components/chat/shell/ConversationBackButton'
import { ConversationNavigationPane } from '@renderer/components/chat/shell/ConversationNavigationPane'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { ConversationSidebarToggleButton } from '@renderer/components/chat/shell/ConversationSidebarToggleButton'
import { useMarkConversationRead } from '@renderer/components/ConversationNotificationRuntime'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useNavigateToWork } from '@renderer/hooks/agent/useNavigateToWork'
import { useTaskRunAttention, useTaskRuns } from '@renderer/hooks/agent/useTaskRuns'
import { TASKS_PAGE_LIMIT, useAllTasks, useCreateTask, useTask } from '@renderer/hooks/agent/useTasks'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { useConversationShellPaneState } from '@renderer/hooks/useConversationShellPaneState'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AppRouter } from '@renderer/types/router'
import { isEmoji } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'
import type { AgentTaskRunListItem, ScheduledTaskListItem } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

import { RunProcessDialog, TaskRunIndicator } from './components/ScheduledTaskRuns'
import { ScheduledTaskGroup } from './components/ScheduledTaskSidebar'
import { RecentRunsFilter, RecentRunsView, TaskDetailActions, TaskDetailView } from './components/ScheduledTaskViews'

const logger = loggerService.withContext('ScheduledTasksPage')
const AgentConversation = lazy(() => import('./AgentConversation'))
const SelectableTaskFormDialog = lazy(() =>
  import('@renderer/components/ScheduledTask/SelectableTaskFormDialog').then((module) => ({
    default: module.SelectableTaskFormDialog
  }))
)
const routeApi = getRouteApi('/app/scheduled-tasks')
let nextFocusRequestId = 0

type TaskConversation = {
  source: 'bound' | 'report'
  reuseRevision?: number
  sessionId: string
  taskId: string
  title: string
  messageId?: string
}

function hasBindingChanged(target: TaskConversation | null, task: ScheduledTaskListItem | undefined) {
  return (
    target?.source === 'bound' &&
    task !== undefined &&
    (!task.reuseSession ||
      task.reuseSessionId !== target.sessionId ||
      (target.reuseRevision !== undefined && task.reuseRevision !== target.reuseRevision))
  )
}

export default function ScheduledTasksPage() {
  const { t } = useTranslation()
  const { taskId, runId } = routeApi.useSearch<AppRouter>()
  const navigate = useNavigate()
  const navigateToWork = useNavigateToWork()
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
  const [openedConversation, setConversation] = useState<TaskConversation | null>(null)
  const conversationTask = openedConversation ? tasksById.get(openedConversation.taskId) : undefined
  const bindingChanged = hasBindingChanged(openedConversation, conversationTask)
  const conversation = bindingChanged ? null : openedConversation
  const conversationTitle = conversation
    ? (conversationTask?.name ??
      [...recent.runs, ...taskRuns.runs].find((run) => run.scheduleId === conversation.taskId)?.taskName ??
      conversation.title)
    : undefined
  useMarkConversationRead('agent', isActiveTab ? conversation?.sessionId : undefined)
  const mountedRef = useRef(true)
  const openRequestSeqRef = useRef(0)
  const pendingFocusRef = useRef<{ requestId: string; target: TaskConversation } | null>(null)
  const cancelPendingFocus = useCallback(() => {
    openRequestSeqRef.current += 1
    const pending = pendingFocusRef.current
    if (!pending) return
    const { requestId } = pending
    pendingFocusRef.current = null
    void ipcApi.request('navigation.cancel_focus_existing_conversation', { requestId }).catch(() => undefined)
  }, [])
  // Cancel discovery as soon as a binding change commits, before a late response can open the old session.
  useLayoutEffect(() => {
    const target = pendingFocusRef.current?.target
    if (target && hasBindingChanged(target, tasksById.get(target.taskId))) cancelPendingFocus()
  }, [cancelPendingFocus, tasksById])
  // Rebinding the same session later should not reopen it.
  useEffect(() => {
    if (bindingChanged) setConversation(null)
  }, [bindingChanged])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelPendingFocus()
    }
  }, [cancelPendingFocus])
  const closeConversation = useCallback(() => {
    cancelPendingFocus()
    setConversation(null)
  }, [cancelPendingFocus])
  // <Activity> re-runs effects when the tab returns, even without a route change.
  const conversationRouteRef = useRef({ taskId, runId })
  useEffect(() => {
    if (conversationRouteRef.current.taskId === taskId && conversationRouteRef.current.runId === runId) return
    conversationRouteRef.current = { taskId, runId }
    cancelPendingFocus()
    setConversation(null)
  }, [cancelPendingFocus, taskId, runId])
  useEffect(() => {
    if (!isActiveTab) cancelPendingFocus()
  }, [cancelPendingFocus, isActiveTab])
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
    closeConversation()
    void navigate({ to: '/app/scheduled-tasks', search: {}, replace: true })
  }
  const selectTask = (id: string) => {
    closeConversation()
    void navigate({ to: '/app/scheduled-tasks', search: { taskId: id }, replace: true })
  }
  const [focusSequence, setFocusSequence] = useState(0)
  const viewRun = useCallback(
    (id: string, targetRunId: string) => {
      if (taskId === id && runId === targetRunId) setFocusSequence((sequence) => sequence + 1)
      closeConversation()
      void navigate({ to: '/app/scheduled-tasks', search: { taskId: id, runId: targetRunId }, replace: true })
    },
    [closeConversation, navigate, taskId, runId]
  )
  const openConversation = (
    source: 'bound' | 'report',
    sessionId: string,
    taskId: string,
    title: string,
    messageId?: string | null,
    reuseRevision?: number
  ) => {
    // Reuse an already-detached window before opening the conversation inline in this tab.
    cancelPendingFocus()
    const requestSeq = openRequestSeqRef.current
    const requestId = `scheduled-task-focus:${++nextFocusRequestId}`
    const target = { source, reuseRevision, sessionId, taskId, title, messageId: messageId ?? undefined }
    pendingFocusRef.current = { requestId, target }
    const locateArgs = messageId ? { messageId } : {}
    void ipcApi
      .request('navigation.focus_existing_conversation', {
        requestId,
        target: { conversationType: 'agent', conversationId: sessionId },
        title,
        ...locateArgs
      })
      .then((focused) => {
        if (!mountedRef.current || openRequestSeqRef.current !== requestSeq) return
        pendingFocusRef.current = null
        if (!focused) setConversation(target)
      })
      .catch((error) => {
        if (!mountedRef.current || openRequestSeqRef.current !== requestSeq) return
        pendingFocusRef.current = null
        logger.error('Failed to focus an existing scheduled task conversation', error as Error)
        toast.errorFromException(error, { title: t('scheduledTasks.unavailable') })
      })
  }
  const viewConversation = (run: AgentTaskRunListItem, conversationId: string) => {
    const isReport = conversationId === run.reportSessionId
    openConversation(
      isReport ? 'report' : 'bound',
      conversationId,
      run.scheduleId,
      run.taskName,
      isReport ? run.reportMessageId : null,
      tasksById.get(run.scheduleId)?.reuseRevision
    )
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
    agentLabels: names,
    onViewConversation: viewConversation,
    onViewProcess: setProcessRun
  }

  const pane = (
    <ConversationNavigationPane className="border-r-[0.5px] border-border text-foreground">
      <ResourceList.Header className="pt-1.5">
        <ResourceList.HeaderItem
          ref={triggerRef}
          type="button"
          icon={<Plus aria-hidden />}
          label={t('scheduledTasks.add')}
          onClick={() => setCreateOpen(true)}
        />
      </ResourceList.Header>
      <ScrollArea className="flex-1" contentProps={{ className: 'px-1.5 pt-1 pb-3' }}>
        <Button
          variant="ghost"
          aria-pressed={mode === 'recent'}
          className={cn(
            'h-8 w-full justify-start gap-1.5 rounded-lg pr-2.5 pl-1.5 text-[13px] leading-5 font-normal shadow-none',
            mode === 'recent'
              ? 'bg-resource-list-row-selected font-medium text-resource-list-row-selected-foreground hover:bg-resource-list-row-selected'
              : 'text-foreground hover:bg-resource-list-row-hover'
          )}
          onClick={showRecent}>
          <ResourceList.ItemLeadingSlot>
            <History aria-hidden />
          </ResourceList.ItemLeadingSlot>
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
      </ScrollArea>
    </ConversationNavigationPane>
  )

  const toggle = (
    <ConversationSidebarToggleButton sidebarOpen={shell.shellPaneOpen} onSidebarToggle={shell.toggleShellPane} />
  )
  const toolbarClass = 'flex min-h-(--navbar-height) flex-wrap items-center gap-2 px-3 py-1.5'
  const owner = selectedTask && owners?.items.find((agent) => agent.id === selectedTask.agentId)
  const toolbar = (
    <div className={cn(toolbarClass, 'pl-2')}>
      <div className="flex min-w-0 flex-[1_1_9rem] items-center gap-2">
        {toggle}
        <h1 className="truncate text-[13px] leading-5 font-medium" title={selectedTask?.name}>
          {mode === 'recent' ? t('scheduledTasks.recent.title') : selectedTask?.name}
        </h1>
      </div>
      {mode === 'recent' ? (
        <RecentRunsFilter value={filter} onChange={setFilter} />
      ) : (
        selectedTask && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
            <TaskDetailActions
              task={selectedTask}
              agentName={owner?.name ?? selectedTask.agentId}
              onDeleted={() => handleTaskDeleted(selectedTask.id)}
            />
          </div>
        )
      )}
    </div>
  )
  let center: ReactNode
  if (mode === 'recent') {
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
    const avatar = owner?.configuration?.avatar
    center = selectedTask ? (
      <TaskDetailView
        task={selectedTask}
        agentLabel={
          owner && avatar && isEmoji(avatar) ? `${avatar} ${owner.name}` : (owner?.name ?? selectedTask.agentId)
        }
        runs={taskRuns.runs}
        focusRunId={runId}
        focusSequence={focusSequence}
        hasMore={taskRuns.hasMore}
        loading={taskRuns.isLoading}
        error={taskRuns.error}
        onRetry={() => void taskRuns.refetch()}
        onLoadMore={taskRuns.loadMore}
        onOpenConversation={(sessionId) =>
          openConversation('bound', sessionId, selectedTask.id, selectedTask.name, null, selectedTask.reuseRevision)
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
              <ConversationBackButton onClick={closeConversation} />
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
              <Suspense fallback={<MessageListInitialLoading />}>
                <ScheduledRunNavigationContext value={viewRun}>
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
                </ScheduledRunNavigationContext>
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
                        void navigateToWork()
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
