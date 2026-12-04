import { useLayoutEffect } from 'react'

import { ipcApi } from '@renderer/ipc'

export function useMainWindowContentReady(): void {
  useLayoutEffect(() => {
    const spinner = document.getElementById('spinner')
    if (!spinner) return
    spinner.remove()
    // Paired with the DevTools startup timer in main/index.html.
    // eslint-disable-next-line no-restricted-syntax
    console.timeEnd('init')
    void ipcApi.request('window.main.content_ready', 'mounted')
    // A layout effect runs before paint. Give Chromium a frame to replace the Logo before showing Main.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => void ipcApi.request('window.main.content_ready', 'painted'))
    )
  }, [])
}
