import { FileDiff, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'
import { AccordionContent, AccordionItem, AccordionTrigger, Button, Checkbox, Textarea } from '@cherrystudio/ui'

import type { VcsChangedFileDto, VcsRpcContract } from '../server/rpcContract'
import { notifyVcsChangesUpdated, VCS_WORKING_SCOPE_ID } from './vcsDiffSource'

const WORKING_SCOPE = { kind: 'working' } as const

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
 * Session details section listing the working-tree changes of the session's
 * workspace, with per-file selection feeding the commit box. Picking a file
 * opens the host diff review panel, which the 280px card has no room to render.
 */
export function GitChangesSection({ scope }: { readonly scope: AgentSessionScope }) {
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
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(
    async (options?: { readonly preserveError?: boolean }) => {
      if (!workspacePath) return
      try {
        const [, nextFiles] = await Promise.all([
          rpc.changes.status({ workspacePath }),
          rpc.changes.summary({ workspacePath, scope: WORKING_SCOPE })
        ])
        setFiles(nextFiles)
        if (!options?.preserveError) setError(null)
        setExcluded((prev) => new Set([...prev].filter((path) => nextFiles.some((file) => file.path === path))))
      } catch (err) {
        setFiles([])
        setError(errorMessage(err))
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
      const msg = errorMessage(err)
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
      setBusy(false)
    }
  }

  if (!workspacePath || !loaded || files.length === 0) return null

  return (
    <AccordionItem value="vcs-changes" className="mx-3 border-border-subtle last:border-0">
      <AccordionTrigger className="gap-2 py-2.5 text-xs font-medium">
        <span className="flex min-w-0 items-center gap-2 text-muted-foreground [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:stroke-[1.5]">
          <FileDiff />
          <span className="shrink-0">{t('changes.title')}</span>
          <span className="ms-auto text-right text-xs font-normal tabular-nums">
            {t('changes.summary', { count: files.length, additions: totals.additions, deletions: totals.deletions })}
          </span>
        </span>
      </AccordionTrigger>
      <AccordionContent className="pb-3">
        <div className="space-y-0.5">
          {files.map((file) => {
            const { dir, name } = splitPath(file.path)
            return (
              <div key={file.path} className="flex min-w-0 items-center gap-2 px-1 py-1 text-xs">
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
                <span className="shrink-0 tabular-nums text-muted-foreground">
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
          className="mt-2 text-xs"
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
      </AccordionContent>
    </AccordionItem>
  )
}
