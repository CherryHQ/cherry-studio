import { useEffect, useState } from 'react'

import type { VersionControlContract } from '@cherrystudio/plugin-sdk'
import type { VcsProjectChoice } from '@cherrystudio/protocol/domain/version-control'
import { Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { usePluginRpcClient, usePluginTranslation } from '@renderer/hooks/plugins/pluginScope'
import type { AgentWorkspaceSettingsProps } from '@renderer/utils/agentPluginSlots'

export function VcsProjectSettings({ workspaceId, disabled, registerSave }: AgentWorkspaceSettingsProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VersionControlContract>()
  const [settings, setSettings] = useState<VcsProjectChoice>()
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    const controller = new AbortController()
    setDraft(undefined)
    setSettings(undefined)
    setError(undefined)
    rpc.project
      .getDefaultMode({ workspaceId }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setSettings(result)
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => controller.abort()
  }, [rpc, workspaceId])

  useEffect(() => {
    if (!settings || !draft || draft === settings.mode) return
    return registerSave(async () => {
      setError(undefined)
      try {
        const result = await rpc.project.setDefaultMode({ workspaceId, mode: draft })
        setSettings({ ...settings, mode: result.mode })
        setDraft(undefined)
        return true
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return false
      }
    })
  }, [draft, settings, registerSave, rpc, workspaceId])

  const label = settings ? t(settings.labelKey) : t('common.loading')
  return (
    <div className="space-y-1.5">
      <Label className="text-[13px] leading-5">{label}</Label>
      <Select
        value={draft ?? settings?.mode ?? ''}
        disabled={disabled || !settings}
        onValueChange={(value) => {
          if (!value || !settings?.options.some((option) => option.value === value)) return
          setError(undefined)
          setDraft(value)
        }}>
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue placeholder={t('common.loading')} />
        </SelectTrigger>
        <SelectContent>
          {settings?.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {t(option.labelKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs leading-4 text-muted-foreground">{settings && t(settings.descriptionKey)}</p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
