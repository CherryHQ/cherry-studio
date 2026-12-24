import { useEffect, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { VaultStatus } from '@shared/ipc/schemas/vault'

export function useVaultStatus() {
  const [status, setStatus] = useState<VaultStatus>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let current = true
    let received = false
    const off = ipcApi.on('vault.status_changed', (value) => {
      received = true
      setStatus(value)
      setFailed(false)
    })
    void ipcApi.request('vault.status.get').then(
      (value) => {
        if (current && !received) setStatus(value)
      },
      () => {
        if (current && !received) setFailed(true)
      }
    )
    return () => {
      current = false
      off?.()
    }
  }, [])

  return { status, setStatus, failed }
}
