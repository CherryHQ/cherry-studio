import dayjs from 'dayjs'
import { ChevronLeft, CornerDownLeft, Loader2, Moon, Settings2, X } from 'lucide-react'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentDiffSourceContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import {
  RightPanel,
  type RightPanelCapability,
  type RightPanelComponentProps,
  RightPanelHeaderControls,
  RightPanelProvider,
  RightPanelViewport,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { type DiffReviewTargetRequest, LazyDiffReviewPanel } from '@renderer/components/diff/LazyDiffReviewPanel'
import type { DiffLineComment } from '@renderer/components/diff/StyledDiffView'
import { cn } from '@renderer/utils/style'
import type { AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'

import { PlansPanel } from './PlanCard'
import { AttachmentButtons, WorkNotices, WorkStatusBadge, workStatusKeys } from './WorkCard'
import { WorkModelPanel } from './WorkModelPanel'
import { WorkProcess } from './WorkProcess'
import { WorkWorktreeSection } from './WorkWorktreeSection'

const EMPTY_PA_DIFF_SOURCE: AgentDiffSourceContribution = {
  id: 'pa-worktree-empty',
  listScopes: () => [],
  listFiles: async () => [],
  loadFileDiff: async () => {
    throw new Error('No built-in PA diff content')
  }
}

function formatBriefTimestamp(createdAt: number): string {
  const time = dayjs(createdAt)
  return time.isSame(dayjs(), 'day') ? time.format('HH:mm') : time.format('MM/DD HH:mm')
}

export type SidebarTab = 'work' | 'plans'

type QuestionRow = Pick<PersonalAssistantApproval, 'approvalId' | 'source'> & {
  title: string
  workspaceId?: string
}

export function groupSidebarWork(
  works: readonly WorkCardData[],
  pendingApprovalWorkRefs: ReadonlySet<string>,
  timeline: readonly PersonalAssistantApproval[]
) {
  // Questions have individual cards. Tool approvals share their work's details panel.
  const workspaceByWorkRef = new Map<string, string>()
  for (const work of works) {
    if (work.workspaceId) workspaceByWorkRef.set(work.workRef, work.workspaceId)
  }
  const awaiting: (QuestionRow | WorkCardData)[] = []
  const questioned = new Set<string>()
  for (const { approvalId, preview, source } of timeline) {
    if (preview.kind !== 'question') continue
    const workspaceId = source?.workRef ? workspaceByWorkRef.get(source.workRef) : undefined
    awaiting.push({ approvalId, title: preview.questions[0].question, source, workspaceId })
    if (source?.workRef) questioned.add(source.workRef)
  }
  const running: WorkCardData[] = []
  const recent: WorkCardData[] = []
  for (const work of works) {
    if (pendingApprovalWorkRefs.has(work.workRef)) awaiting.push(work)
    else if (!questioned.has(work.workRef)) {
      if (work.blocker === 'needs_review') awaiting.push(work)
      else if (work.status === 'running') running.push(work)
      else recent.push(work)
    }
  }
  return { awaiting, running, recent }
}

type Details = {
  tab: SidebarTab
  onTabChange: (tab: SidebarTab) => void
  schedulingEnabled?: boolean
  onOpenSettings: () => void
  groups: ReturnType<typeof groupSidebarWork>
  workspaceLabels: ReadonlyMap<string, string>
  onShowQuestion: (approvalId: string) => void
  onBackToList: () => void
  workRef?: string
  work?: WorkCardData
  workspaceLabel?: string
  loading?: boolean
  artifactScope?: string
  onContinue?: (work: WorkCardData) => void
  pendingApprovals?: readonly PersonalAssistantApproval[]
  onRespondApproval?: (approvalId: string, approved: boolean) => Promise<boolean>
  onPreviewWork?: (workRef: string) => void
  briefEntry?: AssistantEntry
  onOpenQuietHoursSettings?: () => void
  onDiffLineComment?: (work: WorkCardData, filePath: string, comment: DiffLineComment) => void
  onRequestRebase?: (work: WorkCardData, conflictFiles: string[]) => void
  onRequestCreatePr?: (work: WorkCardData, prompt: string) => void
  onWorktreeReleased?: () => void
  onCreateAmbientWatch?: (workspaceId?: string) => void
}

type Scope = Details & {
  title: string
  diffActive: boolean
  diffTargetRequest: DiffReviewTargetRequest | null
  onOpenDiff: (filePath?: string) => void
  onCloseDiff: () => void
}

function WorkListDot({ status }: { status: WorkCardData['status'] | 'awaiting' }) {
  if (status === 'awaiting') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" />
  if (status === 'running')
    return <Loader2 aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info motion-safe:animate-spin" />
  if (status === 'completed') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-success" />
  if (status === 'failed') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-error" />
  if (status === 'blocked') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" />
  return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-muted-foreground" />
}

function WorkDetails({ active, scope }: RightPanelComponentProps<Scope>) {
  const { t } = useTranslation()
  const rightPanelActions = useRightPanelActions()
  const rightPanelState = useRightPanelState()
  const panelRef = useRef<HTMLDivElement>(null)
  const {
    title,
    tab,
    onTabChange,
    schedulingEnabled,
    onOpenSettings,
    groups,
    workspaceLabels,
    onShowQuestion,
    onBackToList,
    workRef,
    work,
    workspaceLabel,
    artifactScope,
    loading,
    onContinue,
    pendingApprovals,
    onRespondApproval,
    onPreviewWork,
    briefEntry,
    onOpenQuietHoursSettings,
    onDiffLineComment,
    onRequestRebase,
    onRequestCreatePr,
    onWorktreeReleased,
    onCreateAmbientWatch,
    diffActive,
    diffTargetRequest,
    onOpenDiff,
    onCloseDiff
  } = scope
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('all')
  if (selectedWorkspaceId !== 'all' && !workspaceLabels.has(selectedWorkspaceId)) {
    setSelectedWorkspaceId('all')
  }
  const activeWorkspaceId =
    selectedWorkspaceId !== 'all' && workspaceLabels.has(selectedWorkspaceId) ? selectedWorkspaceId : 'all'
  const hasPendingApprovals = Boolean(pendingApprovals?.length)
  const available = work ? work.blocker !== 'unavailable' : false
  const showPlans = schedulingEnabled === true && tab === 'plans'
  const filteredGroups = useMemo(() => {
    if (activeWorkspaceId === 'all') return groups
    const matchesItem = (item: QuestionRow | WorkCardData) => item.workspaceId === activeWorkspaceId
    return {
      awaiting: groups.awaiting.filter(matchesItem),
      running: groups.running.filter(matchesItem),
      recent: groups.recent.filter(matchesItem)
    }
  }, [activeWorkspaceId, groups])
  const projectFilterEntries = useMemo(() => [...workspaceLabels.entries()], [workspaceLabels])
  const activeWorktree = work?.worktree && work.worktree.releasedAt === null ? work.worktree : null
  const worktreeSessionId = activeWorktree?.sessionId
  const worktreePath = activeWorktree?.path
  const workWorkspaceId = work?.workspaceId ?? ''
  const isWorkStreaming = work?.status === 'running'
  const diffScope = useMemo(
    () =>
      worktreeSessionId && worktreePath
        ? {
            sessionId: worktreeSessionId,
            workspaceId: workWorkspaceId,
            workspacePath: worktreePath,
            isStreaming: isWorkStreaming
          }
        : null,
    [isWorkStreaming, workWorkspaceId, worktreePath, worktreeSessionId]
  )

  if (diffActive && work && activeWorktree && diffScope) {
    const handleBackToWork = () => {
      if (rightPanelState.presentationMaximized) rightPanelActions.minimize()
      onCloseDiff()
    }
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div
          data-right-pane-header
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3.5 [-webkit-app-region:no-drag]">
          <button
            type="button"
            onClick={handleBackToWork}
            className="-ml-1.5 inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
            <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
            <span>{t('personal_assistant.worktree.back_to_work')}</span>
          </button>
          <RightPanelHeaderControls canMaximize />
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <LazyDiffReviewPanel
            active={active}
            scope={diffScope}
            builtInSource={EMPTY_PA_DIFF_SOURCE}
            targetRequest={diffTargetRequest}
            onLineComment={
              onDiffLineComment ? (filePath, comment) => onDiffLineComment(work, filePath, comment) : undefined
            }
          />
        </div>
      </div>
    )
  }

  const count = groups.awaiting.length + groups.running.length + groups.recent.length
  const filteredCount = filteredGroups.awaiting.length + filteredGroups.running.length + filteredGroups.recent.length
  const workGroups = [
    {
      key: 'awaiting',
      label: t('personal_assistant.work.group.awaiting'),
      items: filteredGroups.awaiting,
      awaiting: true
    },
    {
      key: 'running',
      label: t('personal_assistant.work.group.running'),
      items: filteredGroups.running,
      awaiting: false
    },
    {
      key: 'recent',
      label: t('personal_assistant.work.group.recent'),
      items: filteredGroups.recent,
      awaiting: false
    }
  ].filter((group) => group.items.length > 0)
  const showProjectFilter =
    workspaceLabels.size > 0 && (showPlans || (!briefEntry?.briefItems?.length && workRef === undefined))

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div
        data-right-pane-header
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3.5 [-webkit-app-region:no-drag]">
        <div className="flex min-w-0 items-center gap-2">
          {schedulingEnabled === true ? (
            <div className="inline-flex h-7 shrink-0 items-center rounded-lg bg-muted/60 p-0.5">
              <button
                type="button"
                aria-pressed={tab === 'work'}
                aria-label={t('personal_assistant.work.list')}
                onClick={() => onTabChange('work')}
                className={cn(
                  'inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors',
                  tab === 'work'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}>
                <span>{t('personal_assistant.work.list')}</span>
                {groups.awaiting.length > 0 ? (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                ) : count > 0 ? (
                  <span className="tabular-nums text-muted-foreground">{count}</span>
                ) : null}
              </button>
              <button
                type="button"
                aria-pressed={tab === 'plans'}
                onClick={() => onTabChange('plans')}
                className={cn(
                  'inline-flex h-6 items-center rounded-md px-2.5 text-xs transition-colors',
                  tab === 'plans'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}>
                <span>{t('personal_assistant.plan.list')}</span>
              </button>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <span className="truncate">{workRef ? title : t('personal_assistant.work.list')}</span>
              {!workRef && count > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">{count}</span>
                </>
              ) : null}
            </div>
          )}
          {schedulingEnabled !== true && workRef && hasPendingApprovals ? (
            <span className="min-w-0 truncate rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-warning">
              {t('personal_assistant.work.needs_confirmation_badge')}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip content={t('personal_assistant.shared_settings.title')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('personal_assistant.shared_settings.title')}
              onClick={onOpenSettings}
              className="size-7 shrink-0 text-muted-foreground hover:text-foreground">
              <Settings2 aria-hidden className="size-4" />
            </Button>
          </Tooltip>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('common.close_sidebar')}
            onClick={rightPanelActions.close}
            className="size-7 shrink-0 text-muted-foreground hover:text-foreground">
            <X aria-hidden className="size-4" />
          </Button>
        </div>
      </div>

      {showProjectFilter ? (
        <div
          role="group"
          aria-label={t('personal_assistant.work.filter_projects_label')}
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border-subtle px-3.5 py-2">
          <button
            type="button"
            aria-pressed={activeWorkspaceId === 'all'}
            onClick={() => setSelectedWorkspaceId('all')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-xs transition-colors',
              activeWorkspaceId === 'all'
                ? 'border-border-selected bg-muted font-medium text-foreground'
                : 'border-border-subtle bg-background text-muted-foreground hover:border-border hover:text-foreground'
            )}>
            {t('personal_assistant.work.filter_all_projects')}
          </button>
          {projectFilterEntries.map(([id, label]) => {
            const isActive = activeWorkspaceId === id
            return (
              <button
                key={id}
                type="button"
                title={label}
                aria-pressed={isActive}
                onClick={() => setSelectedWorkspaceId(id)}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-xs transition-colors',
                  isActive
                    ? 'border-border-selected bg-muted font-medium text-foreground'
                    : 'border-border-subtle bg-background text-muted-foreground hover:border-border hover:text-foreground'
                )}>
                <span className="max-w-36 truncate">{label}</span>
              </button>
            )
          })}
        </div>
      ) : null}

      {showPlans ? (
        <PlansPanel
          workspaceId={activeWorkspaceId === 'all' ? undefined : activeWorkspaceId}
          onCreateAmbientWatch={
            onCreateAmbientWatch
              ? () => onCreateAmbientWatch(activeWorkspaceId === 'all' ? undefined : activeWorkspaceId)
              : undefined
          }
        />
      ) : briefEntry?.briefItems?.length ? (
        <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'p-4' }}>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col items-start gap-1">
              <button
                type="button"
                aria-label={t('common.back')}
                onClick={onBackToList}
                className="-ml-1.5 mb-0.5 inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
                <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
                <span>{t('personal_assistant.work.list')}</span>
              </button>
              <h2 className="flex items-center gap-1.5 text-sm leading-5 font-semibold text-foreground">
                <Moon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{t('personal_assistant.brief.panel_title')}</span>
              </h2>
              <p className="text-xs text-muted-foreground">{t('personal_assistant.brief.panel_description')}</p>
            </div>
            <ul className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-card">
              {briefEntry.briefItems.map((item) => (
                <li key={item.id} className="space-y-1 px-3.5 py-2.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate text-xs font-medium text-foreground">
                      {item.title || t('personal_assistant.notice_badge')}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {formatBriefTimestamp(item.createdAt)}
                    </span>
                  </div>
                  <p className="text-xs leading-5 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                    {item.text}
                  </p>
                  {item.attachments?.length ? (
                    <div className="pt-1">
                      <AttachmentButtons
                        source={{ ...briefEntry, attachments: item.attachments }}
                        artifactScope={artifactScope}
                      />
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            {onOpenQuietHoursSettings ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onOpenQuietHoursSettings}
                className="w-fit text-xs">
                {t('personal_assistant.brief.adjust_settings')}
              </Button>
            ) : null}
          </div>
        </ScrollArea>
      ) : workRef !== undefined ? (
        !work ? (
          <div className="space-y-3 p-4">
            <button
              type="button"
              aria-label={t('common.back')}
              onClick={onBackToList}
              className="-ml-1 inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
              <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
              <span>{t('personal_assistant.work.list')}</span>
            </button>
            <p role="status" className="text-sm text-muted-foreground">
              {t(loading ? 'common.loading' : 'personal_assistant.work.unavailable')}
            </p>
          </div>
        ) : (
          <>
            <ScrollArea
              key={JSON.stringify([artifactScope, work.workspaceId, work.workRef, work.revision])}
              className="min-h-0 flex-1"
              contentProps={{ className: 'p-4' }}>
              <div ref={panelRef} className="flex flex-col gap-5">
                <div className="flex flex-col items-start gap-1.5">
                  <button
                    type="button"
                    aria-label={t('common.back')}
                    onClick={onBackToList}
                    className="-ml-1.5 mb-0.5 inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
                    <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
                    <span>{t('personal_assistant.work.list')}</span>
                  </button>
                  {hasPendingApprovals ? (
                    <button
                      type="button"
                      onClick={() => {
                        panelRef.current
                          ?.querySelector('[data-inline-approval]')
                          ?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
                      }}
                      className="inline-flex items-center gap-1.5 rounded-sm text-xs font-medium text-warning hover:underline">
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                      <span>{t('personal_assistant.work.awaiting_confirmation')}</span>
                    </button>
                  ) : (
                    <WorkStatusBadge work={work} />
                  )}
                  <h2 dir="auto" className="text-sm leading-5 font-semibold text-foreground [overflow-wrap:anywhere]">
                    {work.title || t('personal_assistant.work.placeholder')}
                  </h2>
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
                    {work.owner ? <span className="max-w-full truncate">{work.owner}</span> : null}
                    {work.owner && workspaceLabel ? <span aria-hidden>·</span> : null}
                    {workspaceLabel ? (
                      <span className="max-w-full truncate" title={workspaceLabel}>
                        {workspaceLabel}
                      </span>
                    ) : null}
                    {work.owner || workspaceLabel ? <span aria-hidden>·</span> : null}
                    <span>{t('personal_assistant.work.revision', { revision: work.revision })}</span>
                  </div>
                  <WorkNotices work={work} hasPendingApproval={hasPendingApprovals} />
                </div>

                {work.worktree ? (
                  <WorkWorktreeSection
                    work={work}
                    artifactScope={artifactScope}
                    onOpenDiff={onOpenDiff}
                    onRequestRebase={onRequestRebase}
                    onRequestCreatePr={onRequestCreatePr ? (prompt) => onRequestCreatePr(work, prompt) : undefined}
                    onReleased={onWorktreeReleased}
                  />
                ) : null}

                {work.artifacts.length > 0 ? (
                  <section className="space-y-2">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {t('personal_assistant.work.deliverables')}
                    </h3>
                    <AttachmentButtons source={work} artifactScope={artifactScope} variant="inspector" />
                  </section>
                ) : null}

                {available ? (
                  <WorkProcess
                    work={work}
                    workspaceId={artifactScope}
                    pendingApprovals={pendingApprovals}
                    onRespondApproval={onRespondApproval}
                    onPreviewWork={onPreviewWork}
                  />
                ) : null}
              </div>
            </ScrollArea>

            {available ? (
              <div className="shrink-0 space-y-2.5 border-t border-border-subtle p-3.5">
                {onContinue ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t('personal_assistant.work.continue')}
                    className="h-8 w-full justify-center gap-1.5 rounded-lg bg-card text-xs font-medium text-foreground"
                    onClick={() => onContinue(work)}>
                    <CornerDownLeft aria-hidden className="size-3.5 text-muted-foreground" />
                    <span>{t('personal_assistant.work.continue')}</span>
                  </Button>
                ) : null}
                <WorkModelPanel work={work} workspaceId={artifactScope} />
              </div>
            ) : null}
          </>
        )
      ) : (
        <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'p-3.5' }}>
          {filteredCount === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">{t('personal_assistant.work.empty')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              {workGroups.map((group) => (
                <section key={group.key} className="space-y-1.5">
                  <h3 className="px-2 text-xs font-medium text-muted-foreground">{group.label}</h3>
                  <div className="space-y-1">
                    {group.items.map((item) => {
                      const question = 'approvalId' in item
                      const subtitle = question
                        ? [item.source?.workTitle, item.source?.agentName]
                        : [item.owner, item.workspaceId && workspaceLabels.get(item.workspaceId)]
                      const context = subtitle.filter(Boolean).join(' · ')
                      return (
                        <button
                          key={question ? `question:${item.approvalId}` : item.workRef}
                          type="button"
                          onClick={() => (question ? onShowQuestion(item.approvalId) : onPreviewWork?.(item.workRef))}
                          className="flex w-full items-start justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/60">
                          <WorkListDot status={question || group.awaiting ? 'awaiting' : item.status} />
                          <span className="min-w-0 flex-1">
                            <span
                              title={question ? item.title : undefined}
                              className={cn(
                                'text-sm font-medium text-foreground',
                                question ? 'line-clamp-2 [overflow-wrap:anywhere]' : 'block truncate'
                              )}>
                              {item.title || t('personal_assistant.work.placeholder')}
                            </span>
                            {context ? (
                              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{context}</span>
                            ) : null}
                          </span>
                          <span
                            className={
                              group.awaiting
                                ? 'mt-0.5 shrink-0 text-xs font-medium text-warning'
                                : 'mt-0.5 shrink-0 text-xs text-muted-foreground'
                            }>
                            {question
                              ? t('personal_assistant.work.answer_question')
                              : group.awaiting
                                ? t('personal_assistant.work.review_approval')
                                : t(workStatusKeys[item.status])}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </ScrollArea>
      )}
    </div>
  )
}

const panels: RightPanelCapability<Scope>[] = [
  {
    component: WorkDetails,
    resolve: ({ title, diffActive }) => ({
      id: 'work-details',
      instanceKey: 'work-details',
      headerMode: 'content',
      canMaximize: diffActive,
      title,
      readiness: 'ready',
      whenHidden: 'close'
    })
  }
]

export function WorkDetailsPanel({
  children,
  open,
  topBarCenter,
  topRightTool,
  onClose,
  ...details
}: Details & {
  children: ReactNode
  open: boolean
  topBarCenter?: ReactNode
  topRightTool?: ReactNode
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [diffReview, setDiffReview] = useState<{ workRef: string; filePath?: string; seq: number } | null>(null)
  const title = t('personal_assistant.work.details')
  const diffActive = Boolean(
    open &&
    diffReview &&
    details.workRef &&
    diffReview.workRef === details.workRef &&
    details.work?.worktree &&
    details.work.worktree.releasedAt === null &&
    !details.briefEntry &&
    !(details.schedulingEnabled === true && details.tab === 'plans')
  )
  const diffTargetRequest = useMemo<DiffReviewTargetRequest | null>(() => {
    if (!diffActive || !diffReview || !details.work?.worktree) return null
    const baseRef = details.work.worktree.baseRef?.replace(/^refs\/heads\//, '')
    const scopeId = baseRef ? `vcs:target:${encodeURIComponent(baseRef)}` : 'vcs:working'
    return {
      seq: diffReview.seq,
      target: {
        kind: 'scope',
        scopeId,
        ...(diffReview.filePath ? { filePath: diffReview.filePath } : {})
      }
    }
  }, [details.work?.worktree, diffActive, diffReview])
  const handleOpenDiff = (filePath?: string) => {
    if (!details.workRef) return
    setDiffReview((prev) => ({ workRef: details.workRef!, filePath, seq: (prev?.seq ?? 0) + 1 }))
  }
  const handleCloseDiff = () => setDiffReview(null)
  const handleBackToList = () => {
    setDiffReview(null)
    details.onBackToList()
  }
  const handleClose = () => {
    setDiffReview(null)
    onClose()
  }
  const asideLabel = details.briefEntry
    ? t('personal_assistant.brief.panel_title')
    : details.tab === 'plans' && details.schedulingEnabled === true
      ? t('personal_assistant.plan.list')
      : details.workRef !== undefined
        ? details.work?.title || title
        : t('personal_assistant.work.list')
  return (
    <RightPanelProvider
      capabilities={panels}
      scope={{
        ...details,
        onBackToList: handleBackToList,
        title,
        diffActive,
        diffTargetRequest,
        onOpenDiff: handleOpenDiff,
        onCloseDiff: handleCloseDiff
      }}
      defaultOpen={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose()
      }}>
      <ConversationShell
        hideLeftPane
        topBarCenter={topBarCenter}
        topRightTool={topRightTool}
        center={children}
        rightPane={
          <RightPanelViewport>
            <aside aria-label={asideLabel} className="h-full">
              <RightPanel />
            </aside>
          </RightPanelViewport>
        }
      />
    </RightPanelProvider>
  )
}
