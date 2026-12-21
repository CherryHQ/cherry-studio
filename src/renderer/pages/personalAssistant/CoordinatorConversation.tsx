import { useLocation, useRouter } from '@tanstack/react-router'
import { isEqual } from 'es-toolkit'
import { BotMessageSquare, FileSymlink, FolderCog, ListChecks, X } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'
import { isKnownNavigationPath, NavigateToolInline } from '@renderer/components/chat/messages/tools/NavigateTool'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { StaticMarkdown } from '@renderer/components/markdown'
import { StreamWait } from '@renderer/components/StreamText'
import { dataApiService } from '@renderer/data/DataApiService'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type {
  AssistantConversation,
  AssistantEntry,
  PersonalAssistantBinding,
  WorkCardData
} from '@shared/data/api/schemas/personalAssistant'
import { isUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { ApprovalCard, usePersonalAssistantApprovals } from './PersonalAssistantApprovals'
import PersonalAssistantComposer, { type PersonalAssistantComposerProps } from './PersonalAssistantComposer'
import { PlansButton } from './PlanCard'
import { ProjectScopePicker, ProjectSettings } from './ProjectSettings'
import { useProjectScopes, workspaceLabel } from './useProjectScopes'
import { AttachmentButtons, WorkCard, WorkDetails, workStatusKeys } from './WorkCard'

function AssistantWait({ activity }: { activity?: string }) {
  const { t } = useTranslation()
  const label = activity?.trim() && !/[\r\n\u2028\u2029]/.test(activity) ? activity : ''
  const limit = useRef<HTMLSpanElement>(null)
  const phrase = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const box = limit.current
    const text = phrase.current
    if (!box || !text) return
    const measure = () => {
      text.style.visibility =
        text.getBoundingClientRect().width > box.getBoundingClientRect().width ? 'hidden' : 'visible'
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    observer.observe(text)
    return () => observer.disconnect()
  }, [label])
  return (
    <div
      className="flex w-full items-center text-sm text-muted-foreground"
      role="status"
      aria-label={t('personal_assistant.working')}>
      <div aria-hidden className="peer shrink-0">
        <StreamWait label="" />
      </div>
      {label ? (
        <span ref={limit} className="min-w-0 max-w-[14em] flex-1 overflow-hidden peer-empty:hidden">
          <span ref={phrase} dir="auto" className="inline-block whitespace-pre">
            {label}
          </span>
        </span>
      ) : null}
    </div>
  )
}

type MessageScope = {
  artifactScope?: string
  onRefresh?: () => void
}

function PublicGenUi({ entry, artifactScope, onRefresh }: { entry: AssistantEntry } & MessageScope) {
  const { t } = useTranslation()
  const [sending, setSending] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const inScope = artifactScope === undefined || entry.workspaceId === undefined || artifactScope === entry.workspaceId
  const interactive = inScope && !sending && !!onRefresh
  const send = async (text: string) => {
    if (!interactive) return
    setSending(true)
    try {
      const current =
        artifactScope === undefined
          ? await dataApiService.get('/pa/conversation')
          : await dataApiService.get('/pa/conversation', { query: { coordinatorWorkspaceId: artifactScope } })
      if (!container.current) return
      const source = current.entries.find(({ id }) => id === entry.id)
      if (!source || source.workspaceId !== entry.workspaceId || !isEqual(source.genUi, entry.genUi)) {
        toast.error(t('personal_assistant.send_error'))
        return
      }
      // A reply button starts a new input in its original scope, independent of the draft or selected work.
      const result = await ipcApi.request('ai.personal_assistant.submit', {
        userMessageParts: [{ type: 'text', text }],
        ...(artifactScope !== undefined
          ? { coordinatorWorkspaceId: artifactScope }
          : { workspaceId: entry.workspaceId })
      })
      if (result.mode === 'blocked') toast.error(t('personal_assistant.send_error'))
    } catch {
      toast.error(t('personal_assistant.send_unknown'))
    } finally {
      setSending(false)
      onRefresh()
    }
  }
  return (
    <div ref={container} className="w-full min-w-0">
      <GenUiRenderer
        input={entry.genUi}
        interactive={interactive}
        missingFieldHint={t('chat.genUi.missingFieldHint')}
        onSend={(text) => void send(text)}
      />
    </div>
  )
}

