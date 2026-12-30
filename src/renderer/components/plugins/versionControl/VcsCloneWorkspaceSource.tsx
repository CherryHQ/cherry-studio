import { FolderGit2, GitBranch, Link2 } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { VcsClonePreview, VcsCloneProgress } from '@cherrystudio/protocol/domain/version-control'
import { Input, Label } from '@cherrystudio/ui'
import { usePluginEventSubscriber, usePluginRpcClient, usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'
import type { AgentWorkspaceSourceProps } from '@renderer/utils/agentPluginSlots'

const AVATAR_PROBE_TIMEOUT_MS = 5_000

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

export function VcsCloneWorkspaceSource({
  disabled,
  initialState,
  onDraftChange,
  progressEvent
}: AgentWorkspaceSourceProps & { progressEvent?: string }) {
  const initial = useMemo(() => parseInitialState(initialState), [initialState])
  const client = usePluginRpcClient<VersionControlContract>()
  const subscribeEvent = usePluginEventSubscriber()
  const { t } = usePluginTranslation()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])

  const urlInputId = useId()
  const branchInputId = useId()
  const [url, setUrl] = useState(initial.url)
  const [branch, setBranch] = useState(initial.branch)
  const trimmedUrl = url.trim()
  const trimmedBranch = branch.trim()
  const [preview, setPreview] = useState<{ url: string; branch: string; result: VcsClonePreview }>()
  const [probeUrl, setProbeUrl] = useState(initial.url.trim())
  const [resolvedIcon, setResolvedIcon] = useState<{ key: string; icon: string }>()
  const resolvedIconRef = useRef(resolvedIcon)
  useLayoutEffect(() => {
    resolvedIconRef.current = resolvedIcon
  }, [resolvedIcon])

  useEffect(() => {
    const controller = new AbortController()
    void client.repo
      .preview({ url: trimmedUrl, branch: trimmedBranch }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setPreview({ url: trimmedUrl, branch: trimmedBranch, result })
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview(undefined)
      })
    return () => controller.abort()
  }, [client, trimmedUrl, trimmedBranch])

  const current = preview?.url === trimmedUrl && preview.branch === trimmedBranch ? preview.result : undefined
  const parsedUrl = current?.repository
  const urlInvalid = current?.urlInvalid
  const branchInvalid = current?.branchInvalid
  const targetPathPreview = parsedUrl?.path
  const key = parsedUrl?.key
  const avatarUrl = parsedUrl?.avatarUrl
  const suggestedIcon = key && resolvedIcon?.key === key ? resolvedIcon.icon : undefined

  useEffect(() => {
    if (!key || suggestedIcon || probeUrl !== trimmedUrl || !avatarUrl?.startsWith('https://')) return
    const img = new Image()
    img.referrerPolicy = 'no-referrer'
    const cleanup = () => {
      clearTimeout(timer)
      img.onload = null
      img.onerror = null
    }
    const timer = setTimeout(cleanup, AVATAR_PROBE_TIMEOUT_MS)
    img.onload = () => {
      if (img.naturalWidth > 0) setResolvedIcon({ key, icon: `url:${avatarUrl}` })
      cleanup()
    }
    img.onerror = cleanup
    img.src = avatarUrl
    return cleanup
  }, [avatarUrl, key, trimmedUrl, probeUrl, suggestedIcon])

  useEffect(() => {
    const canSubmit = Boolean(parsedUrl && !branchInvalid)
    onDraftChange({
      canSubmit,
      suggestedName: parsedUrl?.name,
      suggestedIcon,
      targetPathPreview: targetPathPreview ?? undefined,
      executionMode: 'background',
      formState: { url, branch },
      preflight: async (signal) => {
        if (!parsedUrl || branchInvalid) {
          throw new Error(tRef.current('workspace.source.clone.invalid_url'))
        }
        const result = await client.repo.preflightClone(
          { url: parsedUrl.url, ...(trimmedBranch ? { branch: trimmedBranch } : {}) },
          { signal }
        )
        if (result.status === 'rejected')
          return { status: 'rejected', message: tRef.current(result.labelKey, { branch: result.branch }) }
        if (result.status === 'ready') {
          const latestSuggestedIcon =
            resolvedIconRef.current?.key === parsedUrl.key ? resolvedIconRef.current.icon : suggestedIcon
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
          throw new Error(tRef.current('workspace.source.clone.invalid_url'))
        }
        const operationId = context?.operationId
        const unsubscribe =
          progressEvent && operationId && context?.reportProgress
            ? subscribeEvent<VcsCloneProgress>(progressEvent, (payload) => {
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
            resolvedIconRef.current?.key === parsedUrl.key ? resolvedIconRef.current.icon : suggestedIcon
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
    progressEvent,
    suggestedIcon,
    targetPathPreview,
    trimmedBranch,
    url
  ])

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={urlInputId} className="text-xs font-medium text-foreground">
          {t('workspace.source.clone.url_label')}
        </Label>
        <div className="relative flex items-center">
          <Link2 className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
          <Input
            id={urlInputId}
            value={url}
            disabled={disabled}
            aria-invalid={urlInvalid || undefined}
            placeholder={t('workspace.source.clone.url_placeholder')}
            onChange={(event) => setUrl(event.target.value)}
            onBlur={() => setProbeUrl(trimmedUrl)}
            className="pl-8 font-mono text-xs"
          />
        </div>
        {urlInvalid ? <p className="text-xs text-error">{t('workspace.source.clone.invalid_url')}</p> : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={branchInputId} className="text-xs font-medium text-foreground">
          {t('workspace.source.clone.branch_label')}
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
            placeholder={t('workspace.source.clone.branch_placeholder')}
            onChange={(event) => setBranch(event.target.value)}
            className="pl-8 font-mono text-xs"
          />
        </div>
        {branchInvalid ? <p className="text-xs text-error">{t('workspace.source.clone.invalid_branch')}</p> : null}
      </div>

      <div className="flex items-center gap-1.5 px-0.5 text-xs text-muted-foreground">
        <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span
          title={targetPathPreview ?? preview?.result.root}
          className={targetPathPreview ? 'min-w-0 truncate font-mono text-foreground' : 'min-w-0 truncate font-mono'}>
          {targetPathPreview ?? preview?.result.root}
        </span>
      </div>
    </div>
  )
}
