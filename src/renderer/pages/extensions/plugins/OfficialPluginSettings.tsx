import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Switch
} from '@cherrystudio/ui'
import { OfficialPluginInstaller, updateTimingLabel } from '@renderer/components/extensions/OfficialPluginInstaller'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingRow, SettingRowTitle } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

interface OfficialPluginProps {
  pluginId: string
  displayName: string
  version: string
  official: NonNullable<PluginCatalogItem['official']>
  faulted: boolean
  reload: () => Promise<unknown>
}

export function OfficialPluginUpdateButton({
  pluginId,
  displayName,
  official,
  disabled,
  reload
}: Pick<OfficialPluginProps, 'pluginId' | 'displayName' | 'official' | 'reload'> & { disabled?: boolean }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  if (official.pending) return null

  function done() {
    setOpen(false)
    setBusy(false)
    void reload()
  }

  return (
    <>
      <Button size="sm" variant="outline" className="h-8" disabled={busy || disabled} onClick={() => setOpen(true)}>
        {t('extensions.install.official.update.check')}
      </Button>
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

export function OfficialPluginUpdateNotice({
  pluginId,
  version,
  official,
  faulted,
  lastError,
  reload,
  className
}: Pick<OfficialPluginProps, 'pluginId' | 'version' | 'official' | 'faulted' | 'reload'> & {
  lastError?: string
  className?: string
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const { pending, digest } = official

  if (!faulted && !pending) return null

  async function retryUpdate() {
    if (busy || !pending) return
    setBusy(true)
    try {
      await ipcApi.request('plugin.official.retry_update', {
        pluginId,
        version: pending.version,
        base: { version, digest }
      })
    } catch {
      toast.error({ title: t('extensions.install.official.update.failed') })
    } finally {
      await reload()
      setBusy(false)
    }
  }

  async function relaunchApp() {
    if (busy) return
    setBusy(true)
    try {
      await ipcApi.request('app.relaunch')
    } catch {
      toast.error({ title: t('extensions.install.official.update.failed') })
      setBusy(false)
    }
  }

  return (
    <div className={cn('mt-4 space-y-3 px-4', className)}>
      {faulted && (
        <Alert
          type="error"
          showIcon
          message={t('extensions.install.official.update.fault')}
          description={lastError ? <span className="break-all">{lastError}</span> : undefined}
        />
      )}
      {pending && (
        <Alert
          type={pending.timing === 'expired' ? 'warning' : 'info'}
          showIcon
          message={t('extensions.install.official.update.pending', { version: pending.version })}
          description={t(updateTimingLabel[pending.timing])}
          action={
            pending.timing === 'disabled' || faulted ? undefined : pending.timing === 'restart' ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void relaunchApp()}>
                {t('extensions.install.official.update.restartNow')}
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void retryUpdate()}>
                {t('common.retry')}
              </Button>
            )
          }
        />
      )}
    </div>
  )
}

export function OfficialPluginPermissionsSection({
  pluginId,
  version,
  official,
  reload,
  defaultOpen,
  className
}: Pick<OfficialPluginProps, 'pluginId' | 'version' | 'official' | 'reload'> & {
  defaultOpen?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const { hostAccess, denied, digest } = official

  if (hostAccess.length === 0) return null

  const grantedCount = hostAccess.filter((key) => !denied.includes(key)).length

  async function toggleAccess(key: string, allowed: boolean) {
    if (busy) return
    setBusy(true)
    try {
      await ipcApi.request('plugin.official.set_access', { pluginId, version, digest, key, allowed })
    } catch {
      toast.error({ title: t('common.save_failed') })
    } finally {
      await reload()
      setBusy(false)
    }
  }

  return (
    <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, className)}>
      <Accordion type="single" collapsible defaultValue={defaultOpen ? 'access' : undefined}>
        <AccordionItem value="access" className="border-0 first:border-t-0">
          <AccordionTrigger className="py-2 text-sm leading-5 font-semibold text-foreground select-none">
            <span className="flex items-center gap-2">
              <span>{t('extensions.install.official.access')}</span>
              <span className="text-xs font-normal text-muted-foreground tabular-nums">
                {grantedCount}/{hostAccess.length}
              </span>
            </span>
          </AccordionTrigger>
          <SettingDivider className={settingsFlatDividerClassName} />
          <AccordionContent className="pt-0 pb-0">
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
                      onCheckedChange={(allowed) => void toggleAccess(key, allowed)}
                    />
                  </SettingRow>
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              )
            })}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </SettingGroup>
  )
}
