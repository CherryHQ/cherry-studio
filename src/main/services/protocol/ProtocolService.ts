import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { app, type BrowserWindow } from 'electron'

import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { DEV_PROFILE_ROOT } from '@main/core/paths/constants'
import { isLinux, isPortable, isWin } from '@main/core/platform'
import { getWindowsLauncherExecutable } from '@main/core/preboot/windowsLauncher'
import { focusNativeWindow } from '@main/core/window/nativeWindow'
import { WindowType } from '@main/core/window/types'
import { openRouteInMainWindow } from '@main/services/mainWindowNavigation'
import type { ProtocolMcpInstallRequest } from '@shared/data/types/mcpProtocolInstall'
import type { McpServer } from '@shared/data/types/mcpServer'

import { parseMcpInstallProtocolUrl } from './handlers/mcpInstall'
import { handleNavigateProtocolUrl } from './handlers/navigate'
import { handleProvidersProtocolUrl } from './handlers/providersImport'

export const CHERRY_STUDIO_PROTOCOL = 'cherrystudio'

const DESKTOP_FILE_NAME = 'cherrystudio-url-handler.desktop'
const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('ProtocolService')

@Injectable('ProtocolService')
@ServicePhase(Phase.Background)
// Capture cold-start activations before the main window and its renderer are ready.
export class ProtocolService extends BaseService {
  private pendingProtocolUrls: string[] = []
  private pendingMcpInstallRequests: ProtocolMcpInstallRequest[] = []
  private pendingActivation = false
  private observedMainWindow?: BrowserWindow
  private areServicesReady = false
  private isMainRendererReady = false

  private readonly handleActivation = () => {
    const panel = application.startupPanel
    if (panel) {
      focusNativeWindow(panel)
      // Record pre-ready activation so a tray launch opens Main after dismissing the panel.
      if (!this.areServicesReady) this.pendingActivation = true
    } else if (this.areServicesReady) application.get('MainWindowService').showMainWindow()
    else this.pendingActivation = true
  }

  protected async onInit() {
    // NOTE: Background phase's onInit runs on the first microtask after startPhase(),
    // which is before app.whenReady() (an OS-level event requiring the event loop).
    // This guarantees our open-url listener is attached before macOS cold-start URLs fire.

    // 1) Register OS-level protocol scheme
    this.registerProtocolScheme()

    // 2) macOS open-url listener (cold + hot start)
    const openUrlHandler = (event: Electron.Event, url: string) => {
      event.preventDefault()
      this.handleProtocolUrl(url)
    }
    app.on('open-url', openUrlHandler)
    this.registerDisposable(() => app.removeListener('open-url', openUrlHandler))

    app.on('activate', this.handleActivation)
    this.registerDisposable(() => app.removeListener('activate', this.handleActivation))

    // Deep links decide whether to raise Main when dispatched. A plain relaunch raises the current surface.
    const secondInstanceHandler = (_event: Electron.Event, argv: string[]) => {
      const url = argv.find((arg) => arg.startsWith(`${CHERRY_STUDIO_PROTOCOL}://`))
      if (url) this.handleProtocolUrl(url)
      else this.handleActivation()
    }
    app.on('second-instance', secondInstanceHandler)
    this.registerDisposable(() => app.removeListener('second-instance', secondInstanceHandler))

    // 4) Windows/Linux cold-start: initial argv may contain the URL
    this.handleArgvForUrl(process.argv)
  }

  protected async onAllReady() {
    this.areServicesReady = true
    if (this.pendingActivation) {
      this.pendingActivation = false
      this.handleActivation()
    }
    this.flushPendingProtocolUrls()

    // Runs after all bootstrap phases — application.getPath() is safe
    await this.setupAppImageDeepLink()
  }

