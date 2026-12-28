import { useNavigate } from '@tanstack/react-router'
import { Monitor } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog } from '@cherrystudio/ui'
import { connected, useDesktopStatus, useRemoteDesktops } from '@renderer/hooks/useRemoteDesktops'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { DesktopClaim, DesktopProfile } from '@shared/ipc/schemas/remoteDesktop'

function DesktopRow({ host }: { host: DesktopProfile }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const status = useDesktopStatus(host)
  const [editing, edit] = useState(false)
  const [name, setName] = useState(host.name)
  const [removing, remove] = useState(false)
  const { connectionId } = host
  const online = connected(host)
  const disconnect = online || host.status === 'connecting'
  const fail = () => toast.error(t('common.error'))
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border py-2">
      <Monitor className="size-4" />
      {editing ? (
        <>
          <input
            className="rounded-md border bg-background p-1"
            aria-label={t('common.name')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!name.trim()}
            onClick={() =>
              void ipcApi
                .request('remote_desktop.rename', { connectionId, name })
                .then(() => edit(false))
                .catch(fail)
            }>
            {t('common.save')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => edit(false)}>
            {t('common.cancel')}
          </Button>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{host.name}</div>
            <div className="text-xs text-muted-foreground">{status}</div>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void ipcApi
                .request(disconnect ? 'remote_desktop.disconnect' : 'remote_desktop.connect', { connectionId })
                .catch(fail)
            }>
            {t(disconnect ? 'deviceConnections.relay.disconnect' : 'deviceConnections.relay.connect')}
          </Button>
          <Button
            size="sm"
            disabled={!online}
            onClick={() => void navigate({ to: '/app/agents', search: { computer: connectionId } })}>
            {t('remoteDesktop.open')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setName(host.name)
              edit(true)
            }}>
            {t('common.rename')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => remove(true)}>
            {t('common.delete')}
          </Button>
          <ConfirmDialog
            open={removing}
            onOpenChange={remove}
            destructive
            title={t('common.delete_confirm')}
            description={host.name}
            cancelText={t('common.cancel')}
            confirmText={t('common.delete')}
            onConfirm={() =>
              ipcApi.request('remote_desktop.remove', { connectionId }).catch(() => {
                fail()
              })
            }
          />
        </>
      )}
    </div>
  )
}
export function RemoteDesktops() {
  const { t } = useTranslation()
  const hosts = useRemoteDesktops()
  const [code, setCode] = useState('')
  const [deviceName, setDevice] = useState('')
  const [claim, setClaim] = useState<DesktopClaim>()
  const [busy, setBusy] = useState(false)
  useIpcOn('remote_desktop.pairing_updated', (status) => {
    setClaim(undefined)
    if (status === 'approved') toast.success(t('common.success'))
    else toast.error(t('common.error'))
  })
  async function pair() {
    setBusy(true)
    try {
      setClaim(await ipcApi.request('remote_desktop.pair_start', { code, deviceName }))
      setCode('')
    } catch {
      toast.error(t('common.error'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="my-3 flex flex-col gap-3 rounded-xl border border-border p-4 text-sm">
      <h2 className="font-medium">{t('remoteDesktop.title')}</h2>
      {claim ? (
        <div role="status">
          {claim.hostName} · {t('remoteDesktop.verify')}
          <div className="my-2 font-mono text-2xl tracking-widest">{claim.verificationCode}</div>
          <Button
            variant="outline"
            onClick={() => void ipcApi.request('remote_desktop.pair_cancel').then(() => setClaim(undefined))}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="password"
            autoComplete="off"
            className="h-8 min-w-32 flex-1 rounded-md border border-input bg-background px-2"
            placeholder={t('remoteDesktop.code')}
            aria-label={t('remoteDesktop.code')}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <input
            className="h-8 min-w-32 flex-1 rounded-md border border-input bg-background px-2"
            placeholder={t('remoteDesktop.device')}
            aria-label={t('remoteDesktop.device')}
            maxLength={64}
            value={deviceName}
            onChange={(e) => setDevice(e.target.value)}
          />
          <Button
            aria-label={t('remoteDesktop.title') + ' · ' + t('deviceConnections.relay.connect')}
            size="sm"
            disabled={!code.trim() || busy}
            onClick={() => void pair()}>
            {t('deviceConnections.relay.connect')}
          </Button>
        </div>
      )}
      {hosts?.map((host) => (
        <DesktopRow key={host.connectionId} host={host} />
      ))}
    </section>
  )
}