const PublicMessage = memo(function PublicMessage({
  entry,
  artifactScope,
  onRefresh
}: { entry: AssistantEntry } & MessageScope) {
  const { t } = useTranslation()
  const input = entry.kind === 'input'
  return (
    <div className={cn('flex flex-col gap-2', input ? 'items-end' : 'items-start')}>
      {entry.text ? (
        input ? (
          <p
            dir="auto"
            className="max-w-[88%] rounded-2xl bg-muted px-4 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {entry.text}
          </p>
        ) : (
          <div className="w-full min-w-0 [overflow-wrap:anywhere]">
            <StaticMarkdown id={entry.id}>{entry.text}</StaticMarkdown>
          </div>
        )
      ) : null}
      {entry.genUi ? <PublicGenUi entry={entry} artifactScope={artifactScope} onRefresh={onRefresh} /> : null}
      {entry.navigation && isKnownNavigationPath(entry.navigation.path) ? (
        <NavigateToolInline input={entry.navigation} onNavigate={({ path, query }) => openRoute(path, query)} />
      ) : null}
      {entry.attachments.length ? <AttachmentButtons source={entry} artifactScope={artifactScope} /> : null}
      {entry.workspaceFiles?.map((filename, index) => (
        <span key={index} className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <FileSymlink aria-hidden className="size-4" />
          {filename}
        </span>
      ))}
      {input && entry.state === 'processing' ? <AssistantWait activity={entry.activity} /> : null}
      {entry.state === 'retry' ? (
        <span className="text-xs text-muted-foreground" role="status">
          {t('personal_assistant.retry_hint')}
        </span>
      ) : null}
    </div>
  )
})

