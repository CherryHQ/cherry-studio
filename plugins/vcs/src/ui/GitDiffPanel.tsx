import { useEffect, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { ScrollArea } from '@cherrystudio/ui'

import type { VcsFileDiffDto, VcsRpcContract } from '../server/rpcContract'
import { getSelectedDiff, type SelectedDiff, subscribeSelectedDiff } from './events'

const WORKING_SCOPE = { kind: 'working' } as const

function lineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'text-muted-foreground'
  if (line.startsWith('@@')) return 'text-info'
  if (line.startsWith('+')) return 'bg-success/10 text-success'
  if (line.startsWith('-')) return 'bg-error/10 text-error'
  return ''
}

export function GitDiffPanel({
  active,
  scope
}: {
  readonly active: boolean
  readonly panelId: string
  readonly scope: AgentSessionScope
}) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [selected, setSelected] = useState<SelectedDiff | null>(() => getSelectedDiff())
  const [diff, setDiff] = useState<VcsFileDiffDto | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => subscribeSelectedDiff(setSelected), [])

  useEffect(() => {
    if (!active || !selected || selected.workspacePath !== scope.workspacePath) {
      setDiff(null)
      setError(null)
      return
    }
    let cancelled = false
    setError(null)
    rpc.changes
      .fileDiff({ workspacePath: selected.workspacePath, scope: WORKING_SCOPE, filePath: selected.path })
      .then((next) => {
        if (!cancelled) setDiff(next)
      })
      .catch((err) => {
        if (cancelled) return
        setDiff(null)
        setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [active, rpc, scope.workspacePath, selected])

  if (!active) return null

  if (!selected || selected.workspacePath !== scope.workspacePath) {
    return <p className="p-3 text-xs text-muted-foreground">{t('changes.diff.empty')}</p>
  }
  if (error) return <p className="p-3 text-xs text-error">{error}</p>
  if (!diff) return <p className="p-3 text-xs text-muted-foreground">{t('common.loading')}</p>

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b border-border-subtle px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium" title={diff.path}>
          {diff.path}
        </span>
        {diff.truncated && <span className="shrink-0 text-muted-foreground">{t('changes.diff.truncated')}</span>}
      </div>
      {diff.binary ? (
        <p className="p-3 text-xs text-muted-foreground">{t('changes.diff.binary')}</p>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <pre className="p-2 font-mono text-[11px] leading-4">
            {diff.patch.split('\n').map((line, index) => (
              <div key={index} className={`whitespace-pre ${lineClass(line)}`}>
                {line || ' '}
              </div>
            ))}
          </pre>
        </ScrollArea>
      )}
    </div>
  )
}
