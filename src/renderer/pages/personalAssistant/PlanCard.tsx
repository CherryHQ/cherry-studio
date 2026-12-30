import { ChevronDown, ChevronUp, Plus } from 'lucide-react'
import { type FormEvent, type ReactElement, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DateTimePicker,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Field,
  FieldError,
  FieldLabel,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import {
  formStateToTrigger,
  getTriggerSummary,
  getWeekdayLabel,
  parseScheduleDate,
  preserveCompatibleTriggerMetadata,
  scheduleForKind,
  scheduleInputsEqual,
  triggerToFormState,
  triggersEqual,
  type ScheduleFormState,
  type ScheduleKind
} from '@renderer/components/ScheduledTask/scheduleForm'
import { useDataChange, useInvalidateCache, useQuery } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { PlanCardData, PlanRunReceipt } from '@shared/data/api/schemas/paSchedules'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { InputFor } from '@shared/ipc/types'

import { referencesFor } from './workReference'

type Change = InputFor<'ai.pa.schedule.change'>
type RunRequest = Extract<Change, { action: 'run' }>
type EditPatch = Extract<Change, { action: 'edit' }>['patch']

const states = {
  active: 'agent.tasks.status.active',
  paused: 'agent.tasks.status.paused',
  completed: 'agent.tasks.status.completed',
  missed: 'agent.tasks.status.missed',
  blocked: 'personal_assistant.work.status.blocked'
} as const satisfies Record<PlanCardData['state'], string>

const owners = {
  global: 'title.personal_assistant',
  project: 'personal_assistant.plan.owner.project',
  work: 'personal_assistant.plan.owner.work'
} as const satisfies Record<PlanCardData['owner'], string>

const execution = {
  remind: 'personal_assistant.plan.execution.remind',
  work: 'personal_assistant.plan.execution.work',
  coordinate: 'personal_assistant.plan.execution.coordinate'
} as const satisfies Record<PlanCardData['execution'], string>

const delivery = {
  always: 'personal_assistant.plan.delivery.always',
  conditional: 'personal_assistant.plan.delivery.conditional',
  silent: 'personal_assistant.plan.delivery.silent'
} as const satisfies Record<PlanCardData['delivery'], string>

const awareness = {
  lookup: 'personal_assistant.plan.awareness.lookup',
  next_turn: 'personal_assistant.plan.awareness.next_turn',
  wake: 'personal_assistant.plan.awareness.wake'
} as const satisfies Record<PlanCardData['awareness'], string>

const blockers = {
  unavailable: 'personal_assistant.plan.unavailable',
  binding: 'personal_assistant.plan.binding_unavailable'
} as const satisfies Record<NonNullable<PlanCardData['blocker']>, string>

const receiptOutcomes = {
  notified: 'personal_assistant.plan.receipt.notified',
  dispatched_work: 'personal_assistant.plan.receipt.dispatched_work',
  no_change: 'personal_assistant.plan.receipt.no_change',
  quiet_hours: 'personal_assistant.plan.receipt.quiet_hours',
  failed: 'personal_assistant.plan.receipt.failed',
  missed: 'personal_assistant.plan.receipt.missed'
} as const satisfies Record<PlanRunReceipt['outcome'], string>

function receiptDotClass(outcome: PlanRunReceipt['outcome']): string {
  if (outcome === 'failed') return 'bg-error'
  if (outcome === 'missed') return 'bg-warning'
  if (outcome === 'quiet_hours') return 'bg-info'
  return 'bg-success'
}

function planTime(value: string | number, timezone: string, language: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return undefined
  const options = { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone } as const
  try {
    return new Intl.DateTimeFormat(language, options).format(date)
  } catch {
    return undefined
  }
}

type Draft = {
  base: PlanCardData
  timezone: string
  schedule: ScheduleFormState
  instruction: string
  delivery: PlanCardData['delivery']
  condition: string
  notifyDuringQuietHours: boolean
}

type DraftError = 'instruction' | 'delivery' | 'condition' | 'schedule'

function draftFor(plan: PlanCardData): Draft {
  return {
    base: plan,
    timezone: plan.timezone,
    schedule: { ...triggerToFormState(plan.trigger), timeoutMinutes: '' },
    instruction: plan.instruction,
    delivery: plan.delivery,
    condition: plan.condition ?? '',
    notifyDuringQuietHours: Boolean(plan.notifyDuringQuietHours)
  }
}

function patchFor(draft: Draft): EditPatch | DraftError {
  const { base, schedule } = draft
  const patch: EditPatch = {}
  if (!draft.instruction.trim()) return 'instruction'
  if (draft.instruction !== base.instruction) patch.instruction = draft.instruction
  if (draft.delivery !== base.delivery) patch.delivery = draft.delivery
  if (draft.delivery === 'conditional') {
    if (base.execution === 'remind') return 'delivery'
    if (!draft.condition.trim()) return 'condition'
    if (base.delivery !== 'conditional' || draft.condition !== base.condition) patch.condition = draft.condition
  }
  const timezone = draft.timezone.trim()
  if (!timezone || timezone.length > 120) return 'schedule'
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone })
  } catch {
    return 'schedule'
  }

  if (timezone !== base.timezone) patch.timezone = timezone
  if (!scheduleInputsEqual(schedule, draftFor(base).schedule)) {
    const parsed = formStateToTrigger(schedule)
    if (!parsed) return 'schedule'
    const preserved = preserveCompatibleTriggerMetadata(base.trigger, parsed)
    const trigger = preserved.kind === 'cron' ? { ...preserved, timezone } : preserved
    if (!triggersEqual(base.trigger, trigger)) patch.trigger = trigger
  }
  if (draft.notifyDuringQuietHours !== Boolean(base.notifyDuringQuietHours)) {
    patch.notifyDuringQuietHours = draft.notifyDuringQuietHours
  }
  return patch
}

