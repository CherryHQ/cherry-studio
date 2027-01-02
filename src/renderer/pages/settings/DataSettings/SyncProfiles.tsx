import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label
} from '@cherrystudio/ui'
import { SettingDivider, SettingRow } from '@renderer/components/SettingsPrimitives'
import { ipcApi } from '@renderer/ipc'
import type { SyncProfileSelection } from '@shared/ipc/schemas/preferenceSync'

export default function SyncProfiles() {
  const { t } = useTranslation()
  const { data, error, mutate } = useSWR('preference_sync.profiles.list', () =>
    ipcApi.request('preference_sync.profiles.list')
  )
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<{ id: string; name: string }>()
  if (!data?.available && !error) return null

  const title = t('settings.data.sync.profiles')
  const active = data?.profiles.find(({ current }) => current)
  const initialName = t('settings.data.sync.profile_original')
  function close() {
    if (busy) return
    setOpen(false)
    setSelected(undefined)
    setFailed(false)
    setName('')
  }

  async function switchProfile(selection: SyncProfileSelection) {
    setFailed(false)
    setBusy(true)
    try {
      await ipcApi.request('preference_sync.profiles.switch', selection)
    } catch {
      setFailed(true)
      setBusy(false)
    }
  }

  return (
    <>
      <SettingRow>
        <span className="text-sm">{title}</span>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          {t('settings.data.sync.profiles_manage')}
        </Button>
      </SettingRow>
      <SettingDivider />
      {open && (
        <Dialog open onOpenChange={(next) => !next && close()}>
          <DialogContent showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>{selected?.name ?? title}</DialogTitle>
              <DialogDescription>{t('settings.data.sync.profiles_description')}</DialogDescription>
            </DialogHeader>
            {error && (
              <Button variant="outline" onClick={() => void mutate().catch(() => undefined)}>
                {t('common.retry')}
              </Button>
            )}
            {data && !selected && (
              <>
                <div className="text-sm font-medium">
                  {t('settings.data.sync.profile_current', { name: active?.name ?? initialName })}
                </div>
                {data.profiles
                  .filter(({ current }) => !current)
                  .map(({ id, name }) => (
                    <SettingRow key={id}>
                      <span className="text-sm break-all">{name ?? initialName}</span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setFailed(false)
                          setSelected({ id, name: name ?? initialName })
                        }}>
                        {t('settings.data.sync.profile_choose')}
                      </Button>
                    </SettingRow>
                  ))}
                <div className="space-y-2">
                  <Label htmlFor="sync-profile-name">{t('settings.data.sync.profile_name')}</Label>
                  <Input
                    id="sync-profile-name"
                    maxLength={64}
                    value={name}
                    disabled={busy}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
              </>
            )}
            {failed && (
              <p role="alert" className="text-sm text-destructive">
                {t('settings.data.sync.action_failed')}
              </p>
            )}
            <DialogFooter>
              {selected && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setSelected(undefined)
                    setFailed(false)
                  }}>
                  {t('common.back')}
                </Button>
              )}
              <Button variant="outline" disabled={busy} onClick={close}>
                {t('common.cancel')}
              </Button>
              {selected ? (
                <Button
                  disabled={busy}
                  onClick={() => void switchProfile({ mode: 'switch', id: selected.id, confirmed: true })}>
                  {t('settings.data.sync.profile_switch')}
                </Button>
              ) : (
                data && (
                  <Button
                    disabled={busy || !name.trim()}
                    onClick={() => void switchProfile({ mode: 'create', name: name.trim(), confirmed: true })}>
                    {t('settings.data.sync.profile_create')}
                  </Button>
                )
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
