import { FolderGit2, GitBranch, Link2 } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginEventSubscriber, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceSourceProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Input, Label } from '@cherrystudio/ui'

import { VCS_CLONE_PROGRESS_EVENT, type VcsCloneProgressPayload } from '../events'
import { isValidGitBranchName, type ParsedGitRemoteUrl, parseGitRemoteUrl } from '../remoteUrl'
import type { VcsRpcContract } from '../server/rpcContract'

const AVATAR_PROBE_TIMEOUT_MS = 5_000

function joinDisplayPath(root: string, segments: readonly string[]): string {
  const separator = root.includes('\\') ? '\\' : '/'
  const trimmedRoot = root.replace(/[\\/]+$/, '')
  return [trimmedRoot, ...segments].join(separator)
}

function getRemoteAvatarUrl(parsed: ParsedGitRemoteUrl | null): string | null {
  if (!parsed || parsed.host !== 'github.com' || parsed.segments.length < 2) {
    return null
  }
  return `https://github.com/${encodeURIComponent(parsed.segments[0])}.png?size=64`
}

function parseInitialState(initialState: unknown): { readonly url: string; readonly branch: string } {
  if (!initialState || typeof initialState !== 'object') {
    return { url: '', branch: '' }
  }
  const candidate = initialState as { readonly url?: unknown; readonly branch?: unknown }
  return {
    url: typeof candidate.url === 'string' ? candidate.url : '',
    branch: typeof candidate.branch === 'string' ? candidate.branch : ''
  }
}

