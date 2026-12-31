import { join } from 'node:path'

import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, shell } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { isDev, isMac } from '@main/core/platform'
import { validateSender } from '@main/core/security/validateSender'
import {
  type RelocationProgress,
  type RelocationStage,
  UserDataRelocationIpcChannels
} from '@shared/types/userDataRelocation'
import { isSupportLinkPurpose, supportLinkUrl } from '@shared/utils/officialLinks'

const logger = loggerService.withContext('UserDataRelocationWindow')
const CRITICAL_STAGES: ReadonlySet<RelocationStage> = new Set(['preparing', 'copying', 'committing'])
const READY_TIMEOUT_MS = 30_000

export interface UserDataRelocationWindow {
  waitForReady(): Promise<void>
  updateProgress(progress: RelocationProgress): void
  hasWindow(): boolean
  isUnavailable(): boolean
  close(): void
}

interface OpenRelocationWindowOptions {
  getProgress(): RelocationProgress | null
  onRestart(): boolean | Promise<boolean>
}

/**
 * Opens the one-off BrowserWindow used before lifecycle WindowManager and
 * IpcApiService exist. It serves the window over dedicated bare IPC channels
 * (same pattern as the migration window); all retained state is scoped to the
 * returned controller, so the module itself remains stateless.
 */
export function openUserDataRelocationWindow(options: OpenRelocationWindowOptions): UserDataRelocationWindow {
  let window: BrowserWindow | null = null
  let stage: RelocationStage = 'preparing'
  let programmaticClose = false
  let unavailable = false
  let restartRequested = false

  const hasWindow = () => window !== null && !window.isDestroyed()

  const unregisterIpc = () => {
    ipcMain.removeHandler(UserDataRelocationIpcChannels.GetProgress)
    ipcMain.removeHandler(UserDataRelocationIpcChannels.Restart)
    ipcMain.removeHandler(UserDataRelocationIpcChannels.OpenSupportLink)
  }

  const close = () => {
    unregisterIpc()
    if (!hasWindow()) return
    programmaticClose = true
    window!.close()
    window = null
  }

  const requestRestart = async () => {
    if (restartRequested) return
    restartRequested = true
    try {
      if (await options.onRestart()) close()
    } finally {
      restartRequested = false
    }
  }

  const restartAfterWindowEvent = () => {
    void requestRestart().catch((error) => logger.error('Could not restart after relocation', { error }))
  }

  const handleGuarded = (channel: string, handler: (payload: unknown) => unknown) => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, payload: unknown) => {
      if (!validateSender(event, application.getPath('app.root'))) {
        logger.warn('Rejected relocation IPC request from untrusted sender', { channel })
        throw new Error(`Rejected IPC request from untrusted sender: ${channel}`)
      }
      return handler(payload)
    })
  }

  const openSupportLink = async (purpose: unknown): Promise<boolean> => {
    if (!isSupportLinkPurpose(purpose)) {
      logger.warn('Rejected relocation support link')
      return false
    }
    try {
      // Loaded lazily, like the preboot dialog: relocation runs before the account store is in use.
      const { desktopRegionService } = await import('@main/services/DesktopRegionService')
      await shell.openExternal(supportLinkUrl(purpose, desktopRegionService.getEdition()))
      return true
    } catch (error) {
      logger.warn('Failed to open relocation support link', error as Error)
      return false
    }
  }

  // The lifecycle IpcApiService never starts during a relocation launch, so the
  // window is served over these dedicated bare channels until it closes and the
  // app relaunches.
  handleGuarded(UserDataRelocationIpcChannels.GetProgress, () => options.getProgress())
  handleGuarded(UserDataRelocationIpcChannels.Restart, () => requestRestart())
  handleGuarded(UserDataRelocationIpcChannels.OpenSupportLink, openSupportLink)

  window = new BrowserWindow({
    width: 560,
    height: 380,
    resizable: false,
    maximizable: false,
    minimizable: true,
    show: false,
    autoHideMenuBar: true,
    title: 'Cherry Studio',
    webPreferences: {
      preload: join(__dirname, '../preload/simplest.js'),
      partition: 'user-data-relocation-window',
      sandbox: false,
      contextIsolation: true
    },
    ...(isMac ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 14 } } : { frame: false })
  })

  window.on('close', (event) => {
    if (programmaticClose) return
    if (CRITICAL_STAGES.has(stage)) {
      event.preventDefault()
      return
    }
    event.preventDefault()
    restartAfterWindowEvent()
  })

  window.webContents.on('render-process-gone', (_event, details) => {
    unavailable = true
    logger.error('Relocation renderer process exited', { reason: details.reason, stage })
    if (!CRITICAL_STAGES.has(stage)) restartAfterWindowEvent()
  })
  window.webContents.on('unresponsive', () => {
    unavailable = true
    logger.error('Relocation renderer became unresponsive', { stage })
    if (!CRITICAL_STAGES.has(stage)) restartAfterWindowEvent()
  })

  const readyPromise = new Promise<void>((resolve) => {
    let settled = false
    const webContents = window!.webContents
    const timeout = setTimeout(() => finish(false, 'ready timeout'), READY_TIMEOUT_MS)
    timeout.unref?.()

    const cleanup = () => {
      clearTimeout(timeout)
      webContents.removeListener('did-finish-load', didFinishLoad)
      webContents.removeListener('did-fail-load', didFailLoad)
      webContents.removeListener('render-process-gone', didExit)
    }
    const finish = (ready: boolean, reason?: string) => {
      if (settled) return
      settled = true
      cleanup()
      if (!ready) {
        unavailable = true
        logger.error('Relocation window unavailable; continuing headlessly', { reason })
      }
      resolve()
    }
    const didFinishLoad = () => finish(true)
    const didFailLoad = (_event: unknown, code: number, description: string, _url: string, isMainFrame?: boolean) => {
      if (isMainFrame === false) return
      finish(false, description || String(code))
    }
    const didExit = (_event: unknown, details: { reason?: string }) =>
      finish(false, details.reason ?? 'renderer exited')

    webContents.once('did-finish-load', didFinishLoad)
    webContents.once('did-fail-load', didFailLoad)
    webContents.once('render-process-gone', didExit)
  })

  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    void window.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/windows/userDataRelocation/index.html`)
  } else {
    void window.loadFile(join(__dirname, '../renderer/windows/userDataRelocation/index.html'))
  }

  window.once('ready-to-show', () => window?.show())
  window.on('closed', () => {
    window = null
  })

  logger.info('Relocation window created')

  return {
    waitForReady: () => readyPromise,
    updateProgress: (progress) => {
      stage = progress.stage
      if (hasWindow() && !unavailable) {
        window!.webContents.send(UserDataRelocationIpcChannels.Progress, progress)
      }
    },
    hasWindow,
    isUnavailable: () => unavailable,
    close
  }
}
