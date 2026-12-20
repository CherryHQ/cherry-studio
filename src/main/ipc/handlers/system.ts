import { nativeTheme, systemPreferences } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { isMac } from '@main/core/platform'
import { openRequestPath } from '@main/services/file'
import { regionService } from '@main/services/RegionService'
import {
  getScreenCapturePermissionStatus,
  openScreenCaptureSettings,
  requestScreenCapturePermission
} from '@main/utils/screenCapturePermission'
import { getDeviceType, getHostname } from '@main/utils/system'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import type { systemRequestSchemas } from '@shared/ipc/schemas/system'
import type { IpcHandlersFor } from '@shared/ipc/types'

const logger = loggerService.withContext('systemHandlers')

/**
 * System-domain handlers. Most are stateless host-environment queries; `toggle_dev_tools`
 * acts on the caller window, resolved from `ctx.senderId` via WindowManager (the legacy
 * handler used `BrowserWindow.fromWebContents(event.sender)`).
 *
 * The two `mac.*` accessibility routes are resident on ALL platforms and short-circuit to
 * `false` off darwin — the legacy handlers were only registered inside `if (isMac)`, so a
 * non-darwin invoke used to reject; returning `false` keeps the typed surface uniform.
 * `request_process_trust` prompts the OS dialog and returns the trust state at call time.
 *
 * The three screen-recording routes are resident the same way — the screenshot module
 * already answers 'authorized' and no-ops off darwin, so no branch is needed here.
 * `request_screen_capture` returns the status re-read after prompting, which is the only
 * way the caller can tell granted from denied from "the prompt never appeared".
 *
 * The `system.shell.*` routes act on app-level OS resources and ignore `IpcContext` (they are not
 * scoped to the caller's window). `open_path` goes through the file module's `openRequestPath` so an
 * unusable path can never reach Electron's Linux `shell.openPath`. Both URL routes delegate
 * validation and external-application confirmation to MainWindowService.openWebsite.
 */
export const systemHandlers: IpcHandlersFor<typeof systemRequestSchemas> = {
  'system.get_device_type': async () => getDeviceType(),
  'system.get_hostname': async () => getHostname(),
  'system.get_native_theme': async () => (nativeTheme.shouldUseDarkColors ? ThemeMode.dark : ThemeMode.light),
  'system.toggle_dev_tools': async (_input, { senderId }) => {
    if (!senderId) return
    const webContents = application.get('WindowManager').getWindow(senderId)?.webContents
    if (!webContents) return
    if (webContents.isDevToolsOpened()) {
      webContents.closeDevTools()
    } else {
      webContents.openDevTools({ mode: 'bottom' })
    }
  },
  'system.get_fonts': async () => {
    try {
      const { default: fontList } = await import('font-list')
      const fonts = await fontList.getFonts()
      return fonts.map((font: string) => font.replace(/^"(.*)"$/, '$1')).filter((font: string) => font.length > 0)
    } catch (error) {
      logger.error('Failed to get system fonts:', error as Error)
      return []
    }
  },
  'system.get_ip_country': async () => regionService.getCountry(),
  'system.mac.is_process_trusted': async () => (isMac ? systemPreferences.isTrustedAccessibilityClient(false) : false),
  'system.mac.request_process_trust': async () =>
    isMac ? systemPreferences.isTrustedAccessibilityClient(true) : false,
  'system.mac.screen_capture_status': async () => getScreenCapturePermissionStatus(),
  'system.mac.request_screen_capture': async () => requestScreenCapturePermission(),
  'system.mac.open_screen_capture_settings': async () => {
    openScreenCaptureSettings()
  },
  'system.mac.calendar_access_status': async () => application.get('AppleCalendarAccessService').getStatus(),
  'system.mac.request_calendar_access': async () => application.get('AppleCalendarAccessService').requestAccess(),
  'system.mac.open_calendar_settings': async () => {
    await application.get('AppleCalendarAccessService').openSettings()
  },
  'system.shell.open_path': async (path) => {
    await openRequestPath(path, undefined, { channel: 'system.shell.open_path' })
  },
  'system.shell.open_external_website': async (input) => {
    const { url, options } = typeof input === 'string' ? { url: input, options: undefined } : input
    await application.get('MainWindowService').openWebsite(url, true, options)
  },
  'system.shell.open_website': async (url) => {
    await application.get('MainWindowService').openWebsite(url)
  }
}
