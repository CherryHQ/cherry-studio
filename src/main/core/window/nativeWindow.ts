import { join } from 'node:path'

import { app, BrowserWindow } from 'electron'

import { loggerService } from '@logger'
import { isDev, isMac, isPortable, isWin } from '@main/core/platform'
import { getWindowsLauncherExecutable } from '@main/core/preboot/windowsLauncher'
import { getApplicationId } from '@main/utils/appEdition'
import { APP_NAME } from '@shared/utils/constants'

import type { WindowOptions, WindowTypeMetadata } from './types'

const logger = loggerService.withContext('WindowManager')

export function focusNativeWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  if (isMac) app.focus({ steal: true })
}

export function createNativeWindow(metadata: WindowTypeMetadata, config: WindowOptions): BrowserWindow {
  // An empty preload explicitly opts out of the registry default.
  const preloadName = metadata.preload ?? 'preload.js'
  const preloadPath = preloadName ? join(__dirname, '../preload/', preloadName) : undefined

  const window = new BrowserWindow({
    ...config,
    show: metadata.showMode === 'immediate',
    webPreferences: {
      ...(preloadPath ? { preload: preloadPath } : {}),
      ...(isMac ? { scrollBounce: true } : {}),
      ...config.webPreferences
    }
  })

  // Pin Taskbar relaunch target to the stable Windows stub launcher so pinned icons survive upgrades.
  if (isWin && !isPortable) {
    const launcherExe = getWindowsLauncherExecutable()
    if (launcherExe && typeof window.setAppDetails === 'function') {
      window.setAppDetails({
        appId: `${getApplicationId()}${app.isPackaged ? '' : '.Development'}`,
        appIconPath: launcherExe,
        appIconIndex: 0,
        relaunchCommand: `"${launcherExe}"`,
        relaunchDisplayName: APP_NAME
      })
    }
  }

  // Domain services may route denied popups after onWindowCreated.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  window.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('http:') || url.startsWith('https:')) {
      const currentURL = window.webContents.getURL()
      if (currentURL && new URL(url).origin !== new URL(currentURL).origin) {
        event.preventDefault()
      }
    } else {
      // Non-web schemes (file:, custom protocols) have no legitimate in-window
      // navigation path; deny like the window-open handler denies non-http(s) popups.
      event.preventDefault()
      logger.warn(`Blocked navigation to untrusted URL scheme: ${url}`)
    }
  })

  // A script-less sandboxed subframe still follows <a href>: deny (fail-closed) unless the
  // app's own main frame initiated it (by frameTreeNodeId — wrapper identity isn't stable).
  window.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return
    const initiatorId = event.initiator?.frameTreeNodeId
    if (initiatorId !== undefined && initiatorId === window.webContents.mainFrame.frameTreeNodeId) return
    event.preventDefault()
    logger.warn(`Blocked subframe navigation to: ${event.url}`)
  })

  return window
}

export function loadWindowEntry(
  window: BrowserWindow,
  htmlPath: string,
  query?: Record<string, string>
): Promise<void> {
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(htmlPath, process.env.ELECTRON_RENDERER_URL + '/')
    if (query) url.search = new URLSearchParams(query).toString()
    logger.debug('Loading dev server', { nativeWindowId: window.id, url: url.href })
    return window.loadURL(url.href)
  }
  const file = join(__dirname, '../renderer', htmlPath)
  logger.debug('Loading production build', { nativeWindowId: window.id, filePath: file })
  return query ? window.loadFile(file, { query }) : window.loadFile(file)
}
