import { CircleStop } from 'lucide-react'
import { createContext, type ReactNode, use, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

const logger = loggerService.withContext('AgentSessionDetails')

interface RunTaskStops {
  pending: ReadonlySet<string>
  stop: (sessionId: string, taskId: string) => Promise<void>
}

const RunTaskStopsContext = createContext<RunTaskStops | null>(null)

export function AgentRunTaskStopsProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const pendingRef = useRef(new Set<string>())
  const [pending, setPending] = useState<ReadonlySet<string>>(pendingRef.current)

  const stop = async (sessionId: string, taskId: string) => {
    const key = JSON.stringify([sessionId, taskId])
    if (pendingRef.current.has(key)) return
    pendingRef.current.add(key)
    setPending(new Set(pendingRef.current))
    let accepted = false
    try {
      accepted = await ipcApi.request('ai.agent.session.stop_background_task', { sessionId, taskId })
    } catch (error) {
      logger.warn('Failed to stop background task', { sessionId, taskId, error })
    }
    if (!accepted) {
      pendingRef.current.delete(key)
      setPending(new Set(pendingRef.current))
      toast.error(t('agent.right_pane.status.stop_run_task_failed'))
    }
  }

  return <RunTaskStopsContext value={{ pending, stop }}>{children}</RunTaskStopsContext>
}

export function RunTaskStopButton({
  sessionId,
  taskId,
  className
}: {
  sessionId?: string
  taskId: string
  className?: string
}) {
  const { t } = useTranslation()
  const stops = use(RunTaskStopsContext)
  if (!sessionId || !stops) return null
  const label = t('agent.right_pane.status.stop_run_task')

  return (
    <Tooltip content={label}>
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={stops.pending.has(JSON.stringify([sessionId, taskId]))}
        aria-label={label}
        className={cn('-mt-0.5 size-6 shrink-0 text-muted-foreground', className)}
        onClick={() => void stops.stop(sessionId, taskId)}>
        <CircleStop size={14} />
      </Button>
    </Tooltip>
  )
}
