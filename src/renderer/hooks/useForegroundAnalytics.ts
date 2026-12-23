import { useEffect } from 'react'

import { ipcApi } from '@renderer/ipc'

export function useForegroundAnalytics() {
  useEffect(() => {
    let lastDay = ''
    const active = () => {
      const day = new Date().toISOString().slice(0, 10)
      if (day === lastDay || document.hidden || !document.hasFocus()) return
      lastDay = day
      void ipcApi.request('analytics.observe', { kind: 'foreground' }).catch(() => {
        lastDay = ''
      })
    }
    window.addEventListener('focus', active)
    window.addEventListener('pointerdown', active)
    window.addEventListener('keydown', active)
    active()
    return () => {
      window.removeEventListener('focus', active)
      window.removeEventListener('pointerdown', active)
      window.removeEventListener('keydown', active)
    }
  }, [])
}
