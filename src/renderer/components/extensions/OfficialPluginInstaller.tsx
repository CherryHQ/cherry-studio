import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, DialogFooter } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatFileSize } from '@renderer/utils/file'
import type { OfficialPluginPreview, OfficialPluginRelease } from '@shared/ipc/schemas/plugin'

interface Props {
  installing: boolean
  setInstalling: (value: boolean) => void
  onCancel: () => void
  onInstalled: () => void
}

function cancelPreview(previewId: string) {
  void ipcApi.request('plugin.official.cancel', { previewId }).catch(() => {})
}

export function OfficialPluginInstaller({ installing, setInstalling, onCancel, onInstalled }: Props) {
  const { t } = useTranslation()
  const [releases, setReleases] = useState<OfficialPluginRelease[]>()
  const [target, setTarget] = useState<OfficialPluginRelease>()
  const [preview, setPreview] = useState<OfficialPluginPreview>()
  const [failure, setFailure] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const pending = useRef<string | undefined>(undefined)

  useEffect(() => {
    let active = true
    if (!target) {
      void ipcApi.request('plugin.official.list').then(
        (items) => {
          if (active) setReleases(items)
        },
        () => {
          if (active) setFailure('extensions.install.official.unavailable')
        }
      )
    } else {
      const { pluginId, version } = target
      void ipcApi.request('plugin.official.preview', { pluginId, version }).then(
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
  }, [target, attempt])

  function reload() {
    setFailure(undefined)
    setPreview(undefined)
    setTarget(undefined)
    setReleases(undefined)
    setAttempt((n) => n + 1)
  }

  async function install() {
    if (!preview || installing || !pending.current) return
    const { previewId, capabilityDigest } = preview
    pending.current = undefined
    setInstalling(true)
    try {
      await ipcApi.request('plugin.official.confirm', { previewId, capabilityDigest })
      toast.success({ title: t('settings.plugins.installSuccess', { name: preview.pluginId }) })
      onInstalled()
    } catch {
      cancelPreview(previewId)
      setFailure('settings.plugins.installFailed')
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
            <p className="font-medium wrap-anywhere">{preview.pluginId}</p>
            <p className="text-xs text-muted-foreground wrap-anywhere">{preview.version}</p>
          </div>
          <div>
            <p className="font-medium">{t('extensions.install.official.access')}</p>
            {preview.hostAccess.length ? (
              <ul className="mt-1 flex flex-col gap-1">
                {preview.hostAccess.map((permission) => {
                  const labelKey = `extensions.install.official.permissions.${permission}`
                  return (
                    <li key={permission} className="wrap-anywhere">
                      {t(labelKey, { defaultValue: '' })}
                      <code className="ml-2 text-xs text-muted-foreground">{permission}</code>
                    </li>
                  )
                })}
              </ul>
            ) : (
              t('common.none')
            )}
          </div>
          <Alert type="warning" showIcon description={t('extensions.install.official.warning')} />
        </>
      ) : target || !releases ? (
        <p role="status">{target ? t('settings.plugins.loadingPreview') : t('common.loading')}</p>
      ) : releases.length === 0 ? (
        <p role="status" className="text-muted-foreground">
          {t('extensions.install.official.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {releases.map((release) => (
            <li key={release.pluginId} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0 wrap-anywhere">
                <p className="font-medium">{release.pluginId}</p>
                <p className="text-xs text-muted-foreground">
                  {release.version} · {formatFileSize(release.tarballLength)}
                </p>
              </div>
              <Button type="button" size="sm" onClick={() => setTarget(release)}>
                {t('common.download')}
              </Button>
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
            <Button type="button" size="sm" disabled={installing} onClick={() => void install()}>
              {installing ? t('settings.plugins.installing') : t('settings.plugins.confirmInstall')}
            </Button>
          )
        )}
      </DialogFooter>
    </div>
  )
}
