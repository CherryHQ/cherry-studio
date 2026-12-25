import { useLocation, useRouter } from '@tanstack/react-router'
import { BotMessageSquare, FolderCog, ListChecks, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { ChatLayoutModeProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { ConversationGreeting } from '@renderer/components/chat/shell/ConversationGreeting'
import ConversationStageCenter from '@renderer/components/chat/shell/ConversationStageCenter'
import { ConversationTopBarPortalHost } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import { NavbarHeader } from '@renderer/components/Navbar'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { isDataApiNotFoundError, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { PersonalAssistantBinding, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import { isUniqueModelId } from '@shared/data/types/model'

import { BindingRecovery, isBindingConflict } from './BindingRecovery'
import CoordinatorTimeline from './CoordinatorTimeline'
import { usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import PersonalAssistantComposer, { type PersonalAssistantComposerProps } from './PersonalAssistantComposer'
import { PlansButton } from './PlanCard'
import { ProjectScopePicker, ProjectSettings } from './ProjectSettings'
import { useProjectScopes, workspaceLabel } from './useProjectScopes'
import { workStatusKeys } from './WorkCard'
import { WorkDetailsPanel } from './WorkDetailsPanel'

interface CoordinatorConversationProps {
  binding: PersonalAssistantBinding
  coordinatorWorkspaceId?: string
  workRef?: string
  continuation?: WorkCardData
  continuationPending?: boolean
  onClearContinuation?: () => void
  onPreviewWork?: (workRef?: string) => void
}

export function CoordinatorConversation({
  binding,
  coordinatorWorkspaceId,
  workRef,
  continuation,
  continuationPending = false,
  onClearContinuation,
  onPreviewWork
}: CoordinatorConversationProps) {
  const { t } = useTranslation()
  const { agentId } = binding
  const isProject = coordinatorWorkspaceId !== undefined
  const { agent, error: agentError, revalidate: refetchAgent } = useAgent(agentId)
  const [sharedModel, setSharedModel] = usePreference('feature.personal_assistant.model_id', { optimistic: false })
  const modelId = isUniqueModelId(sharedModel) ? sharedModel : null
  const [projectConversationReady, setProjectConversationReady] = useState(false)
  const { data, error, refetch } = useQuery('/pa/conversation', {
    query: isProject ? { coordinatorWorkspaceId } : undefined,
    swrOptions: {
      revalidateOnMount: !isProject,
      keepPreviousData: false,
      ...(isProject && { dedupingInterval: 0, onSuccess: () => setProjectConversationReady(true) })
    }
  })
  useEffect(() => {
    if (isProject) void refetch()
  }, [isProject, refetch])
  useDataChange('/pa/conversation', () => void refetch())
  const { projects, error: scopeError, refresh: refreshProjects } = useProjectScopes()
  const hasWorkspaces = !isProject && !!data?.work.some((work) => work.workspaceId)
  const { data: workspaces, refetch: refetchWorkspaces } = useQuery('/agent-workspaces', { enabled: hasWorkspaces })
  useDataChange(hasWorkspaces ? '/agent-workspaces' : [], () => void refetchWorkspaces())
  const workspaceLabels = useMemo(() => {
    const names = new Map(workspaces?.map(({ id, name }) => [id, { workspaceId: id, name }]))
    for (const project of projects) names.set(project.workspaceId, project)
    const named = [...names.values()]
    const labels = new Map<string, string>()
    for (const { workspaceId } of data?.work ?? []) {
      if (!workspaceId || labels.has(workspaceId)) continue
      const workspace = names.get(workspaceId)
      labels.set(workspaceId, workspace ? workspaceLabel(workspace, named) : `#${workspaceId.slice(-8)}`)
    }
    return labels
  }, [data?.work, projects, workspaces])
  const [workspaceId, setWorkspaceId] = useState<string>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [localSelection, setSelected] = useState<WorkCardData>()
  const [clearedContinuation, setClearedContinuation] = useState<WorkCardData>()
  const router = useRouter()
  const location = useLocation({ structuralSharing: false })
  const selected = localSelection ?? (continuation !== clearedContinuation ? continuation : undefined)
  const [workOpen, setWorkOpen] = useState(false)
  const [submissionError, setSubmissionError] = useState<{
    text: string
    workspaceId?: string
    blockedRevision?: number
    workRef?: string
  }>()
  const currentWork = selected && data?.work.find((work) => work.workRef === selected.workRef)
  const stale =
    localSelection &&
    (currentWork?.revision !== localSelection.revision || currentWork?.workspaceId !== localSelection.workspaceId)
  const [localPreview, setLocalPreview] = useState<string>()
  const previewRef = workRef ?? localPreview
  const detailWork = previewRef ? data?.work.find((work) => work.workRef === previewRef) : undefined
  const effectiveWorkspaceId = workspaceId ?? selected?.workspaceId ?? coordinatorWorkspaceId
  const project = projects.find((item) => item.workspaceId === effectiveWorkspaceId)
  const message =
    submissionError?.workspaceId === effectiveWorkspaceId &&
    (submissionError?.blockedRevision === undefined || submissionError.blockedRevision === project?.revision) &&
    submissionError?.workRef === selected?.workRef
      ? submissionError?.text
      : undefined
  const mismatched = workspaceId !== undefined && selected && selected.workspaceId !== workspaceId
  const unavailable =
    ((workspaceId !== undefined || isProject) && (scopeError || !project)) || (project && project.state !== 'active')
  const blocked = stale
    ? t('personal_assistant.work.changed')
    : mismatched
      ? t('personal_assistant.project.work_scope_mismatch')
      : project?.binding === 'needs_repair'
        ? t('personal_assistant.project.binding_unavailable')
        : unavailable
          ? t('personal_assistant.project.scope_blocked')
          : undefined
  const canLinkWorkspaceFile = !!workspaceId && !isProject && data?.schedulingEnabled === true && !selected && !blocked
  // The shared workspace list can still predate a newly created project.
  const { data: linkWorkspace, refetch: refetchLinkWorkspace } = useQuery('/agent-workspaces/:workspaceId', {
    params: { workspaceId: workspaceId ?? '' },
    enabled: canLinkWorkspaceFile,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(
    canLinkWorkspaceFile ? ['/agent-workspaces', '/agent-workspaces/:workspaceId'] : [],
    () => void refetchLinkWorkspace()
  )
  const approvals = usePersonalAssistantApprovals(coordinatorWorkspaceId)
  const empty = data && !data.entries.length && !data.work.length && !approvals.pending?.length && !approvals.error
  const preview = (ref: string) => {
    setWorkOpen(false)
    // Project previews and active continuations must leave the composer route intact.
    if (onPreviewWork && !onClearContinuation) onPreviewWork(ref)
    else setLocalPreview(ref)
  }
  const closePreview = () => {
    setLocalPreview(undefined)
    if (workRef) onPreviewWork?.()
  }
  const clearContinuation = () => {
    if (continuation) {
      setClearedContinuation(continuation)
      onClearContinuation?.()
    }
  }
  const select = (item?: WorkCardData) => {
    if (item && isProject && item.continuation?.coordinatorWorkspaceId !== coordinatorWorkspaceId) {
      preview(item.workRef)
      return
    }
    setSelected(item)
    clearContinuation()
    setSubmissionError(undefined)
  }
  const submit: PersonalAssistantComposerProps['onSubmit'] = async (userMessageParts, options) => {
    if (continuationPending || blocked || !modelId) return false
    const reportError = (text: string, blockedRevision?: number) =>
      setSubmissionError({
        text,
        workspaceId: effectiveWorkspaceId,
        blockedRevision,
        workRef: selected?.workRef
      })
    setSubmissionError(undefined)
    try {
      const result = await ipcApi.request('ai.personal_assistant.submit', {
        userMessageParts,
        ...options,
        ...(workspaceId !== undefined && { workspaceId }),
        ...(isProject && { coordinatorWorkspaceId }),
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
        const scopedBlock =
          effectiveWorkspaceId !== undefined && (result.reason === 'paused' || result.reason === 'binding-unavailable')
        if (scopedBlock) {
          void refreshProjects()
          reportError(t('personal_assistant.project.scope_blocked'), project?.revision)
          return false
        }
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
    }
  }
  if (
    isBindingConflict(error, coordinatorWorkspaceId) ||
    isDataApiResourceNotFoundError(error, 'Assistant request') ||
    isDataApiNotFoundError(agentError)
  )
    return (
      <div className="m-4">
        <BindingRecovery
          workspaceId={coordinatorWorkspaceId}
          expectedBinding={binding}
          onReady={() => {
            void refetch()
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
  if (!data || !agent || (isProject && !projectConversationReady)) return <Loading />
  const workLabel = (work: WorkCardData) => (
    <span className="min-w-0 flex-1 text-left">
      <span className="block truncate text-sm font-medium">
        {work.title || t('personal_assistant.work.placeholder')}
      </span>
      {work.workspaceId && (
        <span className="block truncate text-xs text-muted-foreground">{workspaceLabels.get(work.workspaceId)}</span>
      )}
    </span>
  )
  const topBar = !isProject ? (
    <NavbarHeader className="min-w-0 gap-2">
      <ConversationTopBarPortalHost className="ml-0">
        <h1 className="truncate text-sm font-medium">{t('title.personal_assistant')}</h1>
        <ProjectScopePicker
          projects={projects}
          workspaceId={workspaceId}
          onChange={(next) => {
            setWorkspaceId(next)
            setSubmissionError(undefined)
          }}
        />
      </ConversationTopBarPortalHost>
      <div data-navbar-right-occupant className="flex shrink-0 items-center gap-0.5">
        <ProjectSettings
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          trigger={
            <Button
              variant="ghost"
              size="icon-navbar"
              aria-label={t('personal_assistant.project.settings')}
              className="shrink-0 text-muted-foreground">
              <FolderCog aria-hidden />
            </Button>
          }
        />
        {data.schedulingEnabled === true ? <PlansButton workspaceId={workspaceId} /> : null}
        {data.work.length ? (
          <Popover open={workOpen} onOpenChange={setWorkOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="ghost" className="text-muted-foreground">
                <ListChecks />
                {t('personal_assistant.work.list')}
                <span className="tabular-nums">{data.work.length}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="max-h-96 w-80 overflow-y-auto p-1.5">
              {data.work.map((work) => (
                <Button
                  variant={work.workRef === previewRef ? 'secondary' : 'ghost'}
                  aria-pressed={work.workRef === previewRef}
                  key={work.workRef}
                  className="flex h-auto w-full items-start justify-start gap-3 py-2"
                  onClick={() => preview(work.workRef)}>
                  {workLabel(work)}
                  <span className="text-xs text-muted-foreground">{t(workStatusKeys[work.status])}</span>
                </Button>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
    </NavbarHeader>
  ) : null
  const main = empty ? (
    <ConversationGreeting
      avatarIcon={<BotMessageSquare aria-hidden className="size-12 text-muted-foreground" />}
      title={t('personal_assistant.welcome')}
    />
  ) : (
    <CoordinatorTimeline
      agent={agent}
      sessionId={binding.mainSessionId}
      conversation={data}
      approvals={approvals}
      workspaceLabels={workspaceLabels}
      previewRef={previewRef}
      artifactScope={coordinatorWorkspaceId}
      onRefresh={!modelId || continuationPending || (isProject && blocked) ? undefined : refetch}
      onContinue={select}
      onPreview={preview}
    />
  )
  const composer = (
    <>
      {empty ? (
        <p className="mb-2 px-6 text-center text-sm text-muted-foreground">{t('personal_assistant.welcome_hint')}</p>
      ) : null}
      <PersonalAssistantComposer
        onSubmit={submit}
        agent={agent}
        coordinatorWorkspaceId={coordinatorWorkspaceId}
        agentId={agentId}
        sessionId={binding.mainSessionId}
        entries={data.entries}
        modelId={modelId}
        onSelect={setSharedModel}
        disabled={continuationPending || !modelId || !!blocked}
        focusKey={selected ? JSON.stringify([selected.workRef, selected.revision]) : undefined}
        workspaceId={effectiveWorkspaceId}
        workspacePath={linkWorkspace?.path}
        projectRevision={project?.revision}
        canLinkWorkspaceFile={canLinkWorkspaceFile}
        topContent={
          <>
            {!modelId ? (
              <p className="mx-6 text-center text-sm text-muted-foreground" role="status">
                {t('personal_assistant.model_required')}
              </p>
            ) : null}
            {blocked || message ? (
              <div role="alert" className="mx-6 text-center text-sm text-error">
                {blocked ?? message}
                {!isProject && project?.binding === 'needs_repair' && (
                  <Button
                    size="sm"
                    variant="link"
                    onClick={() => openRoute('/app/projects', { workspaceId: project.workspaceId, view: 'overview' })}>
                    {t('personal_assistant.projects.overview')}
                  </Button>
                )}
              </div>
            ) : null}
            {selected ? (
              <div className="mt-2 mr-10 ml-3 flex items-center gap-2">
                {workLabel(selected)}
                <Tooltip content={t('personal_assistant.work.remove')} asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground"
                    aria-label={t('personal_assistant.work.remove')}
                    onClick={() => select()}>
                    <X />
                  </Button>
                </Tooltip>
              </div>
            ) : null}
          </>
        }
      />
    </>
  )
  return (
    <WorkDetailsPanel
      topBar={topBar}
      workRef={previewRef}
      work={detailWork}
      artifactScope={coordinatorWorkspaceId}
      workspaceLabel={detailWork?.workspaceId ? workspaceLabels.get(detailWork.workspaceId) : undefined}
      onContinue={
        !isProject || detailWork?.continuation?.coordinatorWorkspaceId === coordinatorWorkspaceId
          ? (item) => {
              closePreview()
              select(item)
            }
          : undefined
      }
      onClose={closePreview}>
      <ChatLayoutModeProvider>
        <ConversationStageCenter placement="docked" main={main} composer={composer} />
      </ChatLayoutModeProvider>
    </WorkDetailsPanel>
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
