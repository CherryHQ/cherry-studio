import { ExternalLink } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Tooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'

import { useOptionalTerminalResources } from './TerminalResourcesProvider'

export function ShellExecutionActions({
  toolCallId,
  toolTaskId,
  running,
  hidden = false
}: {
  toolCallId?: string
  toolTaskId?: string
  running?: boolean
  hidden?: boolean
}) {
  const { t } = useTranslation()
  const terminal = useOptionalTerminalResources()
  const sessionId = terminal?.sessionId
  const observeCall = terminal?.observeCall
  useEffect(() => {
    return toolCallId && toolTaskId ? observeCall?.(toolCallId, toolTaskId, !!running) : undefined
  }, [running, toolCallId, toolTaskId, observeCall])
  const listed = terminal?.resources.find(
    (item) => toolCallId && toolTaskId && item.toolCallId === toolCallId && item.toolTaskId === toolTaskId
  )
  const { data } = useSWR(
    !hidden && sessionId && toolCallId && toolTaskId && !listed && terminal?.truncated
      ? (['terminal-call', sessionId, toolCallId, toolTaskId, running] as const)
      : null,
    async ([, sessionId, toolCallId, toolTaskId]) => {
      const result = await ipcApi.request('terminal.list', { sessionId, call: { toolCallId, toolTaskId } })
      return (
        result.resources.find(
          (item) =>
            item.host.conversationId === sessionId && item.toolCallId === toolCallId && item.toolTaskId === toolTaskId
        ) ?? null
      )
    },
    { refreshInterval: running ? 500 : 0, dedupingInterval: 200 }
  )
  const resource = data && (!listed || data.revision > listed.revision) ? data : listed
  if (hidden || !terminal || !resource) return null
  return (
    <div
      className="flex shrink-0 items-center gap-1"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}>
      {running !== false &&
        resource.kind === 'pipe' &&
        resource.shell === 'bash' &&
        resource.retention.kind === 'turn' &&
        resource.process.kind === 'running' && (
          <Button size="sm" variant="ghost" onClick={() => void terminal.promote(resource)}>
            {t('terminal.run_background')}
          </Button>
        )}
      <Tooltip content={t('terminal.output')}>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('terminal.output')}
          onClick={() => terminal.show(resource.id, resource.shell, resource.host.generation)}>
          <ExternalLink className="size-3.5" />
        </Button>
      </Tooltip>
    </div>
  )
}
