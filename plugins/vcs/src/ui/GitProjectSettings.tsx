import { useEffect, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceSettingsProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'

import type { VcsRpcContract } from '../server/rpcContract'

type ProjectMode = 'current' | 'worktree'

/** Project settings option injected by the Git plugin for new-session workspace mode. */
export function GitProjectSettings({ workspaceId, disabled }: AgentWorkspaceSettingsProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [mode, setMode] = useState<ProjectMode>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    setMode(undefined)
    setError(undefined)
    rpc.project
      .getDefaultMode({ workspaceId }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setMode(result.mode)
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => controller.abort()
  }, [rpc, workspaceId])

  const selectMode = async (next: string) => {
    if (next !== 'current' && next !== 'worktree') return
    const previous = mode
    setMode(next)
    setSaving(true)
    setError(undefined)
    try {
      const result = await rpc.project.setDefaultMode({ workspaceId, mode: next })
      setMode(result.mode)
    } catch (cause) {
      setMode(previous)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const label = t('project.default_mode.label')
  return (
    <div className="space-y-1.5">
      <Label className="text-[13px] leading-5">{label}</Label>
      <Select
        value={mode ?? ''}
        disabled={disabled || saving || mode === undefined}
        onValueChange={(value) => void selectMode(value)}>
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder={t('common.loading')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="current">{t('project.default_mode.current_checkout')}</SelectItem>
          <SelectItem value="worktree">{t('worktree.label')}</SelectItem>
        </SelectContent>
      </Select>
      <p className="text-xs leading-4 text-muted-foreground">{t('project.default_mode.description')}</p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
