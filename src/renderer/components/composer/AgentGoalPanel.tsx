import { Pause, Play, Target, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { AGENT_SESSION_GOAL_CACHE_KEY, type AgentSessionGoal } from '@shared/ai/agentSessionGoal'

const logger = loggerService.withContext('AgentGoalPanel')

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
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  const {
    status: { objective, phase, canResume, armed },
    contextId
  } = goal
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

  async function runCommand(args: 'pause' | 'resume' | 'clear') {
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
      if (result.accepted) return
      if (result.notice) toast.error({ title: result.notice.title, description: result.notice.description })
      else toast.error(t('error.unknown'))
    } catch (error) {
      toast.errorFromException(error)
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  return (
    <section
      aria-label={t('agent.input.goal_mode.title')}
      className="mb-2 flex items-center gap-0.5 rounded-lg border border-border-subtle bg-background-subtle pr-1"
      data-agent-goal-panel>
      <div className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-xs">
        <Target aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate" title={objective}>
          {objective}
        </span>
        <Badge variant="secondary" className={phaseStyle}>
          {t(phaseLabels[phase])}
        </Badge>
      </div>
      {phase !== 'complete' && (canPause || canResume) && subcommands?.includes(continuationCommand) && (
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
    </section>
  )
}