  public onMainRendererReady(windowId: string) {
    const windowManager = application.get('WindowManager')
    if (windowManager.getWindowType(windowId) !== WindowType.Main) return
    const window = windowManager.getWindow(windowId)
    if (!window) return
    if (this.observedMainWindow !== window) {
      this.observedMainWindow = window
      const markNotReady = () => {
        if (this.observedMainWindow === window) this.isMainRendererReady = false
      }
      window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) markNotReady()
      })
      window.webContents.on('render-process-gone', markNotReady)
      window.once('closed', () => {
        markNotReady()
        if (this.observedMainWindow === window) this.observedMainWindow = undefined
      })
    }
    this.isMainRendererReady = true
    this.flushPendingProtocolUrls()
  }

  public listPendingMcpInstallRequests(windowId: string): ProtocolMcpInstallRequest[] {
    if (application.get('WindowManager').getWindowType(windowId) !== WindowType.Main) {
      return []
    }

    return [...this.pendingMcpInstallRequests]
  }

  public installPendingMcpInstallRequest(windowId: string, requestId: string): McpServer[] {
    const requestIndex = this.findPendingMcpInstallRequest(windowId, requestId)
    if (requestIndex === -1) {
      throw new Error('MCP protocol install request not found')
    }

    const createdServers = mcpServerService.createMany(this.pendingMcpInstallRequests[requestIndex].servers)
    this.pendingMcpInstallRequests.splice(requestIndex, 1)
    return createdServers
  }

  public cancelPendingMcpInstallRequest(windowId: string, requestId: string): void {
    const requestIndex = this.findPendingMcpInstallRequest(windowId, requestId)
    if (requestIndex !== -1) {
      this.pendingMcpInstallRequests.splice(requestIndex, 1)
    }
  }

  private findPendingMcpInstallRequest(windowId: string, requestId: string): number {
    if (application.get('WindowManager').getWindowType(windowId) !== WindowType.Main) {
      return -1
    }

    return this.pendingMcpInstallRequests.findIndex((request) => request.requestId === requestId)
  }

  private registerProtocolScheme() {
    if (DEV_PROFILE_ROOT) return

    // In dev, Electron needs the app entry as an absolute path; launchers often
    // pass "." as argv[1], which becomes invalid when the OS invokes the
    // protocol handler from a different cwd.
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        const entry = process.argv[1]
        const absoluteEntry = path.isAbsolute(entry) ? entry : path.resolve(process.cwd(), entry)
        app.setAsDefaultProtocolClient(CHERRY_STUDIO_PROTOCOL, process.execPath, [absoluteEntry])
      }
    } else if (isWin && isPortable && process.env.PORTABLE_EXECUTABLE_FILE) {
      app.setAsDefaultProtocolClient(CHERRY_STUDIO_PROTOCOL, process.env.PORTABLE_EXECUTABLE_FILE, [])
    } else if (isWin) {
      const launcherExe = getWindowsLauncherExecutable()
      if (launcherExe) {
        app.setAsDefaultProtocolClient(CHERRY_STUDIO_PROTOCOL, launcherExe, [])
      } else {
        app.setAsDefaultProtocolClient(CHERRY_STUDIO_PROTOCOL)
      }
    } else {
      app.setAsDefaultProtocolClient(CHERRY_STUDIO_PROTOCOL)
    }
  }

  private handleProtocolUrl(url: string) {
    if (!url) return

    // A live Main needs its listener first. With no Main, navigation can create it with init data.
    if (
      !this.areServicesReady ||
      (!this.isMainRendererReady && application.get('WindowManager').getWindowsByType(WindowType.Main).length > 0)
    ) {
      this.pendingProtocolUrls.push(url)
      return
    }

    this.dispatchProtocolUrl(url)
  }

  private flushPendingProtocolUrls() {
    const pendingUrls = this.pendingProtocolUrls.splice(0)
    for (const url of pendingUrls) {
      this.handleProtocolUrl(url)
    }
  }

  private dispatchProtocolUrl(url: string) {
    try {
      const urlObj = new URL(url)
      const params = new URLSearchParams(urlObj.search)

      switch (urlObj.hostname.toLowerCase()) {
        case 'mcp':
          this.handleMcpInstallProtocolUrl(urlObj)
          return
        case 'providers':
          handleProvidersProtocolUrl(urlObj).catch((error) =>
            logger.error('Failed to handle providers protocol URL', error as Error)
          )
          return
        case 'navigate':
          handleNavigateProtocolUrl(urlObj)
          return
        case 'oauth':
          // Retired OAuth callbacks must never fall through to the renderer broadcast.
          return
        case 'cherry-cloud':
          // The sign-in page only returns focus; credentials travel through the loopback callback.
          if (urlObj.pathname === '/login-complete') application.get('MainWindowService').showMainWindow()
          else logger.warn('Ignored unknown Cherry Cloud protocol URL', { path: urlObj.pathname })
          return
      }

      // Default branch: deep link with no main-process handler. Fan out to every
      // managed renderer (Main / SubWindow / pooled tool surfaces);
      // consumers (oauth.ts, useNutstoreSso, ...) filter by urlObj.hostname/pathname.
      // broadcast() — not broadcastToType(Main) — because the flow-initiating
      // window is not necessarily Main. Trade-off: the payload reaches renderers that don't need it; if
      // selective routing is required (e.g. to confine OAuth `code`), promote
      // that scheme to its own switch case alongside mcp/providers/navigate.
      //
      // TODO(security): any future OAuth-style host added to this scheme MUST
      // get its own switch case above instead of falling through here — leaving
      // it on the default broadcast would fan out `code` / `token` query params
      // to renderers that have no business seeing them. Reviewer flagged in
      // PR #14631 review #4282327822 (Important #5). When adding such a host,
      // either route it through a dedicated case or add a parameter allowlist /
      // sensitive-name strip to this default broadcast.
      if (!this.isMainRendererReady) {
        this.pendingProtocolUrls.push(url)
        return
      }
      application.get('IpcApiService').broadcast('navigation.protocol_data', {
        url,
        params: Object.fromEntries(params.entries())
      })
    } catch (error) {
      logger.error('Failed to handle protocol URL', error as Error)
    }
  }

  private handleMcpInstallProtocolUrl(url: URL) {
    const servers = parseMcpInstallProtocolUrl(url)
    if (!servers) {
      application.get('MainWindowService').showMainWindow()
      return
    }

    const requestId = randomUUID()
    this.pendingMcpInstallRequests.push({ requestId, servers })
    logger.debug('Prepared MCP protocol install preview', { count: servers.length })
    openRouteInMainWindow(`/app/marketplace/mcp?protocolInstallRequestId=${requestId}`)
  }

  private handleArgvForUrl(args: string[]) {
    const url = args.find((arg) => arg.startsWith(CHERRY_STUDIO_PROTOCOL + '://'))
    if (url) this.handleProtocolUrl(url)
  }

  /**
   * Sets up deep linking for the AppImage build on Linux by creating a .desktop file.
   * This allows the OS to open cherrystudio:// URLs with this App.
   */
  private async setupAppImageDeepLink(): Promise<void> {
    // The desktop entry outlives the temporary mount containing Electron's executable.
    const appPath = process.env.APPIMAGE
    if (DEV_PROFILE_ROOT || !isLinux || !appPath) {
      return
    }
    if (!path.posix.isAbsolute(appPath) || /[\r\n]/.test(appPath)) {
      logger.error('Invalid AppImage path for the desktop entry.')
      return
    }

    logger.debug('AppImage environment detected on Linux, setting up deep link.')

    try {
      const desktopFileContent = `[Desktop Entry]
Name=Cherry Studio
Exec=${escapeDesktopExecArg(appPath)} %U
Terminal=false
Type=Application
MimeType=x-scheme-handler/${CHERRY_STUDIO_PROTOCOL};
NoDisplay=true
`

      // auto-ensure creates ~/.local/share/applications/ on first getPath() call
      const desktopFilePath = application.getPath('feature.protocol.desktop_entries', DESKTOP_FILE_NAME)
      await fs.writeFile(desktopFilePath, desktopFileContent, 'utf-8')
      logger.debug(`Created/Updated desktop file: ${desktopFilePath}`)

      try {
        const { stdout, stderr } = await execFileAsync('update-desktop-database', [
          application.getPath('feature.protocol.desktop_entries')
        ])
        if (stderr) {
          logger.warn(`update-desktop-database stderr: ${stderr}`)
        }
        logger.debug(`update-desktop-database stdout: ${stdout}`)
        logger.debug('Desktop database updated successfully.')
      } catch (updateError) {
        logger.error('Failed to update desktop database:', updateError as Error)
      }
    } catch (error) {
      logger.error('Failed to setup AppImage deep link:', error as Error)
    }
  }
}

/**
 * Escapes an executable path for the `Exec` key per the freedesktop Desktop Entry Specification:
 * quote the command argument, then escape the desktop-entry string itself.
 */
function escapeDesktopExecArg(filePath: string): string {
  const escaped = filePath.replace(/[\\"`$]/g, '\\$&').replaceAll('%', '%%')
  return `"${escaped}"`.replaceAll('\\', '\\\\')
}
