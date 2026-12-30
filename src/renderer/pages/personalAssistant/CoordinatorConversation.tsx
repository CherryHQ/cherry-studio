import { useLocation, useRouter } from '@tanstack/react-router'
import { CornerDownLeft, Loader2, PanelRight, Settings2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { AgentAvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { ChatLayoutModeProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import type { MessageVirtualListHandle } from '@renderer/components/chat/messages/list/MessageVirtualList'
import { ConversationIdentityCapsule } from '@renderer/components/chat/shell/ConversationIdentityCapsule'
import ConversationStageCenter from '@renderer/components/chat/shell/ConversationStageCenter'
import type { DiffLineComment } from '@renderer/components/diff/StyledDiffView'
import { BindingRecovery, isBindingConflict } from '@renderer/components/personalAssistant/BindingRecovery'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { isDataApiNotFoundError, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { AssistantEntry, PersonalAssistantBinding, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import { isUniqueModelId } from '@shared/data/types/model'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'

import CoordinatorTimeline, { requestKey } from './CoordinatorTimeline'
import { usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import PersonalAssistantComposer, { type PersonalAssistantComposerProps } from './PersonalAssistantComposer'
import { PersonalAssistantWelcomeBubble } from './PersonalAssistantWelcomeBubble'
import { AssistantSettingsDialog } from './SharedAssistantSettings'
import { groupSidebarWork, type SidebarTab, WorkDetailsPanel } from './WorkDetailsPanel'

const CONVERSATION_PAGE_SIZE = 50
const ONBOARDING_DISMISSED_KEY = 'pa.onboarding.projects.dismissed'

function readOnboardingDismissed(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_DISMISSED_KEY) === 'true'
  } catch {
    return false
  }
}

function writeOnboardingDismissed() {
  try {
    window.localStorage.setItem(ONBOARDING_DISMISSED_KEY, 'true')
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}

function disambiguateWorkspaceLabel(
  workspace: { id: string; name: string },
  workspaces: readonly { id: string; name: string }[]
): string {
  const name = workspace.name.trim().toLowerCase()
  const matches = workspaces.filter((item) => item.name.trim().toLowerCase() === name)
  if (matches.length < 2) return workspace.name

  const shortId = workspace.id.slice(-8)
  const id = matches.some((item) => item.id !== workspace.id && item.id.endsWith(shortId)) ? workspace.id : shortId
  return `${workspace.name} · #${id}`
}

interface CoordinatorConversationProps {
  binding: PersonalAssistantBinding
  workRef?: string
  continuation?: WorkCardData
  continuationPending?: boolean
  onClearContinuation?: () => void
  onPreviewWork?: (workRef?: string) => void
}

export function CoordinatorConversation({
  binding,
  workRef,
  continuation,
  continuationPending = false,
  onClearContinuation,
  onPreviewWork
}: CoordinatorConversationProps) {
  const { t } = useTranslation()
  const { agentId } = binding
  const { agent, error: agentError, revalidate: refetchAgent } = useAgent(agentId)
  const [sharedModel, setSharedModel] = usePreference('feature.personal_assistant.model_id', { optimistic: false })
  const modelId = isUniqueModelId(sharedModel) ? sharedModel : null
  const { data, error, refetch } = useQuery('/pa/conversation', {
    query: { limit: CONVERSATION_PAGE_SIZE },
    swrOptions: {
      revalidateOnMount: true,
      keepPreviousData: true
    }
  })
  useDataChange('/pa/conversation', () => void refetch())
  const [olderPages, setOlderPages] = useState<{
    sessionId: string
    entries: AssistantEntry[]
    hasMore: boolean
    nextBefore?: number
    loading: boolean
  } | null>(null)
  const olderState = olderPages?.sessionId === binding.mainSessionId ? olderPages : null
  const hasLoadedOlder = olderState !== null
  const loadingOlderSessionRef = useRef<string | null>(null)
  const mainSessionIdRef = useRef(binding.mainSessionId)
  useEffect(() => {
    mainSessionIdRef.current = binding.mainSessionId
  }, [binding.mainSessionId])
  // Anchor live-tail entries into olderPages once history is expanded so sliding the 50-entry tail never drops boundary items.
  useEffect(() => {
    const tailEntries = data?.entries
    if (!hasLoadedOlder || !tailEntries?.length) return
    const targetSessionId = binding.mainSessionId
    setOlderPages((prev) => {
      if (!prev || prev.sessionId !== targetSessionId) return prev
      const existingIds = new Set(prev.entries.map((entry) => entry.id))
      if (tailEntries.every((entry) => existingIds.has(entry.id))) return prev
      const byId = new Map<string, AssistantEntry>()
      for (const entry of prev.entries) byId.set(entry.id, entry)
      for (const entry of tailEntries) byId.set(entry.id, entry)
      return {
        ...prev,
        entries: [...byId.values()]
      }
    })
  }, [binding.mainSessionId, data?.entries, hasLoadedOlder])
  const mergedEntries = useMemo(() => {
    const tailEntries = data?.entries ?? []
    if (!olderState?.entries.length) return tailEntries
    const byId = new Map<string, AssistantEntry>()
    for (const entry of olderState.entries) byId.set(entry.id, entry)
    for (const entry of tailEntries) byId.set(entry.id, entry)
    return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)
  }, [data?.entries, olderState?.entries])
  const hasMore = hasLoadedOlder ? olderState.hasMore : Boolean(data?.hasMore)
  const handleLoadEarlier = useCallback(async () => {
    const targetSessionId = binding.mainSessionId
    const cursor = hasLoadedOlder ? olderState.nextBefore : data?.nextBefore
    if (olderState?.loading || loadingOlderSessionRef.current === targetSessionId || cursor === undefined) return
    loadingOlderSessionRef.current = targetSessionId
    setOlderPages((prev) =>
      prev?.sessionId === targetSessionId
        ? { ...prev, loading: true }
        : {
            sessionId: targetSessionId,
            entries: [],
            hasMore: Boolean(data?.hasMore),
            nextBefore: cursor,
            loading: true
          }
    )
    try {
      const page = await dataApiService.get('/pa/conversation', {
        query: { limit: CONVERSATION_PAGE_SIZE, before: cursor }
      })
      if (mainSessionIdRef.current !== targetSessionId) return
      setOlderPages((prev) => {
        const current = prev?.sessionId === targetSessionId ? prev : null
        const byId = new Map<string, AssistantEntry>()
        for (const entry of page.entries) byId.set(entry.id, entry)
        for (const entry of current?.entries ?? []) byId.set(entry.id, entry)
        for (const entry of data?.entries ?? []) byId.set(entry.id, entry)
        return {
          sessionId: targetSessionId,
          entries: [...byId.values()],
          hasMore: Boolean(page.hasMore),
          nextBefore: page.nextBefore,
          loading: false
        }
      })
    } catch {
      if (mainSessionIdRef.current === targetSessionId) {
        setOlderPages((prev) =>
          prev?.sessionId === targetSessionId ? (prev.entries.length ? { ...prev, loading: false } : null) : prev
        )
        toast.error(t('personal_assistant.load_error'))
      }
    } finally {
      if (loadingOlderSessionRef.current === targetSessionId) {
        loadingOlderSessionRef.current = null
      }
    }
  }, [binding.mainSessionId, data?.entries, data?.hasMore, data?.nextBefore, hasLoadedOlder, olderState, t])
  const { data: worksData, refetch: refetchWorks } = useQuery('/pa/works', {
    swrOptions: {
      revalidateOnMount: true,
      keepPreviousData: true
    }
  })
  useDataChange('/pa/works', () => void refetchWorks())
  const allWork = useMemo(() => worksData ?? data?.work ?? [], [worksData, data?.work])
  const hasRunningUnstalledWork = useMemo(
    () => allWork.some((work) => work.status === 'running' && !work.stalled),
    [allWork]
  )
  // Re-query /pa/works periodically while active workers are unstalled so the 5-minute stall indicator surfaces without external events.
  useEffect(() => {
    if (!hasRunningUnstalledWork) return
    const timer = window.setInterval(() => {
      void refetchWorks()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [hasRunningUnstalledWork, refetchWorks])
  const conversation = useMemo(
    () => (data ? { ...data, entries: mergedEntries, work: allWork, hasMore } : undefined),
    [allWork, data, hasMore, mergedEntries]
  )
  const approvals = usePersonalAssistantApprovals()
  const empty = Boolean(
    data && !mergedEntries.length && !data.work.length && !approvals.pending?.length && !approvals.error
  )
  const trulyEmpty = Boolean(
    data &&
    approvals.pending !== undefined &&
    !mergedEntries.length &&
    !data.work.length &&
    !approvals.pending.length &&
    !approvals.error
  )
  // Keep the virtual welcome bubbles inline in the stream after the first message of an empty session.
  const [welcomedSessionId, setWelcomedSessionId] = useState<string | null>(null)
  if (trulyEmpty && welcomedSessionId !== binding.mainSessionId) {
    setWelcomedSessionId(binding.mainSessionId)
  }
  const showWelcome = empty || welcomedSessionId === binding.mainSessionId
  const referencedWorkspaceIds = useMemo(() => {
    const ids = new Set<string>()
    for (const work of allWork) {
      if (work.workspaceId) ids.add(work.workspaceId)
    }
    for (const entry of mergedEntries) {
      if (entry.workspaceId) ids.add(entry.workspaceId)
    }
    return [...ids]
  }, [allWork, mergedEntries])
  const needsWorkspaces = referencedWorkspaceIds.length > 0 || showWelcome
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces', { enabled: needsWorkspaces })
  useDataChange(needsWorkspaces ? '/agent-workspaces' : [], () => void refetchWorkspaces())
  const hasUnresolvedWorkspace = useMemo(() => {
    if (!referencedWorkspaceIds.length || workspaces === undefined) return false
    const known = new Set(workspaces.map((workspace) => workspace.id))
    return referencedWorkspaceIds.some((id) => !known.has(id))
  }, [referencedWorkspaceIds, workspaces])
  const needsScopes = showWelcome || hasUnresolvedWorkspace
  const { data: scopes, refetch: refetchScopes } = useQuery('/pa/scopes', { enabled: needsScopes })
  useDataChange(needsScopes ? '/pa/scopes' : [], () => void refetchScopes())
  const { data: welcomeSettings, refetch: refetchWelcomeSettings } = useQuery('/pa/settings', { enabled: showWelcome })
  useDataChange(showWelcome ? '/pa/settings' : [], () => void refetchWelcomeSettings())
  const { data: welcomeChannels, refetch: refetchWelcomeChannels } = useQuery('/agent-channels', {
    query: { agentId },
    enabled: showWelcome
  })
  useDataChange(showWelcome ? '/agent-channels' : [], () => void refetchWelcomeChannels())
  const userWorkspaces = useMemo(
    () => (workspaces ?? []).filter((workspace) => workspace.type !== 'system'),
    [workspaces]
  )
  const [dismissedOnboarding, setDismissedOnboarding] = useState(readOnboardingDismissed)
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<string[]>([])
  const [enablingProjects, setEnablingProjects] = useState(false)
  const showProjectOnboarding =
    empty && !dismissedOnboarding && scopes !== undefined && scopes.length === 0 && userWorkspaces.length > 0
  const workspaceLabels = useMemo(() => {
    const named: Array<{ id: string; name: string }> = []
    const byId = new Map<string, { id: string; name: string }>()
    for (const workspace of workspaces ?? []) {
      const item = { id: workspace.id, name: workspace.name }
      named.push(item)
      byId.set(item.id, item)
    }
    for (const scope of scopes ?? []) {
      if (byId.has(scope.workspaceId) || !scope.name.trim()) continue
      const item = { id: scope.workspaceId, name: scope.name }
      named.push(item)
      byId.set(item.id, item)
    }
    const labels = new Map<string, string>()
    for (const workspaceId of referencedWorkspaceIds) {
      const workspace = byId.get(workspaceId)
      if (!workspace) continue
      labels.set(workspaceId, disambiguateWorkspaceLabel(workspace, named))
    }
    return labels
  }, [referencedWorkspaceIds, scopes, workspaces])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInitialTab, setSettingsInitialTab] = useState<string>('mcp')
  const [sidebarOpen, setSidebarOpen] = useState(Boolean(workRef))
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('work')
  const [previewBriefId, setPreviewBriefId] = useState<string>()
  const [prevWorkRef, setPrevWorkRef] = useState(workRef)
  if (workRef !== prevWorkRef) {
    setPrevWorkRef(workRef)
    if (workRef) {
      setPreviewBriefId(undefined)
      setSidebarOpen(true)
      setSidebarTab('work')
    }
  }
  const [localSelection, setSelected] = useState<WorkCardData>()
  const [clearedContinuation, setClearedContinuation] = useState<WorkCardData>()
  const [prefill, setPrefill] = useState<{ id: number; text: string }>()
  const prefillSeq = useRef(0)
  const router = useRouter()
  const location = useLocation({ structuralSharing: false })
  const selected = localSelection ?? (continuation !== clearedContinuation ? continuation : undefined)
  const [submissionError, setSubmissionError] = useState<{
    text: string
    workRef?: string
  }>()
  const currentWork = selected && allWork.find((work) => work.workRef === selected.workRef)
  const stale =
    localSelection &&
    (currentWork?.revision !== localSelection.revision || currentWork?.workspaceId !== localSelection.workspaceId)
  const [localPreview, setLocalPreview] = useState<string>()
  const previewRef = workRef ?? localPreview
  const detailWork = previewRef ? allWork.find((work) => work.workRef === previewRef) : undefined
  const briefEntry = previewBriefId
    ? mergedEntries.find((entry) => entry.id === previewBriefId && entry.briefItems && entry.briefItems.length > 0)
    : undefined
  const message = submissionError?.workRef === selected?.workRef ? submissionError?.text : undefined
  const blocked = stale ? t('personal_assistant.work.changed') : undefined
  const timelineRef = useRef<MessageVirtualListHandle>(null)
  const availableWorkRefs = useMemo(
    () => new Set(allWork.filter((work) => work.blocker !== 'unavailable').map((work) => work.workRef)),
    [allWork]
  )
  const { workerApprovalsByWorkRef, timelineApprovals } = useMemo(() => {
    const byWorkRef = new Map<string, PersonalAssistantApproval[]>()
    const timeline: PersonalAssistantApproval[] = []
    for (const req of approvals.pending ?? []) {
      const ref = req.source?.workRef
      if (req.preview.kind !== 'question' && ref !== undefined && availableWorkRefs.has(ref)) {
        const list = byWorkRef.get(ref)
        if (list) list.push(req)
        else byWorkRef.set(ref, [req])
      } else {
        timeline.push(req)
      }
    }
    return { workerApprovalsByWorkRef: byWorkRef, timelineApprovals: timeline }
  }, [approvals.pending, availableWorkRefs])
  const pendingApprovalWorkRefs = useMemo(() => new Set(workerApprovalsByWorkRef.keys()), [workerApprovalsByWorkRef])
  const timelineApprovalsState = useMemo(
    () => ({ ...approvals, pending: approvals.pending ? timelineApprovals : undefined }),
    [approvals, timelineApprovals]
  )
  const preview = useCallback(
    (ref: string) => {
      setPreviewBriefId(undefined)
      setSidebarTab('work')
      setSidebarOpen(true)
      // Active continuations must leave the composer route intact.
      if (onPreviewWork && !onClearContinuation) onPreviewWork(ref)
      else setLocalPreview(ref)
    },
    [onClearContinuation, onPreviewWork]
  )
  const previewBrief = useCallback(
    (entry: AssistantEntry) => {
      setLocalPreview(undefined)
      if (workRef) onPreviewWork?.()
      setPreviewBriefId(entry.id)
      setSidebarTab('work')
      setSidebarOpen(true)
    },
    [onPreviewWork, workRef]
  )
  const autoOpenedApprovalIds = useRef(new Set<string>())
  useEffect(() => {
    let targetWorkRef: string | undefined
    for (const [ref, list] of workerApprovalsByWorkRef) {
      if (list.some((item) => !autoOpenedApprovalIds.current.has(item.approvalId))) {
        targetWorkRef = ref
        break
      }
    }
    if (!targetWorkRef) return
    for (const item of workerApprovalsByWorkRef.get(targetWorkRef) ?? []) {
      autoOpenedApprovalIds.current.add(item.approvalId)
    }
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    preview(targetWorkRef)
    if (focused?.closest('[data-ui~="chat.composer"]')) {
      queueMicrotask(() => {
        if (focused.isConnected && document.activeElement !== focused) {
          focused.focus({ preventScroll: true })
        }
      })
    }
  }, [preview, workerApprovalsByWorkRef])
  const clearPreview = () => {
    setLocalPreview(undefined)
    setPreviewBriefId(undefined)
    if (workRef) onPreviewWork?.()
  }
  const closeSidebar = () => {
    setSidebarOpen(false)
    clearPreview()
  }
  const openSidebar = (tab: SidebarTab = 'work') => {
    setSidebarTab(tab)
    setSidebarOpen(true)
  }
  const openSettings = (initialTab = 'mcp') => {
    setSettingsInitialTab(initialTab)
    setSettingsOpen(true)
  }
  const clearContinuation = () => {
    if (continuation) {
      setClearedContinuation(continuation)
      onClearContinuation?.()
    }
  }
  const select = (item?: WorkCardData) => {
    setSelected(item)
    clearContinuation()
    setSubmissionError(undefined)
  }
  const toggleOnboardingWorkspace = (workspaceId: string) => {
    setSelectedWorkspaceIds((prev) =>
      prev.includes(workspaceId) ? prev.filter((id) => id !== workspaceId) : [...prev, workspaceId]
    )
  }
  const handleSkipProjectOnboarding = () => {
    setDismissedOnboarding(true)
    writeOnboardingDismissed()
  }
  const handleCreateAmbientWatch = (workspaceId?: string) => {
    const projectName = workspaceId ? workspaceLabels.get(workspaceId) : undefined
    const prompt = projectName
      ? t('personal_assistant.plan.ambient_watch.project_prompt', {
          name: projectName,
          interpolation: { escapeValue: false }
        })
      : t('personal_assistant.plan.ambient_watch.prompt')
    setPrefill({ id: ++prefillSeq.current, text: prompt })
  }
  const handleEnableSelectedProjects = async () => {
    if (enablingProjects || selectedWorkspaceIds.length === 0) return
    setEnablingProjects(true)
    try {
      const results = await Promise.allSettled(
        selectedWorkspaceIds.map((workspaceId) => dataApiService.post('/pa/projects', { body: { workspaceId } }))
      )
      await refetchScopes()
      const failedIds = selectedWorkspaceIds.filter((_, index) => results[index].status === 'rejected')
      if (failedIds.length > 0) {
        setSelectedWorkspaceIds(failedIds)
        toast.error(t('personal_assistant.project.save_error'))
      } else {
        setSelectedWorkspaceIds([])
        setDismissedOnboarding(true)
        writeOnboardingDismissed()
      }
    } finally {
      setEnablingProjects(false)
    }
  }
  const submit: PersonalAssistantComposerProps['onSubmit'] = async (userMessageParts, options) => {
    if (continuationPending || blocked || !modelId) return false
    const reportError = (text: string) =>
      setSubmissionError({
        text,
        workRef: selected?.workRef
      })
    setSubmissionError(undefined)
    try {
      const result = await ipcApi.request('ai.personal_assistant.submit', {
        userMessageParts,
        ...options,
        ...(selected && { workRef: selected.workRef, expectedRevision: selected.revision })
      })
      if (result.mode === 'command') {
        if (result.notice) {
          const { severity, title, description } = result.notice
          toast[severity]({ title, description })
        } else if (result.accepted) toast.success(t('chat.compaction.compacted_plain'))
        else reportError(t('personal_assistant.send_error'))
        return result.accepted
      }
      if (result.mode === 'blocked') {
        reportError(
          result.reason === 'attachment-unavailable'
            ? t('personal_assistant.file_unavailable')
            : result.reason === 'work-unavailable'
              ? t('personal_assistant.work.changed')
              : t('personal_assistant.send_error')
        )
        return false
      }
      setSelected((prev) => (prev === selected ? undefined : prev))
      // File preparation can finish after navigation. Only the sending page owns its URL.
      if (selected === continuation && router.state.location === location) clearContinuation()
      return true
    } catch {
      reportError(t('personal_assistant.send_unknown'))
      return false
    } finally {
      void refetch()
      void refetchWorks()
    }
  }
  if (
    isBindingConflict(error) ||
    isDataApiResourceNotFoundError(error, 'Assistant request') ||
    isDataApiNotFoundError(agentError)
  )
    return (
      <div className="m-4">
        <BindingRecovery
          expectedBinding={binding}
          onReady={() => {
            void refetch()
            void refetchWorks()
            void refetchAgent()
          }}
        />
      </div>
    )
  if (error || agentError)
    return (
      <LoadError
        retry={() => {
          if (error) void refetch()
          if (agentError) void refetchAgent()
        }}
      />
    )
  if (!data || !conversation || !agent) return <Loading />

  const groups = groupSidebarWork(allWork, pendingApprovalWorkRefs, timelineApprovals)
  const pendingCount = groups.awaiting.length
  const activeSidebarTab: SidebarTab = data.schedulingEnabled === true ? sidebarTab : 'work'
  const paAvatar = getAgentAvatarFromConfiguration(agent.configuration, agent.avatarSrc, agent.id)

  const handleOpenCollapsedSidebar = () => {
    const first = groups.awaiting[0]
    if (first && 'workRef' in first) preview(first.workRef)
    else openSidebar('work')
  }

  const topBarCenter = (
    <div className="flex h-(--navbar-height) min-w-0 items-center">
      <div data-pa-identity-capsule className="flex min-w-0 items-center">
        <ConversationIdentityCapsule name={t('title.personal_assistant')}>
          {({ iconOnly, nameRef }) => (
            <div
              className={cn(
                'inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full',
                iconOnly ? 'w-7 justify-center' : 'pr-2.5 pl-1'
              )}>
              <AgentAvatarGlyph avatar={paAvatar} size={20} className="shrink-0" />
              {!iconOnly && (
                <h1 className="min-w-0 truncate text-xs font-medium text-foreground">
                  <span ref={nameRef} className="block truncate">
                    {t('title.personal_assistant')}
                  </span>
                </h1>
              )}
            </div>
          )}
        </ConversationIdentityCapsule>
      </div>
    </div>
  )

  const topRightTool = !sidebarOpen ? (
    <>
      <Tooltip content={t('personal_assistant.shared_settings.title')} asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={t('personal_assistant.shared_settings.title')}
          onClick={() => openSettings('mcp')}
          className="size-7 text-muted-foreground hover:text-foreground">
          <Settings2 aria-hidden className="size-4" />
        </Button>
      </Tooltip>
      {pendingCount > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t('navbar.show_sidebar')}
          onClick={handleOpenCollapsedSidebar}
          className="h-7 gap-1.5 px-2 text-xs font-medium text-foreground">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span className="tabular-nums">{t('personal_assistant.work.count_awaiting', { count: pendingCount })}</span>
          <PanelRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      ) : groups.running.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t('navbar.show_sidebar')}
          onClick={handleOpenCollapsedSidebar}
          className="h-7 gap-1.5 px-2 text-xs font-medium text-foreground">
          <Loader2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin" />
          <span className="tabular-nums">
            {t('personal_assistant.work.count_running', { count: groups.running.length })}
          </span>
          <PanelRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      ) : allWork.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t('navbar.show_sidebar')}
          onClick={handleOpenCollapsedSidebar}
          className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground">
          <span>{t('personal_assistant.work.list')}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums">{allWork.length}</span>
          <PanelRight aria-hidden className="size-3.5 shrink-0" />
        </Button>
      ) : (
        <Tooltip content={t('navbar.show_sidebar')} asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={t('navbar.show_sidebar')}
            onClick={handleOpenCollapsedSidebar}
            className="size-7 text-muted-foreground hover:text-foreground">
            <PanelRight aria-hidden className="size-4" />
          </Button>
        </Tooltip>
      )}
    </>
  ) : undefined

  const welcome = showWelcome ? (
    <PersonalAssistantWelcomeBubble
      scopes={scopes}
      userWorkspaces={userWorkspaces}
      showProjectOnboarding={showProjectOnboarding}
      selectedWorkspaceIds={selectedWorkspaceIds}
      enablingProjects={enablingProjects}
      onToggleWorkspace={toggleOnboardingWorkspace}
      onEnableSelectedProjects={() => void handleEnableSelectedProjects()}
      onSkipProjectOnboarding={handleSkipProjectOnboarding}
      onProjectCreated={async () => {
        await Promise.all([refetchWorkspaces(), refetchScopes()])
      }}
      mcpCount={welcomeSettings?.mcps.length ?? 0}
      knowledgeCount={welcomeSettings?.knowledgeBaseIds?.length ?? 0}
      channelCount={welcomeChannels?.length ?? 0}
      quietHoursEnabled={Boolean(welcomeSettings?.quietHours?.enabled)}
      showStarters={!mergedEntries.length && !allWork.length}
      onOpenSettings={openSettings}
      onSelectPrompt={(text) => setPrefill({ id: ++prefillSeq.current, text })}
    />
  ) : undefined

  const main = (
    <CoordinatorTimeline
      listRef={timelineRef}
      agent={agent}
      sessionId={binding.mainSessionId}
      conversation={conversation}
      approvals={timelineApprovalsState}
      pendingApprovalWorkRefs={pendingApprovalWorkRefs}
      workspaceLabels={workspaceLabels}
      previewRef={previewRef}
      onRefresh={!modelId || continuationPending ? undefined : refetch}
      onContinue={select}
      onPreview={preview}
      onPreviewBrief={previewBrief}
      onLoadEarlier={hasMore ? () => void handleLoadEarlier() : undefined}
      welcome={welcome}
    />
  )
  const composer = (
    <PersonalAssistantComposer
      onSubmit={submit}
      agent={agent}
      agentId={agentId}
      sessionId={binding.mainSessionId}
      entries={mergedEntries}
      modelId={modelId}
      onSelect={setSharedModel}
      disabled={continuationPending || !modelId || !!blocked}
      focusKey={selected ? JSON.stringify([selected.workRef, selected.revision]) : undefined}
      prefill={prefill}
      topContent={
        <>
          {!modelId ? (
            <p className="mx-6 mt-2.5 mb-0.5 text-center text-xs text-muted-foreground" role="status">
              {t('personal_assistant.model_required')}
            </p>
          ) : null}
          {blocked || message ? (
            <div role="alert" className="mx-6 mt-2.5 mb-0.5 text-center text-xs text-error">
              {blocked ?? message}
            </div>
          ) : null}
          {selected ? (
            <div className="mx-3 mt-1.5 mb-1 flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-muted/40 px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <CornerDownLeft aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-muted-foreground">{t('personal_assistant.work.continue')}</span>
                <span className="min-w-0 truncate font-medium text-foreground">
                  {selected.title || t('personal_assistant.work.placeholder')}
                </span>
                {selected.workspaceId ? (
                  <span className="shrink-0 text-muted-foreground">· {workspaceLabels.get(selected.workspaceId)}</span>
                ) : null}
              </div>
              <Tooltip content={t('personal_assistant.work.remove')} asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-5 shrink-0 text-muted-foreground"
                  aria-label={t('personal_assistant.work.remove')}
                  onClick={() => select()}>
                  <X className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          ) : null}
        </>
      }
    />
  )
  const handleDiffLineComment = (work: WorkCardData, filePath: string, comment: DiffLineComment) => {
    const lineRange =
      comment.coordinateSpace === 'file'
        ? comment.startLine === comment.endLine
          ? `:${comment.startLine}`
          : `:${comment.startLine}-${comment.endLine}`
        : ''
    select(work)
    setPrefill({ id: ++prefillSeq.current, text: `${filePath}${lineRange}: ${comment.comment}` })
  }
  const handleRequestRebase = (work: WorkCardData, conflictFiles: string[]) => {
    select(work)
    setPrefill({
      id: ++prefillSeq.current,
      text: t('personal_assistant.worktree.rebase_prompt', {
        files: conflictFiles.join(', '),
        interpolation: { escapeValue: false }
      })
    })
  }
  const handleRequestCreatePr = (work: WorkCardData, prompt: string) => {
    select(work)
    setPrefill({ id: ++prefillSeq.current, text: prompt })
  }
  const handleWorktreeReleased = () => {
    void refetch()
    void refetchWorks()
  }
  return (
    <>
      <WorkDetailsPanel
        open={sidebarOpen}
        tab={activeSidebarTab}
        onTabChange={(nextTab) => {
          setSidebarTab(nextTab)
          if (nextTab === 'plans') setPreviewBriefId(undefined)
        }}
        schedulingEnabled={data.schedulingEnabled}
        onOpenSettings={() => openSettings('mcp')}
        onOpenQuietHoursSettings={() => openSettings('quiet-hours')}
        topBarCenter={topBarCenter}
        topRightTool={topRightTool}
        groups={groups}
        workspaceLabels={workspaceLabels}
        onShowQuestion={(id) => timelineRef.current?.scrollToKey(requestKey(id), 'center')}
        workRef={previewRef}
        work={detailWork}
        briefEntry={briefEntry}
        workspaceLabel={detailWork?.workspaceId ? workspaceLabels.get(detailWork.workspaceId) : undefined}
        pendingApprovals={previewRef ? workerApprovalsByWorkRef.get(previewRef) : undefined}
        onRespondApproval={(approvalId, approved) => approvals.respond(approvalId, approved)}
        onPreviewWork={preview}
        onDiffLineComment={handleDiffLineComment}
        onRequestRebase={handleRequestRebase}
        onRequestCreatePr={handleRequestCreatePr}
        onWorktreeReleased={handleWorktreeReleased}
        onCreateAmbientWatch={handleCreateAmbientWatch}
        onBackToList={clearPreview}
        onContinue={(item) => {
          closeSidebar()
          select(item)
        }}
        onClose={closeSidebar}>
        <ChatLayoutModeProvider>
          <div className="flex min-h-0 flex-1 flex-col [--chat-narrow-width:42rem]">
            <ConversationStageCenter placement="docked" main={main} composer={composer} />
          </div>
        </ChatLayoutModeProvider>
      </WorkDetailsPanel>
      <AssistantSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        agentId={binding.agentId}
        initialTab={settingsInitialTab}
      />
    </>
  )
}

export function Loading() {
  const { t } = useTranslation()
  return (
    <div className="m-auto text-sm text-muted-foreground" role="status">
      {t('common.loading')}
    </div>
  )
}

export function LoadError({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="m-auto space-y-3 text-center" role="alert">
      <p>{t('personal_assistant.load_error')}</p>
      <Button variant="outline" onClick={retry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
