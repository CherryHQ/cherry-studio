import { Loader2 } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { Button, Checkbox, Textarea } from '@cherrystudio/ui'
import { useAgentSessionActions } from '@renderer/hooks/plugins/agentScope'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@renderer/hooks/plugins/pluginScope'

import type { VcsChangedFileDto, VcsRpcContract } from './contract'
import { gitActionErrorMessage } from './gitActionErrorMessage'
import { subscribeVcsChangesUpdated } from './vcsChangesEvents'
import { notifyVcsChangesUpdated, VCS_WORKING_SCOPE_ID } from './vcsDiffSource'

const WORKING_SCOPE = { kind: 'working' } as const

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const index = path.lastIndexOf('/')
  return index < 0 ? { dir: '', name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) }
}

function expandChangePaths(files: readonly VcsChangedFileDto[], blockedPaths?: ReadonlySet<string>): string[] {
  const paths = new Set<string>()
  for (const file of files) {
    paths.add(file.path)
    if (file.kind === 'renamed' && file.previousPath && !blockedPaths?.has(file.previousPath)) {
      paths.add(file.previousPath)
    }
  }
  return [...paths]
}

/**
 * Session details section listing the working-tree changes of the session's
 * workspace, with per-file selection feeding the commit box. Picking a file
 * opens the host diff review panel, which the 280px card has no room to render.
 */
export function GitChangesSection({
  scope,
  renderSection
}: {
  readonly scope: AgentSessionScope
  readonly renderSection?: (body: ReactNode, count?: ReactNode) => ReactNode
}) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const notify = (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
    try {
      windowApi?.notify(input)
    } catch {
      /* ignore when deactivating */
    }
  }
  const { openDiffReview } = useAgentSessionActions()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath

  const [files, setFiles] = useState<readonly VcsChangedFileDto[]>([])
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  const [message, setMessage] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(
    async (options?: { readonly preserveError?: boolean }) => {
      if (!workspacePath) return
      try {
        const nextFiles = await rpc.changes.summary({ workspacePath, scope: WORKING_SCOPE })
        setFiles(nextFiles)
        if (!options?.preserveError) setError(null)
        setExcluded((prev) => new Set([...prev].filter((path) => nextFiles.some((file) => file.path === path))))
      } catch (err) {
        setFiles([])
        setError(gitActionErrorMessage(err))
      } finally {
        setLoaded(true)
      }
    },
    [rpc, workspacePath]
  )

  useEffect(() => {
    setLoaded(false)
    void load()
  }, [load])

  // Own submits reload explicitly; external VCS mutations refresh the list here.
  useEffect(() => {
    if (!workspacePath) return
    return subscribeVcsChangesUpdated(workspacePath, () => {
      if (!busyRef.current) void load()
    })
  }, [load, workspacePath])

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

  const submit = async (withPush: boolean) => {
    if (!workspacePath || busy) return
    const trimmed = message.trim()
    if (!trimmed) {
      setError(t('changes.commit.empty_message'))
      return
    }
    if (includedFiles.length === 0) {
      setError(t('changes.commit.no_files'))
      return
    }
    busyRef.current = true
    setBusy(true)
    setError(null)
    let committedSha: string | null = null
    let submitFailed = false
    try {
      const preCommitStatus = await rpc.changes.status({ workspacePath })
      if (preCommitStatus.hasConflicts) {
        submitFailed = true
        setError(t('changes.commit.conflicts'))
        return
      }
      const expectedBranch = preCommitStatus.head.kind === 'branch' ? preCommitStatus.head.name : null
      if (withPush && expectedBranch === null) {
        submitFailed = true
        setError(t('changes.push.detached_head'))
        return
      }

      const includedPaths = expandChangePaths(includedFiles, excluded)
      const { sha } = await rpc.changes.commit({ workspacePath, message: trimmed, paths: includedPaths })
      committedSha = sha
      if (withPush) {
        const postCommitStatus = await rpc.changes.status({ workspacePath })
        if (postCommitStatus.head.kind !== 'branch') {
          submitFailed = true
          const msg = t('changes.push.detached_head')
          setError(msg)
          notify({ level: 'error', title: msg })
          return
        }
        if (postCommitStatus.head.name !== expectedBranch) {
          submitFailed = true
          const msg = t('changes.push.branch_changed')
          setError(msg)
          notify({ level: 'error', title: msg })
          return
        }
        await rpc.changes.push({
          workspacePath,
          branch: postCommitStatus.head.name,
          setUpstream: postCommitStatus.upstream === null
        })
      }
      notify({
        level: 'success',
        title: t(withPush ? 'changes.commit_push.success' : 'changes.commit.success', { sha: sha.slice(0, 7) })
      })
    } catch (err) {
      submitFailed = true
      const msg = gitActionErrorMessage(err, t)
      setError(msg)
      if (committedSha !== null) {
        notify({ level: 'error', title: msg })
      }
    } finally {
      if (committedSha !== null) {
        setMessage('')
        setExcluded(new Set())
        notifyVcsChangesUpdated(workspacePath)
        await load({ preserveError: submitFailed })
      }
      busyRef.current = false
      setBusy(false)
    }
  }

  if (!workspacePath || !loaded || files.length === 0) return null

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
                aria-label={file.path}
                onCheckedChange={(checked) => toggle(file.path, checked === true)}
              />
              <button
                type="button"
                title={file.path}
                className="min-w-0 flex-1 truncate rounded-sm text-left hover:underline focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => {
                  openDiffReview({ kind: 'scope', scopeId: VCS_WORKING_SCOPE_ID, filePath: file.path })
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
      <Textarea.Input
        value={message}
        rows={2}
        placeholder={t('changes.commit.placeholder')}
        className="text-xs"
        onValueChange={setMessage}
      />
      {error && <p className="text-xs text-error">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" className="h-7.5 flex-1" disabled={busy} onClick={() => void submit(false)}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          {t('changes.commit.submit')}
        </Button>
        <Button size="sm" className="h-7.5 flex-1" disabled={busy} onClick={() => void submit(true)}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          {t('changes.commit.submit_push')}
        </Button>
      </div>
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