function Timeline({
  conversation,
  approvals,
  workspaceLabels,
  artifactScope,
  onRefresh,
  onContinue,
  onPreview
}: {
  conversation: AssistantConversation
  approvals: ReturnType<typeof usePersonalAssistantApprovals>
  workspaceLabels: ReadonlyMap<string, string>
  onContinue: (work: WorkCardData) => void
  onPreview: (workRef: string) => void
} & MessageScope) {
  const { t } = useTranslation()
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const items = useMemo(() => {
    const { entries, work } = conversation
    const delivered = new Set(
      entries.flatMap((entry) => (entry.kind === 'answer' ? entry.attachments.map((file) => file.fileEntryId) : []))
    )
    const cards = [
      ...work.map((card) => ({
        ...card,
        artifacts: card.artifacts.filter((file) => !delivered.has(file.fileEntryId))
      })),
      ...(approvals.pending ?? []).map((request, index, all) => ({
        ...request,
        position: all.length > 1 ? `${index + 1} / ${all.length}` : undefined
      }))
    ].sort((a, b) => a.createdAt - b.createdAt)
    // Entries already follow declaration order. A later completion time must not move a block.
    const timeline: (AssistantEntry | (typeof cards)[number])[] = []
    let next = 0
    for (const entry of entries) {
      while (next < cards.length && cards[next].createdAt < entry.createdAt) timeline.push(cards[next++])
      timeline.push(entry)
    }
    return timeline.concat(cards.slice(next))
  }, [conversation, approvals.pending])
  useLayoutEffect(() => {
    const view = viewport.current
    if (!view?.firstElementChild) return
    const scroll = () => {
      if (follow.current) view.scrollTop = view.scrollHeight
    }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(view.firstElementChild)
    return () => observer.disconnect()
  }, [items])
  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto px-4"
      ref={viewport}
      onScroll={({ currentTarget: v }) => {
        follow.current = v.scrollHeight - v.scrollTop - v.clientHeight < 72
      }}>
      <div
        role="log"
        aria-label={t('personal_assistant.conversation')}
        className="mx-auto flex max-w-3xl flex-col gap-5 px-1 py-6">
        {items.map((item) => {
          if ('kind' in item) {
            return <PublicMessage key={item.id} entry={item} artifactScope={artifactScope} onRefresh={onRefresh} />
          }
          if ('approvalId' in item) {
            return (
              <ApprovalCard
                key={item.approvalId}
                approval={item}
                position={item.position}
                respond={(approved, updatedInput) => approvals.respond(item.approvalId, approved, updatedInput)}
                onPreviewWork={onPreview}
              />
            )
          }
          return (
            <WorkCard
              key={item.workRef}
              work={item}
              artifactScope={artifactScope}
              workspaceLabel={item.workspaceId ? workspaceLabels.get(item.workspaceId) : undefined}
              onContinue={
                artifactScope === undefined || item.continuation?.coordinatorWorkspaceId === artifactScope
                  ? onContinue
                  : undefined
              }
              onPreview={onPreview}
            />
          )
        })}
        {approvals.error ? (
          <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
            {t('personal_assistant.approval.load_error')}
            <Button size="sm" variant="ghost" onClick={() => void approvals.retry()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function CoordinatorModelSelector({
  modelId,
  onSelect
}: {
  modelId: UniqueModelId | null
  onSelect: (modelId: UniqueModelId) => Promise<void>
}) {
  const { t } = useTranslation()
  const { model } = useModelById(modelId)
  const { providers } = useProviders()
  const filter = useAgentModelFilter('pi-durable')
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <DefaultModelSelector
        model={model}
        providers={providers}
        filter={filter}
        placeholder={t('personal_assistant.select_model')}
        includeAgentOnlyModels
        className="max-w-60 rounded-full border-transparent bg-transparent"
        onSelect={(next) => {
          if (next) void onSelect(next.id).catch(() => toast.error(t('personal_assistant.model.failed')))
        }}
      />
      <span className="truncate text-xs text-muted-foreground">{t('personal_assistant.model.all')}</span>
    </div>
  )
}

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
  return (
    <>
      {!isProject ? (
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-4">
          <h1 className="truncate text-sm font-medium">{t('title.personal_assistant')}</h1>
          <div className="flex min-w-0 items-center gap-1">
            <ProjectScopePicker
              projects={projects}
              workspaceId={workspaceId}
              onChange={(next) => {
                setWorkspaceId(next)
                setSubmissionError(undefined)
              }}
            />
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
                      variant="ghost"
                      key={work.workRef}
                      className="flex h-auto w-full items-start justify-start gap-3 py-2"
                      onClick={() => preview(work.workRef)}>
                      <span className="min-w-0 flex-1 text-left">
                        <span className="block truncate">{work.title}</span>
                        {work.workspaceId ? (
                          <span className="block truncate text-xs text-muted-foreground">
                            {workspaceLabels.get(work.workspaceId)}
                          </span>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted-foreground">{t(workStatusKeys[work.status])}</span>
                    </Button>
                  ))}
                </PopoverContent>
              </Popover>
            ) : null}
          </div>
        </header>
      ) : null}
      {empty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-end gap-3 px-6 pb-6 text-center">
          <BotMessageSquare aria-hidden className="size-8 text-muted-foreground" />
          <h2 className="text-xl font-medium">{t('personal_assistant.welcome')}</h2>
          <p className="text-sm text-muted-foreground">{t('personal_assistant.welcome_hint')}</p>
        </div>
      ) : (
        <Timeline
          conversation={data}
          approvals={approvals}
          workspaceLabels={workspaceLabels}
          artifactScope={coordinatorWorkspaceId}
          onRefresh={!modelId || continuationPending || (isProject && blocked) ? undefined : refetch}
          onContinue={select}
          onPreview={preview}
        />
      )}
      <div className="mx-auto w-full max-w-[52rem] shrink-0 px-3 pb-4">
        {!modelId ? (
          <p className="mb-2 text-center text-sm text-muted-foreground" role="status">
            {t('personal_assistant.model_required')}
          </p>
        ) : null}
        {blocked || message ? (
          <p role="alert" className="mb-2 text-center text-sm text-error">
            {blocked ?? message}
          </p>
        ) : null}
        <PersonalAssistantComposer
          onSubmit={submit}
          leftControls={<CoordinatorModelSelector modelId={modelId} onSelect={setSharedModel} />}
          disabled={continuationPending || !modelId || !!blocked}
          focusKey={selected ? selected.workRef + selected.revision : undefined}
          workspaceId={!isProject && data.schedulingEnabled === true && !selected && !blocked ? workspaceId : undefined}
          topContent={
            selected ? (
              <div className="mx-3 mt-2 flex items-center gap-2">
                <div className="min-w-0">
                  <span className="block truncate text-sm font-medium">{selected.title}</span>
                  {selected.workspaceId ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {workspaceLabels.get(selected.workspaceId)}
                    </span>
                  ) : null}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t('personal_assistant.work.revision', { revision: selected.revision })}
                </span>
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
            ) : null
          }
        />
      </div>
      {empty ? <div className="flex-1" aria-hidden /> : null}
      {previewRef ? (
        <WorkDetails
          work={detailWork}
          artifactScope={coordinatorWorkspaceId}
          workspaceLabel={detailWork?.workspaceId ? workspaceLabels.get(detailWork.workspaceId) : undefined}
          onContinue={(item) => {
            closePreview()
            select(item)
          }}
          onClose={closePreview}
        />
      ) : null}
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
