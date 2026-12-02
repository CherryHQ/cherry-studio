import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import {
  SettingDescription,
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import {
  DEFAULT_SANDBOX_IMAGE,
  type DefaultSandboxMode,
  type DefaultWorkAgentRuntime,
  type SandboxRuntimesStatus
} from '@shared/ai/agentSandbox'

export default function RuntimeSettings() {
  const { t } = useTranslation()
  const [defaultRuntime, setDefaultRuntime] = usePreference('agent.default_runtime')
  const [defaultSandbox, setDefaultSandbox] = usePreference('agent.sandbox.default_provider')
  const [defaultImage, setDefaultImage] = usePreference('agent.sandbox.default_image', { optimistic: false })
  const [disableNetwork, setDisableNetwork] = usePreference('agent.sandbox.disable_network_by_default')

  const [imageDraft, setImageDraft] = useState(defaultImage)
  const [runtimesStatus, setRuntimesStatus] = useState<SandboxRuntimesStatus | undefined>(undefined)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    setImageDraft(defaultImage)
  }, [defaultImage])

  const refreshStatus = useCallback(async (force = false) => {
    setChecking(true)
    try {
      const status = await ipcApi.request('agent.sandbox.status', { force })
      setRuntimesStatus(status)
    } catch {
      setRuntimesStatus({ podman: { available: false }, docker: { available: false } })
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void refreshStatus(false)
  }, [refreshStatus])

  const commitImage = useCallback(() => {
    const trimmed = imageDraft.trim() || DEFAULT_SANDBOX_IMAGE
    if (trimmed !== imageDraft) setImageDraft(trimmed)
    if (trimmed !== defaultImage) void setDefaultImage(trimmed)
  }, [defaultImage, imageDraft, setDefaultImage])

  return (
    <SettingsContentColumn>
      <SettingsPageHeader title={t('settings.runtime.title')} help={t('settings.runtime.description')} />

      <SettingGroup>
        <SettingRow id="setting-runtime-default-work-agent-runtime" className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.work_agent_runtime.title')}</SettingRowTitle>
            <SettingDescription>{t('settings.runtime.work_agent_runtime.description')}</SettingDescription>
          </div>
          <Select
            value={defaultRuntime}
            onValueChange={(value) => void setDefaultRuntime(value as DefaultWorkAgentRuntime)}>
            <SelectTrigger className="w-44" aria-label={t('settings.runtime.work_agent_runtime.title')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pi-durable">{t('settings.runtime.work_agent_runtime.options.pi_durable')}</SelectItem>
              <SelectItem value="pi">{t('settings.runtime.work_agent_runtime.options.pi')}</SelectItem>
              <SelectItem value="claude-code">
                {t('settings.runtime.work_agent_runtime.options.claude_code')}
              </SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup>
        <SettingRow id="setting-runtime-default-work-agent-sandbox" className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.sandbox.title')}</SettingRowTitle>
            <SettingDescription>{t('settings.runtime.sandbox.description')}</SettingDescription>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-text-secondary text-xs">
              <span>
                Podman:{' '}
                {runtimesStatus?.podman.available
                  ? t('settings.runtime.sandbox.status_available', {
                      version: runtimesStatus.podman.version ?? 'podman'
                    })
                  : t('settings.runtime.sandbox.status_unavailable')}
              </span>
              <span>
                Docker:{' '}
                {runtimesStatus?.docker.available
                  ? t('settings.runtime.sandbox.status_available', {
                      version: runtimesStatus.docker.version ?? 'docker'
                    })
                  : t('settings.runtime.sandbox.status_unavailable')}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-xs"
                disabled={checking}
                onClick={() => void refreshStatus(true)}>
                <RefreshCw className={`size-3 ${checking ? 'animate-spin' : ''}`} />
                {t('settings.runtime.sandbox.recheck')}
              </Button>
            </div>
          </div>
          <Select value={defaultSandbox} onValueChange={(value) => void setDefaultSandbox(value as DefaultSandboxMode)}>
            <SelectTrigger className="w-44" aria-label={t('settings.runtime.sandbox.title')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t('settings.runtime.sandbox.options.auto')}</SelectItem>
              <SelectItem value="none">{t('settings.runtime.sandbox.options.none')}</SelectItem>
              <SelectItem value="podman">{t('settings.runtime.sandbox.options.podman')}</SelectItem>
              <SelectItem value="docker">{t('settings.runtime.sandbox.options.docker')}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingDivider />

        <SettingRow id="setting-runtime-default-sandbox-image" className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.sandbox_image.title')}</SettingRowTitle>
            <SettingDescription>{t('settings.runtime.sandbox_image.description')}</SettingDescription>
          </div>
          <Input
            className="w-72 font-mono text-xs"
            value={imageDraft}
            placeholder={DEFAULT_SANDBOX_IMAGE}
            aria-label={t('settings.runtime.sandbox_image.title')}
            onChange={(e) => setImageDraft(e.target.value)}
            onBlur={commitImage}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur()
              }
            }}
          />
        </SettingRow>

        <SettingDivider />

        <SettingRow id="setting-runtime-default-sandbox-disable-network" className="flex-nowrap items-start">
          <div className="min-w-0 flex-1">
            <SettingRowTitle>{t('settings.runtime.sandbox_disable_network.title')}</SettingRowTitle>
            <SettingDescription>{t('settings.runtime.sandbox_disable_network.description')}</SettingDescription>
          </div>
          <Switch
            className="mt-0.5"
            checked={disableNetwork}
            aria-label={t('settings.runtime.sandbox_disable_network.title')}
            onCheckedChange={(checked) => void setDisableNetwork(checked)}
          />
        </SettingRow>
      </SettingGroup>
    </SettingsContentColumn>
  )
}