function RunDetail({ label, value }: { label: string; value: string }) {
  const id = useId()
  return (
    <>
      <dt id={id}>{label}</dt>
      <dd className="tabular-nums" aria-labelledby={id}>
        {value}
      </dd>
    </>
  )
}

type PlanCardProps = {
  plan: PlanCardData
  reference?: string
  onRefresh?: () => Promise<void>
  pendingRuns?: Map<string, RunRequest>
}

export function PlanCard({ plan, reference, onRefresh, pendingRuns }: PlanCardProps) {
  const { t, i18n } = useTranslation()
  const invalidate = useInvalidateCache()
  const refresh = onRefresh ?? (() => invalidate('/pa/schedules'))
  const titleId = useId()
  const instructionId = useId()
  const busyRef = useRef(false)
  const localRuns = useRef(new Map<string, RunRequest>())
  const runRequests = pendingRuns ?? localRuns.current
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<'conflict' | 'failed' | 'unavailable'>()
  const [runRequested, setRunRequested] = useState(false)
  const [draft, setDraft] = useState<Draft>()
  const [conflictRevision, setConflictRevision] = useState<number>()
  const [removeRevision, setRemoveRevision] = useState<number>()
  const [invalid, setInvalid] = useState<DraftError>()
  const [receiptsExpanded, setReceiptsExpanded] = useState(false)
  const planActions = plan.actions
  const recentRuns = plan.recentRuns?.slice(0, 5) ?? []
  const latestRun = recentRuns[0]
  const pendingRun = runRequests.get(plan.id)
  const language = i18n.resolvedLanguage ?? i18n.language
  const numbers = new Intl.NumberFormat(language)
  const when = (value: string | number) => planTime(value, plan.timezone, language)
  const summary =
    plan.trigger.kind === 'once'
      ? (when(plan.trigger.at) ?? t('common.none'))
      : getTriggerSummary(plan.trigger, t, language)
  const staleDraft = !!draft && (draft.base.revision !== plan.revision || conflictRevision === draft.base.revision)
  const canReview = !!draft && draft.base.revision !== plan.revision
  const removeStale = removeRevision !== undefined && removeRevision !== plan.revision
  const issueText =
    issue === 'conflict'
      ? t('personal_assistant.plan.conflict')
      : issue === 'unavailable'
        ? t('personal_assistant.plan.unavailable')
        : t('personal_assistant.plan.action_error')

  async function change(request: Change): Promise<boolean> {
    if (busyRef.current || !planActions.includes(request.action)) return false
    busyRef.current = true
    setBusy(true)
    setIssue(undefined)
    setRunRequested(false)
    if (request.action === 'run') runRequests.set(plan.id, request)
    try {
      await ipcApi.request('ai.pa.schedule.change', request)
      if (request.action === 'run') {
        runRequests.delete(plan.id)
        setRunRequested(true)
      }
      return true
    } catch (error) {
      const code = error instanceof IpcError ? error.code : undefined
      if (code === 'CONFLICT') {
        setIssue('conflict')
        if (request.action === 'edit') setConflictRevision(request.expectedRevision)
      } else if (code === 'NOT_FOUND' || code === 'RESOURCE_LOCKED' || code === IpcErrorCode.FORBIDDEN_SENDER) {
        setIssue('unavailable')
      } else {
        setIssue('failed')
      }
      if (
        request.action === 'run' &&
        code &&
        [
          'CONFLICT',
          'NOT_FOUND',
          'RESOURCE_LOCKED',
          IpcErrorCode.FORBIDDEN_SENDER,
          IpcErrorCode.VALIDATION_FAILED,
          IpcErrorCode.ROUTE_NOT_FOUND
        ].includes(code)
      ) {
        runRequests.delete(plan.id)
      }
      return false
    } finally {
      await refresh().catch(() => undefined)
      busyRef.current = false
      setBusy(false)
    }
  }

  function run() {
    if (busyRef.current) return
    void change(
      pendingRun ?? {
        action: 'run',
        id: plan.id,
        expectedRevision: plan.revision,
        operationId: crypto.randomUUID()
      }
    )
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (!draft || staleDraft) return
    const patch = patchFor(draft)
    if (typeof patch === 'string') {
      setInvalid(patch)
      return
    }
    if (!Object.keys(patch).length) {
      setDraft(undefined)
      return
    }
    void change({ id: plan.id, action: 'edit', expectedRevision: draft.base.revision, patch }).then((saved) => {
      if (saved) setDraft(undefined)
    })
  }

  function review(keep: boolean) {
    if (!draft) return
    const latest = draftFor(plan)
    if (keep) {
      const base = draftFor(draft.base)
      if (draft.timezone !== base.timezone) latest.timezone = draft.timezone
      if (!scheduleInputsEqual(draft.schedule, base.schedule)) latest.schedule = draft.schedule
      if (draft.instruction !== base.instruction) latest.instruction = draft.instruction
      if (
        draft.delivery !== base.delivery ||
        (draft.delivery === 'conditional' && draft.condition !== base.condition)
      ) {
        latest.delivery = draft.delivery
        latest.condition = draft.condition
      }
      if (draft.notifyDuringQuietHours !== base.notifyDuringQuietHours) {
        latest.notifyDuringQuietHours = draft.notifyDuringQuietHours
      }
    }
    setDraft(latest)
    setInvalid(undefined)
    setConflictRevision(undefined)
    setIssue(undefined)
  }

  return (
    <article
      aria-labelledby={titleId}
      aria-describedby={instructionId}
      data-ui="personal-assistant.plan-card"
      data-plan-ref={plan.id}
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground transition-opacity',
        plan.state === 'paused' && 'opacity-75'
      )}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground tabular-nums">{summary}</span>
            {plan.projectName ? (
              <span
                dir="auto"
                className="inline-flex max-w-full items-center truncate rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {plan.projectName}
              </span>
            ) : null}
          </div>
          <h3 id={titleId} className="min-w-0 text-xs text-muted-foreground">
            {t(execution[plan.execution])}
            {reference ? <span className="ml-1.5 font-mono text-xs text-muted-foreground">{reference}</span> : null}
          </h3>
        </div>
        <span
          className={cn(
            'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium',
            plan.state === 'active'
              ? 'bg-success-subtle text-success-subtle-foreground'
              : plan.state === 'blocked' || plan.state === 'missed'
                ? 'bg-warning-subtle text-warning-subtle-foreground'
                : 'bg-muted text-muted-foreground'
          )}>
          {t(states[plan.state])}
        </span>
      </div>
      <ScrollArea className="max-h-40">
        <p
          id={instructionId}
          dir="auto"
          className="text-sm leading-6 text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
          {plan.instruction}
        </p>
      </ScrollArea>
      <dl
        aria-live="polite"
        className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-muted/30 px-3 py-2 text-xs [&_dd]:break-words [&_dt]:break-words [&_dt]:text-muted-foreground">
        <dt>{t('personal_assistant.plan.owner.label')}</dt>
        <dd>{t(owners[plan.owner])}</dd>
        {plan.target ? (
          <>
            <dt>{t('personal_assistant.plan.target')}</dt>
            <dd>{plan.target.name}</dd>
          </>
        ) : null}
        {plan.sources.length ? (
          <>
            <dt>{t('personal_assistant.plan.sources')}</dt>
            <dd>
              <ul>
                {plan.sources.map((source) => (
                  <li key={source.ref}>{source.name}</li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        <dt>{t('agent.tasks.frequency.label')}</dt>
        <dd>{summary}</dd>
        <dt>{t('personal_assistant.plan.timezone')}</dt>
        <dd>{plan.timezone}</dd>
        <dt>{t('personal_assistant.plan.awareness.label')}</dt>
        <dd>{t(awareness[plan.awareness])}</dd>
        <dt>{t('personal_assistant.plan.delivery.label')}</dt>
        <dd>
          {t(delivery[plan.delivery])}
          {plan.delivery === 'conditional' && plan.condition ? <p dir="auto">{plan.condition}</p> : null}
        </dd>
        <RunDetail
          label={t('agent.tasks.nextRun')}
          value={plan.state === 'active' && plan.nextRun ? (when(plan.nextRun) ?? t('common.none')) : t('common.none')}
        />
        {plan.initialCheckFinishedAt !== undefined ? (
          <RunDetail
            label={t('personal_assistant.plan.initial_check_finished')}
            value={when(plan.initialCheckFinishedAt) ?? t('common.none')}
          />
        ) : null}
        <RunDetail label={t('agent.tasks.runSummary.running')} value={numbers.format(plan.runningCount)} />
        <RunDetail label={t('personal_assistant.plan.queued')} value={numbers.format(plan.queuedCount)} />
        <RunDetail label={t('personal_assistant.plan.missed')} value={numbers.format(plan.missedCount)} />
      </dl>
      {plan.blocker ? <Alert type="warning" message={t(blockers[plan.blocker])} /> : null}
      {pendingRun && !busy ? <Alert type="warning" message={t('personal_assistant.plan.run_unknown')} /> : null}
      {issue && !pendingRun && !draft && removeRevision === undefined ? (
        <Alert type="error" message={issueText} />
      ) : null}
      {runRequested ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('personal_assistant.plan.run_requested')}
        </p>
      ) : null}
      {latestRun ? (
        <div className="space-y-1.5 rounded-lg border border-border-subtle bg-muted/20 px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', receiptDotClass(latestRun.outcome))} />
              {when(latestRun.at) ? (
                <span className="shrink-0 tabular-nums text-muted-foreground">{when(latestRun.at)}</span>
              ) : null}
              <span className="min-w-0 truncate text-foreground">{t(receiptOutcomes[latestRun.outcome])}</span>
              {latestRun.workRef ? (
                <span className="shrink-0 font-mono text-muted-foreground">#{latestRun.workRef}</span>
              ) : null}
            </div>
            {recentRuns.length > 1 || latestRun.summary ? (
              <button
                type="button"
                aria-expanded={receiptsExpanded}
                onClick={() => setReceiptsExpanded((prev) => !prev)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground">
                <span>
                  {t(
                    receiptsExpanded
                      ? 'personal_assistant.plan.receipt.collapse'
                      : 'personal_assistant.plan.receipt.history'
                  )}
                </span>
                {receiptsExpanded ? (
                  <ChevronUp aria-hidden className="size-3.5 shrink-0" />
                ) : (
                  <ChevronDown aria-hidden className="size-3.5 shrink-0" />
                )}
              </button>
            ) : null}
          </div>
          {receiptsExpanded ? (
            <div className="space-y-1.5 border-t border-border-subtle pt-1.5">
              {latestRun.summary ? (
                <p className="pl-3 text-xs text-muted-foreground [overflow-wrap:anywhere]">{latestRun.summary}</p>
              ) : null}
              {recentRuns.length > 1 ? (
                <ul className="space-y-1">
                  {recentRuns.slice(1).map((run) => (
                    <li key={run.id} className="space-y-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden
                          className={cn('size-1.5 shrink-0 rounded-full', receiptDotClass(run.outcome))}
                        />
                        {when(run.at) ? (
                          <span className="shrink-0 tabular-nums text-muted-foreground">{when(run.at)}</span>
                        ) : null}
                        <span className="min-w-0 truncate text-foreground">{t(receiptOutcomes[run.outcome])}</span>
                        {run.workRef ? (
                          <span className="shrink-0 font-mono text-muted-foreground">#{run.workRef}</span>
                        ) : null}
                      </div>
                      {run.summary ? (
                        <p className="pl-3 text-xs text-muted-foreground [overflow-wrap:anywhere]">{run.summary}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {planActions.length ? (
        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border-subtle pt-2.5">
          {planActions.includes('edit') ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setDraft(draftFor(plan))
                setConflictRevision(undefined)
                setIssue(undefined)
                setInvalid(undefined)
              }}>
              {t('common.edit')}
            </Button>
          ) : null}
          {planActions.includes('pause') ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void change({
                  id: plan.id,
                  expectedRevision: plan.revision,
                  action: 'pause'
                })
              }>
              {t('agent.tasks.pause')}
            </Button>
          ) : null}
          {planActions.includes('resume') ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void change({
                  id: plan.id,
                  expectedRevision: plan.revision,
                  action: 'resume'
                })
              }>
              {t('agent.tasks.resume')}
            </Button>
          ) : null}
          {planActions.includes('run') ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={run}>
              {pendingRun && !busy ? t('common.retry') : t('scheduledTasks.runNow')}
            </Button>
          ) : null}
          {planActions.includes('remove') ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setIssue(undefined)
                setRemoveRevision(plan.revision)
              }}>
              {t('personal_assistant.plan.remove')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {draft ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busyRef.current) {
              setDraft(undefined)
              setIssue(undefined)
            }
          }}>
          <DialogContent
            size="compact"
            className="flex max-h-[calc(100dvh-2rem)] flex-col"
            guardDismiss={busy}
            closeOnOverlayClick={false}
            closeLabel={t('common.close')}>
            <DialogHeader className="shrink-0">
              <DialogTitle>{t('personal_assistant.plan.edit')}</DialogTitle>
              <DialogDescription className="sr-only">{plan.instruction}</DialogDescription>
            </DialogHeader>
            <ScrollArea className="-m-1 min-h-0" viewportProps={{ className: 'overscroll-contain' }}>
              <form className="flex flex-col gap-4 p-1" onSubmit={save}>
                <PlanEditFields
                  draft={draft}
                  disabled={busy}
                  invalid={invalid}
                  onChange={(next) => {
                    setDraft(next)
                    setInvalid(undefined)
                  }}
                />
                {staleDraft ? (
                  <Alert type="error">
                    <p>{t('personal_assistant.plan.conflict')}</p>
                    {canReview ? (
                      <>
                        <ScrollArea className="mt-2 max-h-24">
                          <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                            {plan.instruction}
                          </p>
                        </ScrollArea>
                        <p>{t(delivery[plan.delivery])}</p>
                        {plan.delivery === 'conditional' && plan.condition ? (
                          <ScrollArea className="max-h-24">
                            <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                              {plan.condition}
                            </p>
                          </ScrollArea>
                        ) : null}
                        <p>
                          {summary} · {plan.timezone}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button type="button" size="sm" variant="outline" onClick={() => review(true)}>
                            {t('personal_assistant.project.keep_edits')}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => review(false)}>
                            {t('personal_assistant.project.use_latest')}
                          </Button>
                        </div>
                      </>
                    ) : (
                      <Button type="button" size="sm" variant="ghost" onClick={() => void refresh()}>
                        {t('common.retry')}
                      </Button>
                    )}
                  </Alert>
                ) : issue ? (
                  <Alert type="error" message={issueText} />
                ) : null}
                <Button
                  type="submit"
                  className="self-end"
                  disabled={busy || staleDraft || !planActions.includes('edit')}>
                  {t('common.save')}
                </Button>
              </form>
            </ScrollArea>
          </DialogContent>
        </Dialog>
      ) : null}
      {removeRevision !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setRemoveRevision(undefined)
              setIssue(undefined)
            }
          }}
          title={t('personal_assistant.plan.remove_title')}
          description={t('personal_assistant.plan.remove_help')}
          content={
            removeStale || issue ? (
              <Alert type="error" message={removeStale ? t('personal_assistant.plan.conflict') : issueText} />
            ) : undefined
          }
          confirmText={t('personal_assistant.plan.remove')}
          cancelText={t('common.cancel')}
          destructive
          confirmDisabled={removeStale || issue === 'conflict' || !planActions.includes('remove')}
          onConfirm={() => change({ id: plan.id, expectedRevision: removeRevision, action: 'remove' })}
        />
      ) : null}
    </article>
  )
}

