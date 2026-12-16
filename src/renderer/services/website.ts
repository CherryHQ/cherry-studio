import type { MouseEvent } from 'react'

import { ipcApi } from '@renderer/ipc'

export function openExternalWebsite(url: string): Promise<void> {
  return ipcApi.request('system.shell.open_external_website', url)
}

export function openExternalWebsiteFromLink(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.type === 'auxclick' && event.button !== 1) return
  event.preventDefault()
  void openExternalWebsite(event.currentTarget.href)
}
