import { FolderGit2, GitBranch, Link2 } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceSourceProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Input, Label } from '@cherrystudio/ui'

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

export function GitCloneWorkspaceSource({ disabled, onDraftChange }: AgentWorkspaceSourceProps) {
  const client = usePluginRpcClient<VcsRpcContract>()
  const { t } = usePluginTranslation()
  const tRef = useRef(t)
  tRef.current = t

  const urlInputId = useId()
  const branchInputId = useId()
  const [url, setUrl] = useState('')
  const [branch, setBranch] = useState('')
  const [reposRoot, setReposRoot] = useState<string | null>(null)
  const [resolvedIcon, setResolvedIcon] = useState<{ readonly key: string; readonly icon: string } | null>(null)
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

  const cancelPendingProbe = () => {
    activeProbeCleanupRef.current?.()
    activeProbeCleanupRef.current = null
    probeSeqRef.current += 1
  }

  const handleUrlChange = (nextUrl: string) => {
    cancelPendingProbe()
    setUrl(nextUrl)
    const nextParsed = nextUrl.trim() ? parseGitRemoteUrl(nextUrl.trim()) : null
    if (!nextParsed || resolvedIcon?.key !== nextParsed.canonicalKey) {
      setResolvedIcon(null)
    }
  }

  const handleUrlBlur = () => {
    const avatarUrl = getRemoteAvatarUrl(parsedUrl)
    if (!parsedUrl || !avatarUrl) {
      cancelPendingProbe()
      setResolvedIcon(null)
      return
    }
    if (resolvedIcon?.key === parsedUrl.canonicalKey) return

    cancelPendingProbe()
    const targetKey = parsedUrl.canonicalKey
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
  }

  useEffect(() => {
    const canSubmit = Boolean(parsedUrl && !branchInvalid)
    onDraftChange({
      canSubmit,
      suggestedName: parsedUrl?.repoName,
      suggestedIcon,
      targetPathPreview: targetPathPreview ?? undefined,
      prepare: async (signal) => {
        if (!parsedUrl || branchInvalid) {
          throw new Error(tRef.current('workspace.source.git_clone.invalid_url'))
        }
        const cloned = await client.repo.clone(
          {
            url: parsedUrl.url,
            ...(trimmedBranch ? { branch: trimmedBranch } : {})
          },
          { signal }
        )
        return {
          path: cloned.path,
          suggestedName: cloned.defaultName,
          ...(suggestedIcon ? { suggestedIcon } : {})
        }
      }
    })
  }, [branchInvalid, client, onDraftChange, parsedUrl, suggestedIcon, targetPathPreview, trimmedBranch])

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
