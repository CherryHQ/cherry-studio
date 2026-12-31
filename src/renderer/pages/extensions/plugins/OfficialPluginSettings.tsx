import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Switch } from '@cherrystudio/ui'
import { OfficialPluginInstaller, updateTimingLabel } from '@renderer/components/extensions/OfficialPluginInstaller'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

interface Props {
  pluginId: string
  displayName: string
  version: string
  official: NonNullable<PluginCatalogItem['official']>
  faulted: boolean
  reload: () => Promise<unknown>
}

export function OfficialPluginSettings({ pluginId, displayName, version, official, faulted, reload }: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const { pending, hostAccess, denied, digest } = official

  async function change(request: () => Promise<unknown>, failure: string) {
    if (busy) return
    setBusy(true)
    try {
      await request()
    } catch {
      toast.error({ title: failure })
    } finally {
      await reload()
      setBusy(false)
    }
  }

  function done() {
    setOpen(false)
    setBusy(false)
    void reload()
  }

  return (
    <>
      <SettingGroup variant="plain" className={settingsFlatGroupClassName}>
        {faulted && (
          <p role="alert" className="text-xs text-error">
            {t('extensions.install.official.update.fault')}
          </p>
        )}
        <SettingRow>
          <div className="min-w-0">
            <SettingRowTitle>
              {pending
                ? t('extensions.install.official.update.pending', { version: pending.version })
                : t('extensions.install.official.title')}
            </SettingRowTitle>
            {pending && <p className="text-xs text-muted-foreground">{t(updateTimingLabel[pending.timing])}</p>}
          </div>
          {pending ? (
            pending.timing !== 'disabled' &&
            !faulted && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void change(
                    () =>
                      ipcApi.request('plugin.official.retry_update', {
                        pluginId,
                        version: pending.version,
                        base: { version, digest }
                      }),
                    t('extensions.install.official.update.failed')
                  )
                }>
                {t('common.retry')}
              </Button>
            )
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
              {t('extensions.install.official.update.check')}
            </Button>
          )}
        </SettingRow>
        <SettingDivider className={settingsFlatDividerClassName} />
        {hostAccess.length > 0 && <SettingTitle>{t('extensions.install.official.access')}</SettingTitle>}
        {hostAccess.map((key) => {
          const labelKey = `extensions.install.official.permissions.${key}`
          const label = t(labelKey, { defaultValue: key })
          return (
            <div key={key}>
              <SettingRow>
                <SettingRowTitle>{label}</SettingRowTitle>
                <Switch
                  aria-label={label}
                  size="sm"
                  disabled={busy}
                  checked={!denied.includes(key)}
                  onCheckedChange={(allowed) =>
                    void change(
                      () => ipcApi.request('plugin.official.set_access', { pluginId, version, digest, key, allowed }),
                      t('common.save_failed')
                    )
                  }
                />
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
            </div>
          )
        })}
      </SettingGroup>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next)
        }}>
        {open && (
          <DialogContent className="max-h-[80vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t('extensions.install.official.update.check')}</DialogTitle>
              <DialogDescription className="sr-only">{displayName}</DialogDescription>
            </DialogHeader>
            <OfficialPluginInstaller
              onlyPlugin={pluginId}
              displayName={displayName}
              installing={busy}
              setInstalling={setBusy}
              onCancel={() => setOpen(false)}
              onInstalled={done}
            />
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}
