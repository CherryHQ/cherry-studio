import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { DesktopProfile } from '@shared/ipc/schemas/remoteDesktop'

export function useRemoteDesktops() {
  const [hosts, setHosts] = useState<DesktopProfile[]>()
  const refresh = useCallback(async () => {
    const list = await ipcApi.request('remote_desktop.list').catch(() => [])
    setHosts(Array.isArray(list) ? list.filter((item) => item.connectionId) : [])
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh])
  useIpcOn('remote_desktop.status_changed', refresh)
  return hosts
}
export function connected(host: DesktopProfile) {
  return host.status === 'direct' || host.status === 'relay'
}
export function useDesktopStatus({ status }: DesktopProfile) {
  const { t } = useTranslation()
  switch (status) {
    case 'direct':
      return t('agent.channels.connected') + ' · ' + t('remoteDesktop.direct')
    case 'relay':
      return t('agent.channels.connected') + ' · ' + t('remoteDesktop.relay')
    case 'connecting':
      return t('settings.mcp.runtimeStatus.connecting')
    case 'incompatible':
      return t('remoteDesktop.incompatible')
    case 'reauth':
      return t('remoteDesktop.reauth')
    default:
      return t('remoteDesktop.offline')
  }
}
