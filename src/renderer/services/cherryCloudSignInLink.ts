import { ipcApi } from '@renderer/ipc'

const loginPanels = new Set<HTMLElement>()
const panelMountedListeners = new Set<() => void>()

/** Ref callback for an on-screen Cherry account login panel; the returned cleanup removes it. */
export function registerCherryLoginPanel(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined
  loginPanels.add(element)
  for (const listener of panelMountedListeners) listener()
  return () => {
    loginPanels.delete(element)
  }
}

/** Calls `listener` whenever a login panel is mounted; the returned function stops it. */
export function onCherryLoginPanelMounted(listener: () => void): () => void {
  panelMountedListeners.add(listener)
  return () => {
    panelMountedListeners.delete(listener)
  }
}

/** Whether the user can currently see a login panel, which reports a failed browser launch itself. */
export function isCherryLoginPanelVisible(): boolean {
  return [...loginPanels].some((element) => element.checkVisibility?.({ visibilityProperty: true }) ?? true)
}

/** The link itself stays in the main process, which copies it to the clipboard. */
export async function copyCherryLoginLink() {
  return (await ipcApi.request('cherry_cloud.login.copy_link')).outcome
}

export async function reopenCherryLoginBrowser() {
  return (await ipcApi.request('cherry_cloud.login.reopen_browser')).outcome
}
