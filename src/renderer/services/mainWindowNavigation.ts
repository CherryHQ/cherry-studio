import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { DEFAULT_SETTINGS_PATH, normalizeSettingsPath, type SettingsPath } from '@shared/data/types/settingsPath'

const logger = loggerService.withContext('mainWindowNavigation')

export const OPEN_MAIN_ROUTE_EVENT = 'cherry:open-main-route'

export type OpenMainRouteEvent = CustomEvent<{ path: string; focus?: boolean }>

/**
 * Open a route in the main window, from ANY window. Local-first delivery:
 * a cancelable DOM event is dispatched in this window — if the main-window
 * shell is here it handles the route synchronously (preventDefault = ACK,
 * zero IPC); otherwise the request falls back to the `open_route_in_main`
 * IPC, which lands it in the main window via the main process.
 */
export function openRoute(path: string, query?: Record<string, string>, options?: { focus?: boolean }): void {
  const search = query ? new URLSearchParams(query).toString() : ''
  const targetPath = search ? `${path}?${search}` : path
  const event = new CustomEvent<OpenMainRouteEvent['detail']>(OPEN_MAIN_ROUTE_EVENT, {
    cancelable: true,
    detail: { path: targetPath, ...(options?.focus === false && { focus: false }) }
  })

  window.dispatchEvent(event)
  if (!event.defaultPrevented) {
    void ipcApi
      .request('navigation.open_route_in_main', { path: targetPath, ...(options?.focus === false && { focus: false }) })
      .catch((error) => {
        logger.error('Failed to request main-window navigation', error as Error)
      })
  }
}

export function openSettingsTab(path: SettingsPath = DEFAULT_SETTINGS_PATH): void {
  openRoute(normalizeSettingsPath(path))
}
