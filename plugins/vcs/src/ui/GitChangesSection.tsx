import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { useHostActions, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Checkbox, Textarea } from '@cherrystudio/ui'

import type { VcsChangedFileDto, VcsRpcContract, VcsStatusDto } from '../server/rpcContract'
import { setSelectedDiff } from './events'

export const VCS_CHANGES_PANEL_ID = 'vcs-changes'

const WORKING_SCOPE = { kind: 'working' } as const
const PREVIEW_ROW_LIMIT = 4

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const index = path.lastIndexOf('/')
  return index < 0 ? { dir: '', name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
 * Overview section listing the working-tree changes of the session's workspace,
 * with quick diff inspection and an optional inline commit form.
 */
export function GitChangesSection({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const { notify } = useHostActions()
  const { openRightPanel } = useAgentSessionActions()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath

  const [status, setStatus] = useState<VcsStatusDto | null>(null)
  const [files, setFiles] = useState<readonly VcsChangedFileDto[]>([])
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  const [message, setMessage] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [commitOpen, setCommitOpen] = useState(false)

  const load = useCallback(async () => {
    if (!workspacePath) return
    try {
      const [nextStatus, nextFiles] = await Promise.all([
        rpc.changes.status({ workspacePath }),
        rpc.changes.summary({ workspacePath, scope: WORKING_SCOPE })
      ])
      setStatus(nextStatus)
      setFiles(nextFiles)
      setError(null)
      setExcluded((prev) => new Set([...prev].filter((path) => nextFiles.some((file) => file.path === path))))
    } catch (err) {
      setStatus(null)
      setFiles([])
      setError(errorMessage(err))
    } finally {
      setLoaded(true)
    }
  }, [rpc, workspacePath])

  useEffect(() => {
    setLoaded(false)
    setShowAll(false)
    void load()
  }, [load])

  const includedFiles = useMemo(() => files.filter((file) => !excluded.has(file.path)), [excluded, files])
  const excludedFiles = useMemo(() => files.filter((file) => excluded.has(file.path)), [excluded, files])
  const includedSet = useMemo(() => new Set(includedFiles.map((file) => file.path)), [includedFiles])
  const totals = useMemo(
    () => ({
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0)
    }),
    [files]
  )

  const toggle = (path: string, checked: boolean) => {
    setCommitOpen(true)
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
    setBusy(true)
    setError(null)
    let committedSha: string | null = null
    try {
      const excludedPaths = expandChangePaths(excludedFiles, includedSet)
      const includedPaths = expandChangePaths(includedFiles, excluded)
      if (excludedPaths.length > 0) {
        await rpc.changes.unstage({ workspacePath, paths: excludedPaths })
      }
      await rpc.changes.stage({ workspacePath, paths: includedPaths })
      const { sha } = await rpc.changes.commit({ workspacePath, message: trimmed, paths: includedPaths })
      committedSha = sha
      if (withPush) {
        const branch = status?.head.kind === 'branch' ? status.head.name : undefined
        await rpc.changes.push({ workspacePath, branch, setUpstream: status?.upstream === null })
      }
      notify({
        level: 'success',
        title: t(withPush ? 'changes.commit_push.success' : 'changes.commit.success', { sha: sha.slice(0, 7) })
      })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      if (committedSha !== null) {
        setMessage('')
        setExcluded(new Set())
        setCommitOpen(false)
        await load()
      }
      setBusy(false)
    }
  }

  if (!workspacePath || !loaded || files.length === 0) return null

  const visibleFiles = showAll ? files : files.slice(0, PREVIEW_ROW_LIMIT)
  const hasMore = files.length > PREVIEW_ROW_LIMIT

  return (
    <section aria-label={t('changes.title')} className="border-t border-border-subtle px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{t('changes.title')}</span>
        <span className="text-xs text-foreground-tertiary tabular-nums">{files.length}</span>
        <span className="ms-auto text-[11px] tabular-nums">
          <span className="text-success">+{totals.additions}</span>{' '}
          <span className="text-error">−{totals.deletions}</span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-5 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
          onClick={() => openRightPanel(VCS_CHANGES_PANEL_ID)}>
          {t('changes.review')}
        </Button>
      </div>
      <div className="space-y-0.5">
        {visibleFiles.map((file) => {
          const { dir, name } = splitPath(file.path)
          return (
            <div key={file.path} className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-xs">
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
                  setSelectedDiff({ workspacePath, path: file.path })
                  openRightPanel(VCS_CHANGES_PANEL_ID)
                }}>
                {name}
                {dir && <span className="ms-1 text-muted-foreground">{dir}</span>}
              </button>
              <span className="shrink-0 text-[11px] tabular-nums">
                <span className="text-success">+{file.additions}</span>{' '}
                <span className="text-error">−{file.deletions}</span>
              </span>
            </div>
          )
        })}
      </div>
      <div className="mt-1 flex items-center justify-between gap-2">
        {hasMore ? (
          <button
            type="button"
            onClick={() => setShowAll((prev) => !prev)}
            className="px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
            {t(showAll ? 'changes.show_less' : 'changes.show_all')}
          </button>
        ) : (
          <span />
        )}
        <button
          type="button"
          aria-expanded={commitOpen}
          onClick={() => setCommitOpen((prev) => !prev)}
          className="px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
          {t('changes.commit.submit')}
        </button>
      </div>
      {commitOpen && (
        <div className="mt-2">
          <Textarea.Input
            value={message}
            rows={2}
            placeholder={t('changes.commit.placeholder')}
            className="text-xs"
            onValueChange={setMessage}
          />
          {error && <p className="mt-1 text-xs text-error">{error}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void submit(false)}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {t('changes.commit.submit')}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void submit(true)}>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              {t('changes.commit.submit_push')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}
