import { ChevronLeft, CornerDownLeft, Loader2, Settings2, X } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import {
  RightPanel,
  type RightPanelCapability,
  type RightPanelComponentProps,
  RightPanelProvider,
  RightPanelViewport,
  useRightPanelActions
} from '@renderer/components/chat/panes/Shell'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import { cn } from '@renderer/utils/style'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'

import { PlansPanel } from './PlanCard'
import { AttachmentButtons, WorkNotices, WorkStatusBadge, workStatusKeys } from './WorkCard'
import { WorkModelPanel } from './WorkModelPanel'
import { WorkProcess } from './WorkProcess'

export type SidebarTab = 'work' | 'plans'

type Details = {
  tab: SidebarTab
  onTabChange: (tab: SidebarTab) => void
  schedulingEnabled?: boolean
  onOpenSettings: () => void
  works: readonly WorkCardData[]
  workspaceLabels: ReadonlyMap<string, string>
  pendingApprovalWorkRefs: ReadonlySet<string>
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
}

type Scope = Details & { title: string }

function WorkListDot({ status, awaiting }: { status: WorkCardData['status']; awaiting: boolean }) {
  if (awaiting) return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" />
  if (status === 'running')
    return <Loader2 aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info motion-safe:animate-spin" />
  if (status === 'completed') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-success" />
  if (status === 'failed') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-error" />
  if (status === 'blocked') return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" />
  return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-muted-foreground" />
}

function WorkDetails({ scope }: RightPanelComponentProps<Scope>) {
  const { t } = useTranslation()
  const rightPanelActions = useRightPanelActions()
  const panelRef = useRef<HTMLDivElement>(null)
  const {
    title,
    tab,
    onTabChange,
    schedulingEnabled,
    onOpenSettings,
    works,
    workspaceLabels,
    pendingApprovalWorkRefs,
    onBackToList,
    workRef,
    work,
    workspaceLabel,
    artifactScope,
    loading,
    onContinue,
    pendingApprovals,
    onRespondApproval,
    onPreviewWork
  } = scope
  const hasPendingApprovals = Boolean(pendingApprovals?.length)
  const available = work ? work.blocker !== 'unavailable' : false
  const showPlans = schedulingEnabled === true && tab === 'plans'

  const awaitingWork = works.filter((item) => pendingApprovalWorkRefs.has(item.workRef))
  const runningWork = works.filter((item) => item.status === 'running' && !pendingApprovalWorkRefs.has(item.workRef))
  const recentWork = works.filter((item) => item.status !== 'running' && !pendingApprovalWorkRefs.has(item.workRef))
  const workGroups = [
    { key: 'awaiting', label: t('personal_assistant.work.group.awaiting'), items: awaitingWork, awaiting: true },
    { key: 'running', label: t('personal_assistant.work.group.running'), items: runningWork, awaiting: false },
    { key: 'recent', label: t('personal_assistant.work.group.recent'), items: recentWork, awaiting: false }
  ].filter((group) => group.items.length > 0)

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
                {pendingApprovalWorkRefs.size > 0 ? (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
                ) : works.length > 0 ? (
                  <span className="tabular-nums text-muted-foreground">{works.length}</span>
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
              {!workRef && works.length > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">{works.length}</span>
                </>
              ) : null}
            </div>
          )}
          {!showPlans && workRef && hasPendingApprovals ? (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-warning">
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

      {showPlans ? (
        <PlansPanel />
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
                    <span aria-hidden>·</span>
                    <span className="select-text font-mono [overflow-wrap:anywhere]">#{work.workRef}</span>
                  </div>
                  <WorkNotices work={work} hasPendingApproval={hasPendingApprovals} />
                </div>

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
          {works.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">{t('personal_assistant.work.empty')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              {workGroups.map((group) => (
                <section key={group.key} className="space-y-1.5">
                  <h3 className="px-2 text-xs font-medium text-muted-foreground">{group.label}</h3>
                  <div className="space-y-1">
                    {group.items.map((item) => {
                      const itemWorkspace = item.workspaceId ? workspaceLabels.get(item.workspaceId) : undefined
                      const subtitle = [item.owner, itemWorkspace].filter(Boolean).join(' · ')
                      return (
                        <button
                          key={item.workRef}
                          type="button"
                          onClick={() => onPreviewWork?.(item.workRef)}
                          className="flex w-full items-start justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/60">
                          <WorkListDot status={item.status} awaiting={group.awaiting} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {item.title || t('personal_assistant.work.placeholder')}
                            </span>
                            {subtitle ? (
                              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{subtitle}</span>
                            ) : null}
                          </span>
                          <span
                            className={
                              group.awaiting
                                ? 'mt-0.5 shrink-0 text-xs font-medium text-warning'
                                : 'mt-0.5 shrink-0 text-xs text-muted-foreground'
                            }>
                            {group.awaiting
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
    resolve: ({ title }) => ({
      id: 'work-details',
      instanceKey: 'work-details',
      headerMode: 'content',
      canMaximize: false,
      title,
      readiness: 'ready',
      whenHidden: 'close'
    })
  }
]

export function WorkDetailsPanel({
  children,
  open,
  centerTopOverlay,
  onClose,
  ...details
}: Details & {
  children: ReactNode
  open: boolean
  centerTopOverlay?: ReactNode
  onClose: () => void
}) {
  const { t } = useTranslation()
  const title = t('personal_assistant.work.details')
  const asideLabel =
    details.tab === 'plans' && details.schedulingEnabled === true
      ? t('personal_assistant.plan.list')
      : details.workRef !== undefined
        ? details.work?.title || title
        : t('personal_assistant.work.list')
  return (
    <RightPanelProvider
      capabilities={panels}
      scope={{ ...details, title }}
      defaultOpen={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}>
      <ConversationShell
        hideLeftPane
        centerOverlay={centerTopOverlay}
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