export function GitCloneWorkspaceSource({ disabled, initialState, onDraftChange }: AgentWorkspaceSourceProps) {
  const initial = useMemo(() => parseInitialState(initialState), [initialState])
  const client = usePluginRpcClient<VcsRpcContract>()
  const subscribeEvent = usePluginEventSubscriber()
  const { t } = usePluginTranslation()
  const tRef = useRef(t)
  tRef.current = t

  const urlInputId = useId()
  const branchInputId = useId()
  const [url, setUrl] = useState(initial.url)
  const [branch, setBranch] = useState(initial.branch)
  const [reposRoot, setReposRoot] = useState<string | null>(null)
  const [resolvedIcon, setResolvedIcon] = useState<{ readonly key: string; readonly icon: string } | null>(null)
  const resolvedIconRef = useRef(resolvedIcon)
  resolvedIconRef.current = resolvedIcon
  const probeSeqRef = useRef(0)
  const activeProbeCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      activeProbeCleanupRef.current?.()
      activeProbeCleanupRef.current = null
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void client.repo
      .getReposRoot(undefined, { signal: controller.signal })
      .then((result) => {
        if (active && result?.reposRoot) {
          setReposRoot(result.reposRoot)
        }
      })
      .catch(() => {})
    return () => {
      active = false
      controller.abort()
    }
  }, [client])

  const trimmedUrl = url.trim()
  const trimmedBranch = branch.trim()
  const parsedUrl = useMemo(() => (trimmedUrl ? parseGitRemoteUrl(trimmedUrl) : null), [trimmedUrl])
  const urlInvalid = Boolean(trimmedUrl && !parsedUrl)
  const branchInvalid = Boolean(trimmedBranch && !isValidGitBranchName(trimmedBranch))

  const targetPathPreview = useMemo(() => {
    if (!parsedUrl) return null
    const baseRoot = reposRoot ?? '~/.cherrystudio/repos'
    return joinDisplayPath(baseRoot, parsedUrl.relativeTargetSegments)
  }, [parsedUrl, reposRoot])

  const suggestedIcon = parsedUrl && resolvedIcon?.key === parsedUrl.canonicalKey ? resolvedIcon.icon : undefined

  const cancelPendingProbe = useCallback(() => {
    activeProbeCleanupRef.current?.()
    activeProbeCleanupRef.current = null
    probeSeqRef.current += 1
  }, [])

  const probeAvatar = useCallback(
    (parsed: ParsedGitRemoteUrl | null) => {
      const avatarUrl = getRemoteAvatarUrl(parsed)
      if (!parsed || !avatarUrl) {
        cancelPendingProbe()
        setResolvedIcon(null)
        return
      }
      if (resolvedIcon?.key === parsed.canonicalKey) return

      cancelPendingProbe()
      const targetKey = parsed.canonicalKey
      const seq = probeSeqRef.current
      let settled = false
      const img = new Image()
      img.referrerPolicy = 'no-referrer'

      const cleanup = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        img.onload = null
        img.onerror = null
      }

      const timer = setTimeout(() => {
        cleanup()
        if (activeProbeCleanupRef.current === cleanup) {
          activeProbeCleanupRef.current = null
        }
        if (probeSeqRef.current === seq) {
          setResolvedIcon((prev) => (prev?.key === targetKey ? null : prev))
        }
      }, AVATAR_PROBE_TIMEOUT_MS)

      img.onload = () => {
        cleanup()
        if (activeProbeCleanupRef.current === cleanup) {
          activeProbeCleanupRef.current = null
        }
        if (probeSeqRef.current !== seq) return
        if (img.naturalWidth > 0) {
          setResolvedIcon({ key: targetKey, icon: `url:${avatarUrl}` })
        } else {
          setResolvedIcon((prev) => (prev?.key === targetKey ? null : prev))
        }
      }

      img.onerror = () => {
        cleanup()
        if (activeProbeCleanupRef.current === cleanup) {
          activeProbeCleanupRef.current = null
        }
        if (probeSeqRef.current === seq) {
          setResolvedIcon((prev) => (prev?.key === targetKey ? null : prev))
        }
      }

      activeProbeCleanupRef.current = cleanup
      img.src = avatarUrl
    },
    [cancelPendingProbe, resolvedIcon?.key]
  )

  // Probe the GitHub owner avatar once if mounted with pre-filled edit state.
  const initialProbedRef = useRef(false)
  useEffect(() => {
    if (initialProbedRef.current) return
    initialProbedRef.current = true
    const initialParsed = initial.url.trim() ? parseGitRemoteUrl(initial.url.trim()) : null
    if (initialParsed && getRemoteAvatarUrl(initialParsed)) {
      probeAvatar(initialParsed)
    }
  }, [initial.url, probeAvatar])

  const handleUrlChange = (nextUrl: string) => {
    cancelPendingProbe()
    setUrl(nextUrl)
    const nextParsed = nextUrl.trim() ? parseGitRemoteUrl(nextUrl.trim()) : null
    if (!nextParsed || resolvedIcon?.key !== nextParsed.canonicalKey) {
      setResolvedIcon(null)
    }
  }

  const handleUrlBlur = () => {
    probeAvatar(parsedUrl)
  }

  useEffect(() => {
    const canSubmit = Boolean(parsedUrl && !branchInvalid)
    onDraftChange({
      canSubmit,
      suggestedName: parsedUrl?.repoName,
      suggestedIcon,
      targetPathPreview: targetPathPreview ?? undefined,
      executionMode: 'background',
      formState: { url, branch },
      preflight: async (signal) => {
        if (!parsedUrl || branchInvalid) {
          throw new Error(tRef.current('workspace.source.git_clone.invalid_url'))
        }
        let result
        try {
          result = await client.repo.preflightClone(
            {
              url: parsedUrl.url,
              ...(trimmedBranch ? { branch: trimmedBranch } : {})
            },
            { signal }
          )
        } catch (error) {
          if (!(error instanceof PluginError) || error.code !== PluginErrorCode.INVALID_ARGUMENT) throw error
          const { data } = error
          if (!data || typeof data !== 'object' || !('reason' in data)) throw error
          const branch = 'branch' in data && typeof data.branch === 'string' ? data.branch : trimmedBranch
          if (data.reason === 'tag_not_branch') {
            return {
              status: 'rejected',
              get message() {
                return tRef.current('workspace.source.git_clone.error.tag_not_branch', { branch })
              }
            }
          }
          if (data.reason === 'branch_not_found') {
            return {
              status: 'rejected',
              get message() {
                return tRef.current('workspace.source.git_clone.error.branch_not_found', { branch })
              }
            }
          }
          throw error
        }
        if (result.status === 'ready') {
          const latestSuggestedIcon =
            resolvedIconRef.current?.key === parsedUrl.canonicalKey ? resolvedIconRef.current.icon : suggestedIcon
          return {
            status: 'ready',
            path: result.path,
            suggestedName: result.defaultName,
            ...(latestSuggestedIcon ? { suggestedIcon: latestSuggestedIcon } : {})
          }
        }
        return { status: 'background' }
      },
      prepare: async (signal, context) => {
        if (!parsedUrl || branchInvalid) {
          throw new Error(tRef.current('workspace.source.git_clone.invalid_url'))
        }
        const operationId = context?.operationId
        const unsubscribe =
          operationId && context?.reportProgress
            ? subscribeEvent<VcsCloneProgressPayload>(VCS_CLONE_PROGRESS_EVENT, (payload) => {
                if (payload.operationId !== operationId) return
                context.reportProgress({
                  ...(payload.statusLine !== undefined ? { statusLine: payload.statusLine } : {}),
                  ...(payload.percent !== undefined ? { percent: payload.percent } : {}),
                  ...(payload.logLines !== undefined ? { logLines: payload.logLines } : {})
                })
              })
            : undefined
        try {
          const cloned = await client.repo.clone(
            {
              url: parsedUrl.url,
              ...(trimmedBranch ? { branch: trimmedBranch } : {}),
              ...(operationId ? { operationId } : {})
            },
            { signal }
          )
          const latestSuggestedIcon =
            resolvedIconRef.current?.key === parsedUrl.canonicalKey ? resolvedIconRef.current.icon : suggestedIcon
          return {
            path: cloned.path,
            suggestedName: cloned.defaultName,
            ...(latestSuggestedIcon ? { suggestedIcon: latestSuggestedIcon } : {})
          }
        } finally {
          unsubscribe?.()
        }
      }
    })
  }, [
    branch,
    branchInvalid,
    client,
    onDraftChange,
    parsedUrl,
    subscribeEvent,
    suggestedIcon,
    targetPathPreview,
    trimmedBranch,
    url
  ])

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={urlInputId} className="text-foreground text-xs font-medium">
          {t('workspace.source.git_clone.url_label')}
        </Label>
        <div className="relative flex items-center">
          <Link2 className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
          <Input
            id={urlInputId}
            value={url}
            disabled={disabled}
            aria-invalid={urlInvalid || undefined}
            placeholder={t('workspace.source.git_clone.url_placeholder')}
            onChange={(event) => handleUrlChange(event.target.value)}
            onBlur={handleUrlBlur}
            className="pl-8 font-mono text-xs"
          />
        </div>
        {urlInvalid ? <p className="text-error text-xs">{t('workspace.source.git_clone.invalid_url')}</p> : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={branchInputId} className="text-foreground text-xs font-medium">
          {t('workspace.source.git_clone.branch_label')}
        </Label>
        <div className="relative flex items-center">
          <GitBranch
            className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            id={branchInputId}
            value={branch}
            disabled={disabled}
            aria-invalid={branchInvalid || undefined}
            placeholder={t('workspace.source.git_clone.branch_placeholder')}
            onChange={(event) => setBranch(event.target.value)}
            className="pl-8 font-mono text-xs"
          />
        </div>
        {branchInvalid ? <p className="text-error text-xs">{t('workspace.source.git_clone.invalid_branch')}</p> : null}
      </div>

      <div className="flex items-center gap-1.5 px-0.5 text-muted-foreground text-xs">
        <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span
          title={targetPathPreview ?? reposRoot ?? '~/.cherrystudio/repos'}
          className={targetPathPreview ? 'min-w-0 truncate font-mono text-foreground' : 'min-w-0 truncate font-mono'}>
          {targetPathPreview ?? reposRoot ?? '~/.cherrystudio/repos'}
        </span>
      </div>
    </div>
  )
}
