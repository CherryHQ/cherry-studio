import { TerminalSquare } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { useRightPanelState } from '@renderer/components/chat/panes/Shell'
import { ipcApi } from '@renderer/ipc'
import { attachGeneratedText } from '@renderer/services/EventService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { TerminalResourceState } from '@shared/types/terminal'
import type { WorkspaceUsageRecord } from '@shared/types/workspaceUsage'

import { TerminalCanvas } from './TerminalCanvas'
import { TerminalDropdownMenu, TerminalDropdownMenuItems, type TerminalMenuAction } from './TerminalContextMenu'
import { TerminalFindBar } from './TerminalFindBar'
import { useTerminalResources } from './TerminalResourcesProvider'
import { terminalTextSuffix } from './terminalText'

export function TerminalPane({
  active,
  resourceId,
  cleanupId,
  resizeSuspended,
  renderHeader,
  renderHeaderMenu,
  onNewTerminal
}: {
  sessionId: string
  active: boolean
  resourceId?: string | null
  cleanupId?: string | null
  resizeSuspended?: boolean
  onNewTerminal?: () => void
  renderHeader?: (controls: ReactNode) => ReactNode
  renderHeaderMenu?: (menu: { items: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => ReactNode
}) {
  const { t } = useTranslation()
  const terminal = useTerminalResources()
  const panel = useRightPanelState()
  const explicitTarget = resourceId !== undefined || cleanupId !== undefined
  const activeTerminalId = explicitTarget ? (resourceId ?? null) : terminal.tabs.selectedTerminalId
  const activeCleanupId = explicitTarget ? (cleanupId ?? null) : terminal.selectedCleanupId
  const resource = terminal.resources.find((item) => item.id === activeTerminalId)
  const cleanup = terminal.cleanupTabs.find((item) => item.id === activeCleanupId)
  const lastTerminal = terminal.tabs.terminals
    .filter((item) => !terminal.tabs.hiddenTerminalIds.includes(item.id))
    .at(-1)
  const show = terminal.show
  useEffect(() => {
    if (!explicitTarget && active && !terminal.tabs.selectedTerminalId && !terminal.selectedCleanupId && lastTerminal)
      show(lastTerminal.id, lastTerminal.title)
  }, [explicitTarget, active, terminal.tabs.selectedTerminalId, terminal.selectedCleanupId, lastTerminal, show])
  return (
    <div data-terminal-surface="true" className="flex size-full min-h-0 flex-col text-foreground">
      {terminal.error && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {terminal.error}
        </p>
      )}
      {cleanup ? (
        <CleanupRecord key={cleanup.id} record={cleanup} />
      ) : resource?.stopReason === 'history_unavailable' ? (
        <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-destructive">
          <span className="flex-1">{t('terminal.unavailable')}</span>
          {resource.cleanup === 'unconfirmed' && (
            <Button
              size="sm"
              variant="outline"
              disabled={terminal.closingIds.includes(resource.id)}
              onClick={() => void terminal.close(resource.id)}>
              {t('terminal.retry_close')}
            </Button>
          )}
        </div>
      ) : resource ? (
        <>
          {resource.kind === 'pty' && resource.process.kind === 'exited' && (
            <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
              <span role="status" className="flex-1">
                {t('terminal.ended')}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={terminal.creating}
                onClick={() => (onNewTerminal ? onNewTerminal() : void terminal.create())}>
                {t('terminal.new_terminal')}
              </Button>
            </div>
          )}
          {resource.kind === 'pty' && (resource.cleanup !== 'confirmed' || resource.screenAvailable) ? (
            <TerminalCanvas
              key={`${resource.host.generation}:${resource.id}`}
              resource={resource}
              presentation={terminal.presentation(resource)}
              active={active}
              resizeSuspended={resizeSuspended ?? (panel.layoutAnimationPending || panel.paneResizing)}
              onResource={terminal.update}
              takeControlOnAttach={terminal.claimId === resource.id}
              onAttached={terminal.clearClaim}
              renderHeader={renderHeader}
              renderHeaderMenu={renderHeaderMenu}
              onClose={() => void terminal.close(resource.id)}
              closing={terminal.closingIds.includes(resource.id)}
            />
          ) : (
            <TerminalOutput
              key={resource.id}
              renderHeader={renderHeader}
              renderHeaderMenu={renderHeaderMenu}
              resource={resource}
              active={active}
              onResource={terminal.update}
              onClose={() => void terminal.close(resource.id)}
              closing={terminal.closingIds.includes(resource.id)}
            />
          )}
        </>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-muted-foreground">
          <TerminalSquare className="size-8" aria-hidden />
          <p>{t(activeTerminalId ? 'terminal.unavailable' : 'terminal.empty')}</p>
          <Button
            variant="outline"
            size="sm"
            disabled={terminal.creating}
            onClick={() => (onNewTerminal ? onNewTerminal() : void terminal.create())}>
            {t('terminal.new_terminal')}
          </Button>
        </div>
      )}
    </div>
  )
}

function CleanupRecord({ record }: { record: WorkspaceUsageRecord }) {
  const { t } = useTranslation()
  const terminal = useTerminalResources()
  const [status, setStatus] = useState<'confirmed' | 'unconfirmed' | 'unavailable'>('unconfirmed')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retry = async () => {
    setPending(true)
    try {
      const result = await ipcApi.request('terminal.cleanup.retry', { id: record.id })
      setStatus(result.status)
      await terminal.cleanup.mutate()
      setError(null)
    } catch (cause) {
      setError(String(cause))
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4 text-sm">
      <p role="status" className={status === 'confirmed' ? 'text-muted-foreground' : 'text-warning'}>
        {t(status === 'confirmed' ? 'terminal.cleanup.confirmed' : 'terminal.cleanup.unconfirmed')}
      </p>
      <p className="break-all font-mono text-xs text-muted-foreground">{record.cwd}</p>
      {status !== 'confirmed' && <p className="text-muted-foreground">{t('terminal.cleanup.protected')}</p>}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {status !== 'confirmed' && (
        <Button className="self-start" variant="outline" size="sm" disabled={pending} onClick={() => void retry()}>
          {t('terminal.retry_close')}
        </Button>
      )}
    </div>
  )
}

function TerminalOutput({
  resource,
  active,
  onResource,
  onClose,
  closing,
  renderHeader,
  renderHeaderMenu
}: {
  renderHeader?: (controls: ReactNode) => ReactNode
  renderHeaderMenu?: (menu: { items: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => ReactNode
  resource: TerminalResourceState
  active: boolean
  onResource: (state: TerminalResourceState) => void
  onClose: () => void
  closing: boolean
}) {
  const { t } = useTranslation()
  const findRequested = useRef(false)
  const findBar = useRef<HTMLDivElement>(null)
  const [output, setOutput] = useState('')
  const [findOpen, setFindOpen] = useState(false)
  const [needle, setNeedle] = useState('')
  const [selected, setSelected] = useState(0)
  const matches = useMemo(() => {
    if (!needle || new TextEncoder().encode(needle).length > 4096) return []
    const text = output.replace(/[A-Z]/g, (value) => value.toLowerCase()),
      find = needle.replace(/[A-Z]/g, (value) => value.toLowerCase())
    const values: number[] = []
    let start = 0
    while ((start = text.indexOf(find, start)) !== -1 && values.length < 2000) {
      values.push(start)
      start += find.length
    }
    return values
  }, [output, needle])
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { conversationId, generation } = resource.host
  useEffect(() => {
    if (!active) return
    let stopped = false
    let cursor = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    setOutput('')
    setTruncated(false)
    const read = async () => {
      try {
        const result = await ipcApi.request('terminal.read', {
          ref: { id: resource.id, host: { conversationId, generation } },
          cursor
        })
        if (stopped) return
        cursor = result.next
        setTruncated((old) => old || result.truncated)
        setOutput((old) => {
          const retained = terminalTextSuffix(old + result.output)
          if (retained.truncated) setTruncated(true)
          return retained.text
        })
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message : String(cause))
      }
      if (!stopped) timer = setTimeout(() => void read(), 150)
    }
    void read()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [active, resource.id, conversationId, generation])
  const promote = async () => {
    try {
      const ref = { id: resource.id, host: resource.host }
      const receipt = await ipcApi.request('terminal.promote', {
        ref,
        operationId: crypto.randomUUID(),
        cancelRevision: resource.cancelRevision
      })
      if (receipt.kind !== 'resource')
        throw new Error(
          t('terminal.error.rejected', { reason: receipt.kind === 'rejected' ? receipt.reason : 'unknown' })
        )
      onResource(receipt.resource)
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  const actions: TerminalMenuAction[] = [
    {
      label: t('terminal.blocks.copy_output'),
      onSelect: () => void navigator.clipboard.writeText(output).catch((cause) => setError(String(cause)))
    },
    {
      label: t('terminal.blocks.attach'),
      onSelect: () =>
        void attachGeneratedText({
          intentId: crypto.randomUUID(),
          topicId: buildAgentSessionTopicId(conversationId),
          name: t('terminal.blocks.attachment_name'),
          capture: async () => {
            if (!truncated) return output
            const prefix = `${t('terminal.output_truncated')}\n`
            return prefix + terminalTextSuffix(output, 64 * 1024 - new TextEncoder().encode(prefix).length).text
          }
        })
          .then((result) => {
            if (result.kind !== 'attached' && result.kind !== 'cancelled') setError(t('terminal.blocks.unavailable'))
          })
          .catch((cause) => setError(String(cause)))
    },
    {
      label: t('terminal.blocks.find'),
      onSelect: () => {
        findRequested.current = true
        setFindOpen(true)
      }
    }
  ]
  if (
    resource.kind === 'pipe' &&
    resource.shell === 'bash' &&
    resource.retention.kind === 'turn' &&
    resource.process.kind === 'running'
  ) {
    actions.push({ label: t('terminal.run_background'), separator: true, onSelect: () => void promote() })
  }
  if (resource.cleanup !== 'confirmed') {
    actions.push({
      label: t(resource.cleanup === 'unconfirmed' ? 'terminal.retry_close' : 'terminal.stop'),
      disabled: closing,
      onSelect: onClose
    })
  }
  const onCloseAutoFocus = (event: Event) => {
    if (!findRequested.current) return
    event.preventDefault()
    findRequested.current = false
    findBar.current?.querySelector('input')?.focus()
  }
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          event.stopPropagation()
          setFindOpen(true)
        }
      }}>
      {renderHeaderMenu
        ? renderHeaderMenu({ items: <TerminalDropdownMenuItems actions={actions} scope="content" />, onCloseAutoFocus })
        : renderHeader?.(
            <TerminalDropdownMenu actions={actions} scope="content" onCloseAutoFocus={onCloseAutoFocus} />
          )}
      {findOpen && (
        <TerminalFindBar
          ref={findBar}
          needle={needle}
          target={{ kind: 'terminal', block: null }}
          result={{
            queryRevision: 0,
            resultRevision: 0,
            status:
              new TextEncoder().encode(needle).length > 4096
                ? 'capacity'
                : matches.length === 2000
                  ? 'limited'
                  : 'caught-up',
            count: matches.length,
            selected: matches.length ? { index: selected % matches.length, range: null } : null,
            matches: [],
            highlightsLimited: matches.length === 2000,
            partial: truncated
          }}
          onChange={(value) => {
            setNeedle(value)
            setSelected(0)
          }}
          onNavigate={(direction) => {
            const next =
              (selected + (direction === 'next' ? 1 : -1) + Math.max(1, matches.length)) % Math.max(1, matches.length)
            setSelected(next)
            document.getElementById(`terminal-output-${resource.id}-${next}`)?.scrollIntoView({ block: 'center' })
          }}
          onClose={() => {
            setFindOpen(false)
            setSelected(0)
          }}
        />
      )}
      {(resource.cleanup === 'unconfirmed' || resource.process.kind === 'lost') && (
        <p role="alert" className="px-3 py-2 text-xs text-warning">
          {t('terminal.cleanup.protected')}
        </p>
      )}
      {error && (
        <div role="alert" className="px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}
      {truncated && <p className="px-3 py-1 text-xs text-muted-foreground">{t('terminal.output_truncated')}</p>}
      <ScrollArea className="min-h-0 flex-1">
        <pre className="whitespace-pre-wrap break-all p-3 font-mono text-xs" aria-label={t('terminal.output')}>
          {!needle || !matches.length ? (
            output
          ) : (
            <>
              {matches.map((index, match) => (
                <span key={index}>
                  {output.slice(match === 0 ? 0 : matches[match - 1] + needle.length, index)}
                  <mark
                    id={`terminal-output-${resource.id}-${match}`}
                    className={
                      match === selected % matches.length
                        ? 'bg-warning text-warning-foreground'
                        : 'bg-warning-subtle text-warning-subtle-foreground'
                    }>
                    {output.slice(index, index + needle.length)}
                  </mark>
                </span>
              ))}
              {output.slice(matches[matches.length - 1] + needle.length)}
            </>
          )}
        </pre>
      </ScrollArea>
      <span className="shrink-0 border-t px-3 py-2 text-right text-xs text-muted-foreground">
        {t('terminal.output_only')}
      </span>
    </div>
  )
}