const kindKeys = {
  hourly: 'agent.tasks.schedule.hourly',
  daily: 'agent.tasks.schedule.daily',
  weekdays: 'agent.tasks.schedule.weekdaysOnly',
  weekly: 'agent.tasks.schedule.weekly',
  interval: 'agent.tasks.schedule.interval',
  once: 'agent.tasks.schedule.once',
  cron: 'agent.tasks.schedule.cron'
} as const satisfies Record<ScheduleKind, string>

function PlanEditFields({
  draft,
  disabled,
  invalid,
  onChange
}: {
  draft: Draft
  disabled: boolean
  invalid?: DraftError
  onChange: (draft: Draft) => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const { schedule } = draft
  const update = (fields: Partial<ScheduleFormState>) => onChange({ ...draft, schedule: { ...schedule, ...fields } })
  const valueLabel =
    schedule.kind === 'cron'
      ? t('agent.tasks.schedule.cron')
      : schedule.kind === 'interval'
        ? t('agent.tasks.schedule.intervalMinutes')
        : t('agent.tasks.schedule.time')

  return (
    <>
      <Field data-invalid={invalid === 'instruction'}>
        <FieldLabel required htmlFor={`${id}-instruction`}>
          {t('personal_assistant.plan.instruction')}
        </FieldLabel>
        <Textarea.Input
          id={`${id}-instruction`}
          dir="auto"
          value={draft.instruction}
          className="max-h-48"
          disabled={disabled}
          maxLength={10_000}
          aria-required
          hasError={invalid === 'instruction'}
          aria-describedby={invalid === 'instruction' ? `${id}-instruction-error` : undefined}
          onChange={(event) => onChange({ ...draft, instruction: event.target.value })}
        />
        {invalid === 'instruction' ? (
          <FieldError id={`${id}-instruction-error`}>{t('common.required_field')}</FieldError>
        ) : null}
      </Field>
      <Field data-invalid={invalid === 'delivery'}>
        <FieldLabel htmlFor={`${id}-delivery`}>{t('personal_assistant.plan.delivery.label')}</FieldLabel>
        <Select
          disabled={disabled}
          value={draft.delivery}
          onValueChange={(value) => onChange({ ...draft, delivery: value as Draft['delivery'] })}>
          <SelectTrigger
            id={`${id}-delivery`}
            aria-invalid={invalid === 'delivery'}
            aria-describedby={invalid === 'delivery' ? `${id}-delivery-error` : undefined}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(delivery) as Draft['delivery'][])
              .filter((mode) => mode !== 'conditional' || draft.base.execution !== 'remind')
              .map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t(delivery[mode])}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
        {invalid === 'delivery' ? (
          <FieldError id={`${id}-delivery-error`}>{t('personal_assistant.plan.unavailable')}</FieldError>
        ) : null}
      </Field>
      {draft.delivery === 'conditional' ? (
        <Field data-invalid={invalid === 'condition'}>
          <FieldLabel required htmlFor={`${id}-condition`}>
            {t('personal_assistant.plan.condition')}
          </FieldLabel>
          <Textarea.Input
            id={`${id}-condition`}
            dir="auto"
            value={draft.condition}
            className="max-h-48"
            disabled={disabled}
            maxLength={10_000}
            aria-required
            hasError={invalid === 'condition'}
            aria-describedby={invalid === 'condition' ? `${id}-condition-error` : undefined}
            onChange={(event) => onChange({ ...draft, condition: event.target.value })}
          />
          {invalid === 'condition' ? (
            <FieldError id={`${id}-condition-error`}>{t('common.required_field')}</FieldError>
          ) : null}
        </Field>
      ) : null}
      <Field>
        <FieldLabel htmlFor={`${id}-timezone`}>{t('personal_assistant.plan.timezone')}</FieldLabel>
        <Input
          id={`${id}-timezone`}
          value={draft.timezone}
          disabled={disabled}
          maxLength={120}
          onChange={(event) => onChange({ ...draft, timezone: event.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-kind`}>{t('agent.tasks.frequency.label')}</FieldLabel>
        <Select
          disabled={disabled}
          value={schedule.kind}
          onValueChange={(next) => {
            onChange({ ...draft, schedule: scheduleForKind(next as ScheduleKind, schedule) })
          }}>
          <SelectTrigger id={`${id}-kind`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(kindKeys) as ScheduleKind[]).map((kind) => (
              <SelectItem key={kind} value={kind}>
                {t(kindKeys[kind])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {schedule.kind === 'weekly' ? (
        <Field>
          <FieldLabel htmlFor={`${id}-weekday`}>{t('agent.tasks.schedule.weekday')}</FieldLabel>
          <Select disabled={disabled} value={schedule.weekday} onValueChange={(weekday) => update({ weekday })}>
            <SelectTrigger id={`${id}-weekday`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {['1', '2', '3', '4', '5', '6', '0'].map((day) => (
                <SelectItem key={day} value={day}>
                  {getWeekdayLabel(day, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      ) : null}
      {schedule.kind === 'once' ? (
        <Field role="group" aria-labelledby={`${id}-once`}>
          <FieldLabel id={`${id}-once`}>{t('personal_assistant.plan.once_device_time')}</FieldLabel>
          <DateTimePicker
            value={parseScheduleDate(schedule.value) ?? null}
            granularity="minute"
            format="yyyy-MM-dd HH:mm"
            placeholder={t('agent.tasks.oncePlaceholder')}
            disabled={disabled}
            labels={{ hour: t('agent.tasks.schedule.hour'), minute: t('agent.tasks.schedule.minute') }}
            onChange={(date) => update({ value: date?.toISOString() ?? '' })}
          />
        </Field>
      ) : schedule.kind !== 'hourly' ? (
        <Field>
          <FieldLabel htmlFor={`${id}-value`}>{valueLabel}</FieldLabel>
          <Input
            id={`${id}-value`}
            type={schedule.kind === 'interval' ? 'number' : 'text'}
            min={schedule.kind === 'interval' ? 1 : undefined}
            value={schedule.value}
            disabled={disabled}
            onChange={(event) => update({ value: event.target.value })}
          />
        </Field>
      ) : null}
      {invalid === 'schedule' ? <Alert type="error" message={t('agent.tasks.error.triggerInvalid')} /> : null}
      <div className="flex items-center gap-2">
        <Checkbox
          id={`${id}-notify-quiet-hours`}
          checked={draft.notifyDuringQuietHours}
          disabled={disabled}
          onCheckedChange={(checked) => onChange({ ...draft, notifyDuringQuietHours: checked === true })}
        />
        <Label htmlFor={`${id}-notify-quiet-hours`} className="text-sm font-normal text-foreground">
          {t('personal_assistant.plan.notify_during_quiet_hours')}
        </Label>
      </div>
    </>
  )
}

export function PlansPanel({
  workspaceId,
  onCreateAmbientWatch
}: {
  workspaceId?: string
  onCreateAmbientWatch?: () => void
} = {}) {
  const { t } = useTranslation()
  const pendingRuns = useRef(new Map<string, RunRequest>())
  const { data, error, isLoading, refetch } = useQuery('/pa/schedules', {
    swrOptions: { revalidateOnMount: true, keepPreviousData: false, dedupingInterval: 0 }
  })
  const refresh = async () => {
    await refetch().catch(() => undefined)
  }
  useDataChange('/pa/schedules', () => void refresh())
  const filteredPlans = useMemo(() => {
    const list = data ?? []
    return workspaceId ? list.filter((plan) => plan.workspaceId === workspaceId) : list
  }, [data, workspaceId])
  const isEmpty = !error && !isLoading && Boolean(data) && filteredPlans.length === 0
  return (
    <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'flex min-w-0 flex-col gap-3 p-3.5' }}>
      {onCreateAmbientWatch && filteredPlans.length > 0 ? (
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCreateAmbientWatch}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground">
            <Plus aria-hidden className="size-3.5 shrink-0" />
            <span>{t('personal_assistant.plan.ambient_watch.action')}</span>
          </Button>
        </div>
      ) : null}
      {isEmpty ? (
        <div className="flex flex-col items-start gap-2.5 py-2">
          <p className="text-sm text-muted-foreground">{t('personal_assistant.plan.empty')}</p>
          {onCreateAmbientWatch ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCreateAmbientWatch}
              className="h-7 gap-1 text-xs">
              <Plus aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t('personal_assistant.plan.ambient_watch.action')}</span>
            </Button>
          ) : null}
        </div>
      ) : (
        <PlanCards
          plans={filteredPlans}
          failed={Boolean(error)}
          loading={isLoading || !data}
          emptyMessage={t('personal_assistant.plan.empty')}
          onRefresh={refresh}
          pendingRuns={pendingRuns.current}
        />
      )}
    </ScrollArea>
  )
}

export function PlanCards({
  plans,
  failed,
  loading,
  emptyMessage,
  onRefresh,
  pendingRuns,
  className = 'flex min-w-0 flex-col gap-3'
}: {
  plans: readonly PlanCardData[]
  failed: boolean
  loading: boolean
  emptyMessage: string
  onRefresh: () => Promise<void>
  pendingRuns: Map<string, RunRequest>
  className?: string
}) {
  const { t } = useTranslation()
  if (failed) {
    return (
      <Alert
        type="error"
        message={t('personal_assistant.plan.load_error')}
        action={
          <Button size="sm" variant="outline" onClick={() => void onRefresh()}>
            {t('common.retry')}
          </Button>
        }
      />
    )
  }
  if (loading) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t('common.loading')}
      </p>
    )
  }
  if (!plans.length) return <p className="text-sm text-muted-foreground">{emptyMessage}</p>

  const references = referencesFor(
    plans,
    (plan) => plan.id,
    (plan) => plan.instruction
  )
  return (
    <div className={className}>
      {plans.map((plan) => (
        <PlanCard
          key={plan.id}
          plan={plan}
          reference={references.get(plan.id)}
          onRefresh={onRefresh}
          pendingRuns={pendingRuns}
        />
      ))}
    </div>
  )
}

export function PlanCardsDialog({
  open,
  onOpenChange,
  trigger,
  workspaceId
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  trigger: ReactElement
  workspaceId?: string
}) {
  const { t } = useTranslation()
  const pendingRuns = useRef(new Map<string, RunRequest>())
  const { data, error, isLoading, refetch } = useQuery('/pa/schedules', {
    enabled: open,
    query: workspaceId === undefined ? undefined : { workspaceId },
    swrOptions: { revalidateOnMount: true, keepPreviousData: false, dedupingInterval: 0 }
  })
  const refresh = async () => {
    await refetch().catch(() => undefined)
  }
  useDataChange(open ? '/pa/schedules' : [], () => void refresh())
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Tooltip content={t('personal_assistant.plan.list')} asChild>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
      </Tooltip>
      <DialogContent size="lg" className="flex max-h-[calc(100dvh-2rem)] flex-col" closeLabel={t('common.close')}>
        <DialogHeader>
          <DialogTitle>{t('personal_assistant.plan.list')}</DialogTitle>
          <DialogDescription>{t('personal_assistant.plan.list_help')}</DialogDescription>
        </DialogHeader>
        <PlanCards
          plans={data ?? []}
          failed={Boolean(error)}
          loading={isLoading || !data}
          emptyMessage={t('personal_assistant.plan.empty')}
          onRefresh={refresh}
          pendingRuns={pendingRuns.current}
          className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain p-1"
        />
      </DialogContent>
    </Dialog>
  )
}
