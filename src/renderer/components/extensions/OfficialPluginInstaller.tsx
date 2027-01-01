import { CircleArrowUp } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Checkbox, DialogFooter, Label } from '@cherrystudio/ui'
import { PluginChangelogPreview } from '@renderer/components/extensions/PluginChangelogPreview'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import type { OfficialPluginPreview, OfficialPluginRelease } from '@shared/ipc/schemas/plugin'

export const updateTimingLabel = {
  disabled: 'extensions.install.official.update.disabled',
  live: 'extensions.install.official.update.live',
  restart: 'extensions.install.official.update.restart',
  busy: 'extensions.install.official.update.busy',
  expired: 'extensions.install.official.update.expired'
} as const

type Props = ({ onlyPlugin: string; release?: never } | { release: OfficialPluginRelease; onlyPlugin?: never }) & {
  displayName: string
  installing: boolean
  setInstalling: (value: boolean) => void
  onCancel: () => void
  onInstalled: () => void
}

function cancelPreview(previewId: string) {
  void ipcApi.request('plugin.official.cancel', { previewId }).catch(() => {})
}

export function OfficialPluginInstaller({
  displayName,
  installing,
  setInstalling,
  onCancel,
  onInstalled,
  onlyPlugin,
  release
}: Props) {
  const { t, i18n } = useTranslation()
  const language = i18n.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const checkboxId = useId()
  const [accepted, setAccepted] = useState(false)
  const [releases, setReleases] = useState<OfficialPluginRelease[]>()
  const [target, setTarget] = useState(release)
  const [preview, setPreview] = useState<OfficialPluginPreview>()
  const [failure, setFailure] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const pending = useRef<string | undefined>(undefined)

  useEffect(() => {
    let active = true
    if (!target) {
      void ipcApi.request('plugin.official.list', { language }).then(
        (items) => {
          if (active) setReleases(items.filter((item) => item.pluginId === onlyPlugin && item.base))
        },
        () => {
          if (active) setFailure('extensions.install.official.unavailable')
        }
      )
    } else {
      const { pluginId, version, base } = target
      const request = base
        ? ipcApi.request('plugin.official.preview_update', { pluginId, version, base })
        : ipcApi.request('plugin.official.preview', { pluginId, version })
      void request.then(
        (result) => {
          if (!active) return cancelPreview(result.previewId)
          pending.current = result.previewId
          setPreview(result)
        },
        () => {
          if (active) setFailure('settings.plugins.installPreviewFailed')
        }
      )
    }
    return () => {
      active = false
      if (pending.current) cancelPreview(pending.current)
      pending.current = undefined
    }
  }, [target, attempt, onlyPlugin, language])

  function reload() {
    setAccepted(false)
    setFailure(undefined)
    setPreview(undefined)
    setTarget(release)
    setReleases(undefined)
    setAttempt((n) => n + 1)
  }

  const name = preview?.displayName || displayName
  const update = preview?.update
  const needsConsent = !!update?.added.length && !accepted
  async function install() {
    if (!preview || installing || !pending.current || needsConsent) return
    const { previewId, capabilityDigest } = preview
    pending.current = undefined
    setInstalling(true)
    try {
      if (update) {
        const result = await ipcApi.request('plugin.official.confirm_update', {
          previewId,
          capabilityDigest,
          acceptAdditionalAccess: accepted
        })
        if (result.runtimeState === 'faulted') toast.error({ title: t('extensions.install.official.update.fault') })
        else if (result.version === preview.version && result.runtimeState === 'active')
          toast.success({
            title: t('extensions.install.official.update.success', { name, version: preview.version })
          })
        else toast.warning({ title: t('extensions.install.official.update.pending', { version: preview.version }) })
      } else {
        await ipcApi.request('plugin.official.confirm', { previewId, capabilityDigest })
        toast.success({ title: t('settings.plugins.installSuccess', { name }) })
      }
      onInstalled()
    } catch {
      cancelPreview(previewId)
      setFailure(update ? 'extensions.install.official.update.failed' : 'settings.plugins.installFailed')
      setInstalling(false)
    }
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      {failure ? (
        <p role="alert" className="text-destructive">
          {t(failure)}
        </p>
      ) : preview ? (
        <>
          <div>
            <p className="font-medium wrap-anywhere">{name}</p>
            <p className="text-xs wrap-anywhere text-muted-foreground">
              {update && update.base.version + ' → '}
              {preview.version}
            </p>
          </div>
          {update && target?.changelog && target.changelog.length > 0 && (
            <PluginChangelogPreview entries={target.changelog} installedVersion={update.base.version} compact />
          )}
          <div>
            <p className="font-medium">{t('extensions.install.official.access')}</p>
            {preview.hostAccess.length || update?.removed.length ? (
              <ul className="mt-1 flex flex-col gap-1">
                {[...preview.hostAccess, ...(update?.removed ?? [])].map((permission) => {
                  const labelKey = `extensions.install.official.permissions.${permission}`
                  return (
                    <li key={permission} className="flex flex-wrap items-baseline gap-x-2 wrap-anywhere">
                      <span>{t(labelKey, { defaultValue: '' })}</span>
                      <code className="text-xs text-muted-foreground">{permission}</code>
                      {update?.removed.includes(permission) && (
                        <span className="text-xs text-muted-foreground">
                          {t('extensions.install.official.update.removed')}
                        </span>
                      )}
                      {update?.added.includes(permission) && (
                        <span className="text-xs font-medium text-warning">
                          {t('extensions.install.official.update.added')}
                        </span>
                      )}
                      {preview.denied?.includes(permission) && (
                        <span className="text-xs text-muted-foreground">{t('common.disabled')}</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            ) : (
              t('common.none')
            )}
          </div>
          {update ? (
            <>
              {update.added.length > 0 && (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={accepted}
                    disabled={installing}
                    onCheckedChange={(value) => setAccepted(value === true)}
                  />
                  <Label htmlFor={checkboxId}>{t('extensions.install.official.update.allow')}</Label>
                </div>
              )}
              <p role="status" className="text-sm text-muted-foreground">
                {t(updateTimingLabel[update.timing])}
              </p>
            </>
          ) : (
            <Alert type="warning" showIcon description={t('extensions.install.official.warning')} />
          )}
        </>
      ) : target || !releases ? (
        <p role="status">{target ? t('settings.plugins.loadingPreview') : t('common.loading')}</p>
      ) : releases.length === 0 ? (
        <p role="status" className="text-muted-foreground">
          {t('extensions.install.official.update.none')}
        </p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {releases.map((item) => (
            <li key={item.pluginId} className="space-y-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 wrap-anywhere">
                  <p className="font-medium">{displayName}</p>
                  <p className="text-xs text-muted-foreground">
                    {item.base && item.base.version + ' → '}
                    {item.version} · {formatFileSize(item.tarballLength)}
                  </p>
                </div>
                {item.incompatible ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      onCancel()
                      openSettingsTab('/settings/about')
                    }}>
                    <CircleArrowUp className="size-3.5" />
                    {t('marketplace.plugin.upgradeClient')}
                  </Button>
                ) : (
                  <Button type="button" size="sm" onClick={() => setTarget(item)}>
                    {item.base ? t('settings.plugins.confirmUpdate') : t('common.download')}
                  </Button>
                )}
              </div>
              {item.incompatible && (
                <Alert type="warning" showIcon description={t('marketplace.plugin.incompatibleNotice')} />
              )}
              {item.changelog && item.changelog.length > 0 && (
                <PluginChangelogPreview entries={item.changelog} installedVersion={item.base?.version} compact />
              )}
            </li>
          ))}
        </ul>
      )}
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" disabled={installing} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        {failure || releases?.length === 0 ? (
          <Button type="button" size="sm" onClick={reload}>
            {t('common.retry')}
          </Button>
        ) : (
          preview && (
            <Button type="button" size="sm" disabled={installing || needsConsent} onClick={() => void install()}>
              {installing
                ? t('settings.plugins.installing')
                : update
                  ? t('settings.plugins.confirmUpdate')
                  : t('settings.plugins.confirmInstall')}
            </Button>
          )
        )}
      </DialogFooter>
    </div>
  )
}
