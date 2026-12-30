import { Loader2 } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'
import { Button, Checkbox, Textarea } from '@cherrystudio/ui'
import { useAgentSessionActions } from '@renderer/hooks/plugins/agentScope'
import { usePluginQuery, usePluginRpcClient, usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'

import { useVcsActions } from './useVcsActions'
import { type ChangeEvent, workspaceChanges } from './vcsChangesEvents'

const noFiles: readonly DiffFileSummary[] = []

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const index = path.lastIndexOf('/')
  return index < 0 ? { dir: '', name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) }
}

/**
 * Session details section listing the working-tree changes of the session's
 * workspace, with per-file selection feeding the commit box. Picking a file
 * opens the host diff review panel, which the 280px card has no room to render.
 */
export function VcsChangesSection({
  scope,
  changeEvent,
  renderSection
}: {
  readonly scope: AgentSessionScope
  readonly changeEvent?: ChangeEvent
  readonly renderSection?: (body: ReactNode, count?: ReactNode) => ReactNode
}) {
  const { t } = usePluginTranslation()
  const { openDiffReview } = useAgentSessionActions()
  const rpc = usePluginRpcClient<VersionControlContract>()
  const workspacePath = scope.workspacePath

  const { status, busy, error, run, message, setMessage, reset } = useVcsActions(workspacePath, changeEvent)
  const { data: snapshot, error: loadError } = usePluginQuery({
    key: 'version-control:files:' + workspacePath,
    enabled: !!workspacePath,
    staleTimeMs: 0,
    fetcher: ({ signal }) => rpc.changes.working({ workspacePath: workspacePath! }, { signal }),
    events: workspaceChanges(changeEvent, workspacePath)
  })
  const files = snapshot?.files ?? noFiles
  const scopeId = snapshot?.scopeId
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (!snapshot || loadError) return
    setExcluded((previous) => {
      if (!previous.size) return previous
      const remaining = new Set(snapshot.files.map((file) => file.path).filter((path) => previous.has(path)))
      return remaining.size === previous.size ? previous : remaining
    })
  }, [snapshot, loadError])

  const submissions = status?.actions.filter((item) => item.kind === 'message') ?? []
  const includedFiles = useMemo(() => files.filter((file) => !excluded.has(file.path)), [excluded, files])
  const totals = useMemo(
    () => ({
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0)
    }),
    [files]
  )

  const toggle = (path: string, checked: boolean) => {
    setExcluded((prev) => {
      const next = new Set(prev)
      if (checked) next.delete(path)
      else next.add(path)
      return next
    })
  }

  if (loadError || !workspacePath || !scopeId || files.length === 0) return null

  const body = (
    <div className="space-y-2">
      <p className="text-[11px] text-muted-foreground tabular-nums">
        {t('changes.summary', { count: files.length, additions: totals.additions, deletions: totals.deletions })}
      </p>
      <div className="space-y-0.5">
        {files.map((file) => {
          const { dir, name } = splitPath(file.path)
          return (
            <div key={file.path} className="flex min-w-0 items-center gap-2 py-1 text-xs">
              <Checkbox
                checked={!excluded.has(file.path)}
                disabled={busy}
                aria-label={file.path}
                onCheckedChange={(checked) => toggle(file.path, checked === true)}
              />
              <button
                type="button"
                title={file.path}
                className="min-w-0 flex-1 truncate rounded-sm text-left hover:underline focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => {
                  openDiffReview({ kind: 'scope', scopeId, filePath: file.path })
                }}>
                <span className="text-muted-foreground">{dir}</span>
                {name}
              </button>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                +{file.additions} −{file.deletions}
              </span>
            </div>
          )
        })}
      </div>
      {submissions.length > 0 && (
        <Textarea.Input
          disabled={busy}
          value={message}
          rows={2}
          placeholder={t('changes.commit.placeholder')}
          className="text-xs"
          onValueChange={(text) => (text ? setMessage(text) : reset())}
        />
      )}
      {error && <p className="text-xs text-error">{error}</p>}
      {submissions.length > 0 && (
        <div className="flex gap-2">
          {submissions.map((action) => (
            <Button
              key={action.id}
              size="sm"
              variant={action.primary ? 'default' : 'outline'}
              className="h-7.5 flex-1"
              disabled={busy || action.disabled}
              onClick={async () => {
                if (
                  await run(
                    action,
                    includedFiles.map((file) => file.path)
                  )
                )
                  setExcluded(new Set())
              }}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {t(action.labelKey)}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
  const count =
    totals.additions > 0 || totals.deletions > 0 ? (
      <span className="inline-flex items-center gap-1 tabular-nums">
        {totals.additions > 0 && <span className="text-success">+{totals.additions}</span>}
        {totals.deletions > 0 && <span className="text-destructive">−{totals.deletions}</span>}
      </span>
    ) : (
      files.length
    )
  return renderSection ? renderSection(body, count) : body
}
