import { ChevronDown, Pause, Play, Target, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Input, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { AGENT_SESSION_GOAL_CACHE_KEY, type AgentSessionGoal } from '@shared/ai/agentSessionGoal'

const logger = loggerService.withContext('AgentGoalPanel')

type GoalField = 'objective' | 'rounds' | 'budget' | 'new_goal'

const labels = {
  objective: 'common.edit',
  rounds: 'agent.input.goal_mode.round_limit',
  budget: 'agent.input.goal_mode.budget',
  new_goal: 'agent.input.goal_mode.new_goal'
} as const

const phaseLabels = {
  active: 'agent.tasks.status.active',
  paused: 'agent.tasks.status.paused',
  blocked: 'agent.input.goal_mode.blocked',
  complete: 'common.completed'
} as const

export function AgentGoalPanel({
  sessionId,
  active,
  subcommands
}: {
  sessionId: string
  active: boolean
  subcommands?: readonly string[]
}) {
  const goal = useSharedCacheValue(AGENT_SESSION_GOAL_CACHE_KEY(sessionId))
  useEffect(() => {
    if (active)
      void ipcApi.request('ai.agent.session.refresh_goal', { sessionId }).catch((error) => {
        logger.warn('Could not load goal status', { sessionId, error })
      })
  }, [active, sessionId])

  return (
    goal && (
      <GoalStatusPanel
        key={`${goal.contextId}:${goal.status.id}`}
        sessionId={sessionId}
        goal={goal}
        subcommands={subcommands}
      />
    )
  )
}

function GoalStatusPanel({
  sessionId,
  goal,
  subcommands
}: {
  sessionId: string
  goal: AgentSessionGoal
  subcommands?: readonly string[]
}) {
  const { t, i18n } = useTranslation()
  const detailId = useId()
  const [expanded, setExpanded] = useState(false)
  const [field, setField] = useState<{ name: GoalField; value: string }>()
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  const {
    status: {
      objective,
      phase,
      armed,
      roundsStarted,
      maxGoalRounds,
      tokensUsed,
      costUsed,
      budget,
      runningBackground,
      lastStop
    },
    contextId
  } = goal
  const number = new Intl.NumberFormat(i18n.resolvedLanguage)
  const money = new Intl.NumberFormat(i18n.resolvedLanguage, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 4
  })
  const tokenText = (tokens: number) => `${number.format(tokens)} ${t('settings.usage.metric.tokens')}`
  const roundText =
    roundsStarted !== undefined && maxGoalRounds !== undefined
      ? t('agent.input.goal_mode.rounds', { current: roundsStarted, limit: maxGoalRounds })
      : undefined
  const usageText = [
    tokensUsed !== undefined && number.format(tokensUsed),
    costUsed !== undefined && money.format(costUsed)
  ]
    .filter(Boolean)
    .join(' · ')
  const budgetText = [
    budget?.tokens !== undefined && tokenText(budget.tokens),
    budget?.usd !== undefined && money.format(budget.usd)
  ]
    .filter(Boolean)
    .join(' · ')
  const phaseStyle =
    phase === 'complete'
      ? 'text-success'
      : phase === 'blocked'
        ? 'text-error'
        : phase === 'paused'
          ? 'text-warning'
          : undefined
  const canPause = armed ?? phase === 'active'
  const continuationCommand = canPause ? 'pause' : 'resume'
  const continuationLabel = t(canPause ? 'agent.tasks.pause' : 'agent.tasks.resume')

  async function runCommand(args: string) {
    if (pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    try {
      const result = await ipcApi.request('ai.agent.session.run_slash_command', {
        sessionId,
        contextId,
        commandName: 'goal',
        text: `/goal ${args}`
      })
      if (result.accepted) setField(undefined)
      else if (result.notice) toast.error({ title: result.notice.title, description: result.notice.description })
      else toast.error(t('error.unknown'))
    } catch (error) {
      toast.errorFromException(error)
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  function edit(name: GoalField, value = '') {
    setField({ name, value })
  }

  return (
    <section
      aria-label={t('agent.input.goal_mode.title')}
      className="@container mb-2 rounded-lg border border-border-subtle bg-background-subtle"
      data-agent-goal-panel>
      <div className="flex items-center gap-0.5 pr-1">
        <Button
          type="button"
          variant="ghost"
          aria-expanded={expanded}
          aria-controls={detailId}
          className="h-auto min-w-0 flex-1 justify-start gap-2 px-2.5 py-1.5 text-xs"
          onClick={() => setExpanded(!expanded)}>
          <Target aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left">{objective}</span>
          <Badge variant="secondary" className={phaseStyle}>
            {t(phaseLabels[phase])}
          </Badge>
          {roundText && <span className="shrink-0 tabular-nums text-muted-foreground">{roundText}</span>}
          {tokensUsed !== undefined && (
            <span className="hidden shrink-0 tabular-nums text-muted-foreground @sm:inline">
              {tokenText(tokensUsed)}
            </span>
          )}
          <ChevronDown aria-hidden="true" className={expanded ? 'size-4 shrink-0 rotate-180' : 'size-4 shrink-0'} />
        </Button>
        {phase !== 'complete' && subcommands?.includes(continuationCommand) && (
          <Tooltip content={continuationLabel} placement="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground"
              aria-label={continuationLabel}
              disabled={pending}
              onClick={() => void runCommand(continuationCommand)}>
              {canPause ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </Button>
          </Tooltip>
        )}
        {subcommands?.includes('clear') && (
          <Tooltip content={t('chat.input.slash_commands.subcommands.goal_clear')} placement="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground hover:text-destructive focus-visible:text-destructive"
              aria-label={t('common.clear')}
              disabled={pending}
              onClick={() => void runCommand('clear')}>
              <Trash2 aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
      </div>
      <div id={detailId} hidden={!expanded} className="space-y-2 border-t border-border-subtle px-2.5 py-2">
        <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-sm">{objective}</p>
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          {armed !== undefined && (
            <>
              <dt className="text-muted-foreground">{t('agent.tasks.logs.status')}</dt>
              <dd>{t(armed ? 'agent.input.goal_mode.armed' : 'agent.input.goal_mode.disarmed')}</dd>
            </>
          )}
          {usageText && (
            <>
              <dt className="text-muted-foreground">{t('settings.usage.metric.tokens')}</dt>
              <dd className="tabular-nums">{usageText}</dd>
            </>
          )}
          {budgetText && (
            <>
              <dt className="text-muted-foreground">{t(labels.budget)}</dt>
              <dd className="tabular-nums">{budgetText}</dd>
            </>
          )}
          {runningBackground !== undefined && runningBackground > 0 && (
            <>
              <dt className="text-muted-foreground">{t('agent.input.goal_mode.background')}</dt>
              <dd className="tabular-nums">{number.format(runningBackground)}</dd>
            </>
          )}
          {lastStop && (
            <>
              <dt className="text-muted-foreground">{t('agent.input.goal_mode.stop_reason')}</dt>
              <dd className="break-words">
                <code>{lastStop.code}</code>
                {lastStop.message && <span className="ml-2">{lastStop.message}</span>}
              </dd>
            </>
          )}
        </dl>
        {field && (
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              const value = field.value.trim()
              if (!value) return
              const prefix = field.name === 'objective' ? 'edit ' : field.name === 'new_goal' ? '' : `${field.name} `
              void runCommand(prefix + value)
            }}>
            <Input
              className="min-w-32 flex-1"
              aria-label={t(labels[field.name])}
              value={field.value}
              required
              autoFocus
              type={field.name === 'rounds' ? 'number' : 'text'}
              min={field.name === 'rounds' ? 1 : undefined}
              pattern={field.name === 'budget' ? '\\$?\\d+(\\.\\d+)?' : undefined}
              placeholder={field.name === 'budget' ? '50000 / $2' : undefined}
              onChange={(event) => setField({ ...field, value: event.target.value })}
            />
            <Button type="submit" size="sm" disabled={pending || !field.value.trim()}>
              {t('common.save')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setField(undefined)}>
              {t('common.cancel')}
            </Button>
          </form>
        )}
        <div className="flex flex-wrap items-center gap-1">
          {phase === 'complete' ? (
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => edit('new_goal')}>
              {t(labels.new_goal)}
            </Button>
          ) : (
            <>
              {subcommands?.includes('edit') && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => edit('objective', objective)}>
                  {t(labels.objective)}
                </Button>
              )}
              {subcommands?.includes('rounds') && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => edit('rounds', String(maxGoalRounds ?? ''))}>
                  {t(labels.rounds)}
                </Button>
              )}
              {subcommands?.includes('budget') && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    edit('budget', budget?.usd !== undefined ? `$${budget.usd}` : String(budget?.tokens ?? ''))
                  }>
                  {t(labels.budget)}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
