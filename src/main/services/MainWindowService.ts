import { randomUUID } from 'node:crypto'
import path from 'path'

import { optimizer } from '@electron-toolkit/utils'
import type { BrowserWindow } from 'electron'
import { app, dialog, nativeImage, nativeTheme, screen, session, shell } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { MCP_APP_PARTITION_PREFIX } from '@main/ai/mcp/mcpAppResource'
import { installDevtoolsExtensions } from '@main/core/devtools'
import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isLinux, isLinuxWayland, isMac, isWin } from '@main/core/platform'
import { isAppRendererUrl } from '@main/core/security/validateSender'
import { focusNativeWindow } from '@main/core/window/nativeWindow'
import { getTitleBarOverlay, syncTitleBarOverlayWithTheme } from '@main/core/window/titleBarOverlay'
import { WindowType } from '@main/core/window/types'
import { MAIN_TITLE_BAR_HEIGHT } from '@main/core/window/windowRegistry'
import { isMiniAppPartition } from '@main/features/miniApp/runtime/partition'
import { t } from '@main/i18n'
import { desktopRegionService } from '@main/services/DesktopRegionService'
import { openRequestPath } from '@main/services/file'
import { expandMainWindowBoundsToMinimum, resolveMainWindowOptions } from '@main/services/mainWindowBounds'
import { openTabInMainWindow, resetMainRendererTabAttachDelivery } from '@main/services/mainWindowNavigation'
import {
  AgentDevPreviewRequestPolicy,
  AgentHtmlArtifactRequestPolicy,
  isAllowedAgentDevPreviewEntryUrl,
  isAllowedAgentHtmlArtifactEntryUrl
} from '@main/utils/agentWebviewRequest'
import { isAllowedHtmlArtifactRequest } from '@main/utils/htmlArtifactRequest'
import { getWindowsBackgroundMaterial, replaceDevtoolsFont } from '@main/utils/windowUtil'
import type { InputFor, WindowId } from '@shared/ipc/types'
import type { MainWindowInitData } from '@shared/types/mainWindow'
import { normalizeBrowserEntryUrl, normalizeBrowserUrl } from '@shared/utils/browserUrl'
import { resolveSafeExternalUrl } from '@shared/utils/externalUrlSafety'
import { HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX, HTML_ARTIFACT_PREVIEW_PARTITION } from '@shared/utils/htmlArtifact'
import { pluginPagePartition } from '@shared/utils/pluginSurfaces'
import { getWebviewPartition, getWebviewSecurityProfile, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from '@shared/utils/window'

import iconPath from '../../../build/icon.png?asset'
import { isSafeExternalUrl } from '../utils/externalUrlSafety'
import { contextMenu } from './ContextMenu'

const logger = loggerService.withContext('MainWindowService')

// Create nativeImage for Linux window icon (required for Wayland)
const linuxIcon = isLinux ? nativeImage.createFromPath(iconPath) : undefined

type MainStartupState = InputFor<'window.main.report_startup_state'>

@Injectable('MainWindowService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'VaultService'])
export class MainWindowService extends BaseService {
  private readonly _onMainWindowCreated: Emitter<BrowserWindow>
  public readonly onMainWindowCreated: Event<BrowserWindow>

  private readonly externalWebsiteCleanups = new Set<() => void>()

  // Direct BrowserWindow reference, kept in sync with WindowManager's lifecycle
  // events (onWindowCreatedByType / onWindowDestroyedByType). External callers
  // should NOT touch this field — use WindowManager.broadcastToType() / showMainWindow()
  // / getWindowsByType().
  private mainWindow: BrowserWindow | null = null
  private hiddenToTrayWindow: BrowserWindow | null = null
  private lastRendererProcessCrashTime: number = 0
  private readonly agentDevPreviewRequestPolicy = new AgentDevPreviewRequestPolicy()
  private readonly agentHtmlArtifactRequestPolicy = new AgentHtmlArtifactRequestPolicy()
  private initialLaunch?: 'foreground' | 'tray'
  private pendingMainContent?: {
    window: BrowserWindow
    report: (phase: MainStartupState) => void
    requestShow: () => boolean
  }
  private architectureWarningShown = false

  constructor() {
    super()
    this._onMainWindowCreated = new Emitter<BrowserWindow>()
    this.onMainWindowCreated = (listener) => {
      const disposable = this._onMainWindowCreated.event(listener)
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        try {
          listener(this.mainWindow)
        } catch (error) {
          // Keep replay semantics aligned with Emitter.fire(): one listener must not break service init.
          logger.error('Failed to replay main window listener', error as Error)
        }
      }
      return disposable
    }
  }

  protected async onInit() {
    const windowManager = application.get('WindowManager')
    this.setupHtmlArtifactPreviewSession()
    this.setupAgentWebviewSessions()
    this.setupSpellCheck()

    this.registerDisposable(() => {
      for (const cleanup of this.externalWebsiteCleanups) cleanup()
    })
    this.registerDisposable(
      windowManager.onWindowCreated(({ type, window }) => {
        if (type !== WindowType.Main) this.setupExternalWebsiteHandlers(window)
      })
    )

    // Wire business listeners onto fresh main windows. Reuse paths (singleton reopen)
    // do not fire onWindowCreatedByType — by design, since listeners are already attached.
    this.registerDisposable(
      windowManager.onWindowCreatedByType(WindowType.Main, ({ window }) => {
        this.mainWindow = window
        this.hiddenToTrayWindow = null
        this.setupMainWindow(window)
        this._onMainWindowCreated.fire(window)
        // Tab attach delivery is only valid while the renderer's listener is
        // mounted; a reload or crash tears it down. Mirrors ProtocolService's
        // readiness reset wiring.
        window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) resetMainRendererTabAttachDelivery()
        })
        window.webContents.on('render-process-gone', resetMainRendererTabAttachDelivery)
      })
    )
    this.registerDisposable(
      windowManager.onWindowDestroyedByType(WindowType.Main, () => {
        this.mainWindow = null
        this.hiddenToTrayWindow = null
        resetMainRendererTabAttachDelivery()
      })
    )

    this.registerWindowShortcuts()
    this.registerContextMenu()
  }

  private registerWindowShortcuts() {
    const handler = (_: Electron.Event, window: BrowserWindow) => {
      optimizer.watchWindowShortcuts(window)
    }
    app.on('browser-window-created', handler)
    this.registerDisposable(() => app.removeListener('browser-window-created', handler))
  }

  private registerContextMenu() {
    // App-level so every webContents gets the menu — the main window's own
    // (web-contents-created fires during BrowserWindow construction, before
    // onWindowCreatedByType) and all webviews like miniapp. Must stay a single
    // registration here: a per-window one would stack one app listener per
    // singleton main-window rebuild and pop duplicate menus.
    const handler = (_: Electron.Event, webContents: Electron.WebContents) => {
      contextMenu.contextMenu(webContents)
    }
    app.on('web-contents-created', handler)
    this.registerDisposable(() => app.removeListener('web-contents-created', handler))
  }

  protected async onReady() {
    // Mac: when launching into tray, suppress the Dock icon up-front by telling
    // WindowManager that Main-type windows do not contribute to Dock visibility.
    // WindowManager reads this override when the first Main window is created
    // (in createWindow's trailing updateDockVisibility), so the Dock is hidden
    // from the moment the app finishes launching.
    const isLaunchToTray = application.get('PreferenceService').get('app.tray.on_launch')
    if (isLaunchToTray) {
      application.get('WindowManager').behavior.setMacShowInDockByType(WindowType.Main, false)
    }
    this.initialLaunch = isLaunchToTray ? 'tray' : 'foreground'

    // Dev-only: load DevTools extensions before the main window's page loads so
    // they attach to it. Fire-and-forget — a slow/failed install (React DevTools
    // may download on first run) must never delay window creation. No-op in prod.
    void installDevtoolsExtensions()

    this.openMainWindow()
  }

  protected async onDestroy() {
    this.hiddenToTrayWindow = null
    this._onMainWindowCreated.dispose()
  }

  private requireMainWindow(): BrowserWindow {
    const mainWindow = this.mainWindow
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error('Main window does not exist or has been destroyed')
    }
    return mainWindow
  }

  /** Set the main window's minimum size (window.main.set_minimum_size). */
  public setMainWindowMinimumSize(width: number, height: number): void {
    const mainWindow = this.requireMainWindow()
    const bounds = mainWindow.getBounds()
    const { workArea } = screen.getDisplayMatching(bounds)
    const effectiveMinWidth = Math.min(width, workArea.width)
    const effectiveMinHeight = Math.min(height, workArea.height)
    mainWindow.setMinimumSize(effectiveMinWidth, effectiveMinHeight)
    if (mainWindow.isMaximized() || mainWindow.isFullScreen() || mainWindow.isMinimized()) return

    const placed = expandMainWindowBoundsToMinimum(bounds, workArea, width, height)
    if (
      bounds.x !== placed.x ||
      bounds.y !== placed.y ||
      bounds.width !== placed.width ||
      bounds.height !== placed.height
    ) {
      mainWindow.setBounds(placed)
    }
  }

  /** Reset the main window's minimum size, growing it back if it shrank below the floor. */
  public resetMainWindowMinimumSize(): void {
    this.setMainWindowMinimumSize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
  }

  /** Reload the main window if present (read at call time for singleton-reopen safety). */
  public reloadMainWindow(): void {
    this.mainWindow?.reload()
  }

  /** Start the native close flow when `windowId` identifies the current main window. */
  public requestClose(windowId: string): boolean {
    const mainWindow = this.mainWindow
    if (!mainWindow || mainWindow.isDestroyed()) return false
    if (application.get('WindowManager').getWindowId(mainWindow) !== windowId) return false

    mainWindow.close()
    return true
  }

  /**
   * Open the main window via WindowManager.
   * Singleton lifecycle: reuses an existing main window if present (show + focus),
   * otherwise constructs a fresh one. Dynamic options (theme-driven
   * backgroundColor / titleBarOverlay / backgroundMaterial / Linux frame and
   * icon, zoom factor) are injected here at the call site, since the registry
   * only carries static defaults. Position/size are restored by WindowManager
   * (rememberBounds), not injected here.
   */
  private openMainWindow(initData?: MainWindowInitData): void {
    const preferenceService = application.get('PreferenceService')
    const windowManager = application.get('WindowManager')

    const windowsBackgroundMaterial = getWindowsBackgroundMaterial()
    let mainWindowBackgroundColor: string | undefined
    if (!isMac && !windowsBackgroundMaterial) {
      mainWindowBackgroundColor = nativeTheme.shouldUseDarkColors ? '#181818' : '#FFFFFF'
    }

    // onWindowCreatedByType fires synchronously during open() on fresh-create,
    // and does nothing on singleton reuse (where this.mainWindow is already set).
    windowManager.open(WindowType.Main, {
      initData,
      configureOptions: resolveMainWindowOptions,
      options: {
        darkTheme: nativeTheme.shouldUseDarkColors,
        ...(isLinux && { icon: linuxIcon }),
        ...(this.usesTitleBarOverlay() && {
          titleBarStyle: 'hidden',
          titleBarOverlay: getTitleBarOverlay(MAIN_TITLE_BAR_HEIGHT)
        }),
        ...(windowsBackgroundMaterial ? { backgroundMaterial: windowsBackgroundMaterial } : {}),
        ...(mainWindowBackgroundColor ? { backgroundColor: mainWindowBackgroundColor } : {}),
        webPreferences: {
          zoomFactor: preferenceService.get('app.zoom_factor')
        }
      }
    })
  }

  /** Windows uses WCO; Linux can opt into the system title bar instead. */
  private usesTitleBarOverlay(): boolean {
    return isWin || (isLinux && !application.get('PreferenceService').get('app.use_system_title_bar'))
  }

  private setupMainWindow(mainWindow: BrowserWindow) {
    // Position/size are restored declaratively by WindowManager (rememberBounds);
    // re-apply the saved maximized state here, on our own show schedule (tray
    // launch defers it to first show — see setupMaximize).
    const saved = application.get('WindowManager').peekWindowBounds(WindowType.Main)
    this.setupMaximize(mainWindow, saved?.isMaximized ?? false)
    // Runs inside openMainWindow's open() call, so it sees the same preference value.
    if (this.usesTitleBarOverlay()) syncTitleBarOverlayWithTheme(mainWindow)

    this.setupWebviewSecurityProfiles(mainWindow)
    this.setupWindowEvents(mainWindow)
    this.setupWebContentsHandlers(mainWindow)
    this.setupWindowLifecycleEvents(mainWindow)
    this.setupMainWindowMonitor(mainWindow)
    replaceDevtoolsFont(mainWindow)
    // Content loading is handled by WindowManager via the registry's htmlPath.
  }

  /**
   * Spell check is preference-driven and not window-scoped: `defaultSession` is shared by
   * every app window, so it converges once here and on every subsequent preference change.
   * Miniapp webviews live in their own partition and reconcile themselves.
   */
  private setupSpellCheck() {
    const preferenceService = application.get('PreferenceService')
    const apply = () => {
      try {
        const enabled = preferenceService.get('app.spell_check.enabled')
        const languages = preferenceService.get('app.spell_check.languages')
        session.defaultSession.setSpellCheckerEnabled(enabled)
        if (enabled && languages.length > 0) {
          session.defaultSession.setSpellCheckerLanguages(languages)
        }
      } catch (error) {
        logger.error('Failed to apply spell check settings:', error as Error)
      }
    }
    apply()
    this.registerDisposable(
      preferenceService.subscribeMultipleChanges(['app.spell_check.enabled', 'app.spell_check.languages'], apply)
    )
  }

  private setupMainWindowMonitor(mainWindow: BrowserWindow) {
    mainWindow.webContents.on('render-process-gone', (_, details) => {
      logger.error('Renderer process exited', {
        operation: 'window.renderer.exit',
        failure: {
          source: 'application',
          kind: ['clean-exit', 'killed'].includes(details.reason) ? 'expected' : 'reliability',
          reason: details.reason,
          outcome: 'failed'
        },
        exitCode: details.exitCode
      })
      // A window being torn down can report its renderer gone after the webContents is
      // destroyed, where reload() throws and hides the real crash behind a dialog.
      if (mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
      const currentTime = Date.now()
      const lastCrashTime = this.lastRendererProcessCrashTime
      this.lastRendererProcessCrashTime = currentTime
      if (currentTime - lastCrashTime > 60 * 1000) {
        // 如果大于1分钟，则重启渲染进程
        mainWindow.webContents.reload()
      } else {
        // 如果小于1分钟，则退出应用, 可能是连续crash，需要退出应用
        application.forceExit(1)
      }
    })
  }

  private setupMaximize(mainWindow: BrowserWindow, isMaximized: boolean) {
    if (!isMaximized) return
    // Maximizing a hidden window can expose the boot overlay before the first presentation.
    mainWindow.once('show', () => mainWindow.maximize())
  }

  private setupHtmlArtifactPreviewSession() {
    this.setupRestrictedWebviewSession(HTML_ARTIFACT_PREVIEW_PARTITION, ({ url }) => isAllowedHtmlArtifactRequest(url))
  }

  private setupAgentWebviewSessions() {
    this.setupRestrictedWebviewSession(
      getWebviewPartition(WebviewSecurityProfile.AgentBrowser),
      ({ url, resourceType }) => {
        if (url === 'about:blank') return true
        const protocol = new URL(url).protocol
        if (resourceType !== 'mainFrame' && ['data:', 'blob:', 'ws:', 'wss:'].includes(protocol)) return true
        normalizeBrowserUrl(url)
        return true
      },
      undefined,
      true
    )
    this.setupRestrictedWebviewSession(
      getWebviewPartition(WebviewSecurityProfile.AgentDevPreview),
      (details) => this.agentDevPreviewRequestPolicy.isAllowed(details),
      () => this.agentDevPreviewRequestPolicy.clear()
    )
    this.setupRestrictedWebviewSession(
      getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact),
      (details) => this.agentHtmlArtifactRequestPolicy.isAllowed(details),
      () => this.agentHtmlArtifactRequestPolicy.clear()
    )
  }

  private setupRestrictedWebviewSession(
    partition: string,
    isAllowed: (details: Electron.OnBeforeRequestListenerDetails) => boolean | Promise<boolean>,
    clearPolicy?: () => void,
    allowDownloads = false
  ) {
    const restrictedSession = session.fromPartition(partition)
    const handleWillDownload = (event: Electron.Event) => event.preventDefault()
    const userAgent = restrictedSession
      .getUserAgent()
      .replace(/CherryStudio\/\S+\s/, '')
      .replace(/Electron\/\S+\s/, '')

    restrictedSession.setUserAgent(userAgent)
    restrictedSession.setPermissionCheckHandler(() => false)
    restrictedSession.setPermissionRequestHandler((_, __, callback) => callback(false))
    if (!allowDownloads) restrictedSession.on('will-download', handleWillDownload)
    restrictedSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      try {
        const result = isAllowed(details)
        if (typeof result === 'boolean') {
          callback({ cancel: !result })
          return
        }
        void result.then(
          (allowed) => callback({ cancel: !allowed }),
          () => callback({ cancel: true })
        )
      } catch {
        callback({ cancel: true })
      }
    })

    this.registerDisposable(() => {
      restrictedSession.setPermissionCheckHandler(null)
      restrictedSession.setPermissionRequestHandler(null)
      restrictedSession.removeListener('will-download', handleWillDownload)
      restrictedSession.webRequest.onBeforeRequest(null)
      clearPolicy?.()
    })
  }

  private isBrowserEntryUrl(url: string): boolean {
    try {
      normalizeBrowserUrl(url)
      return true
    } catch {
      return false
    }
  }

  private setupWebviewSecurityProfiles(mainWindow: BrowserWindow) {
    const previewSession = session.fromPartition(HTML_ARTIFACT_PREVIEW_PARTITION)
    const agentBrowserSession = session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
    const agentDevSession = session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentDevPreview))
    const agentArtifactSession = session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact))

    mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
      if (params.partition?.startsWith(MCP_APP_PARTITION_PREFIX)) return
      if (params.partition?.startsWith(pluginPagePartition)) {
        // Only a running page service has a listener to verify the one-shot grant.
        if (!application.get('PluginPageService').isReady) event.preventDefault()
        return
      }
      const securityProfile = getWebviewSecurityProfile(params.partition ?? '')
      // Mini app partitions carry their own gate (installMiniAppWebviewHost) and the
      // shared `persist:webview` lockdown lives in WebviewService.attachWebviewPreload.
      if (!securityProfile) {
        if (!isMiniAppPartition(params.partition)) event.preventDefault()
        return
      }
      if (securityProfile === WebviewSecurityProfile.MiniApp) return

      if (
        (securityProfile === WebviewSecurityProfile.AgentBrowser &&
          params.src !== 'about:blank' &&
          !this.isBrowserEntryUrl(params.src)) ||
        (securityProfile === WebviewSecurityProfile.HtmlArtifactPreview &&
          !params.src.startsWith(HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX)) ||
        (securityProfile === WebviewSecurityProfile.AgentDevPreview && !isAllowedAgentDevPreviewEntryUrl(params.src)) ||
        (securityProfile === WebviewSecurityProfile.AgentHtmlArtifact &&
          !isAllowedAgentHtmlArtifactEntryUrl(params.src))
      ) {
        event.preventDefault()
        return
      }

      if (securityProfile === WebviewSecurityProfile.HtmlArtifactPreview) {
        delete webPreferences.preload
      } else {
        webPreferences.preload = application.getPath('feature.webview.preload_file')
      }
      webPreferences.nodeIntegration = false
      webPreferences.nodeIntegrationInSubFrames = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = true
      webPreferences.webSecurity = true
      webPreferences.allowRunningInsecureContent = false
      webPreferences.safeDialogs = true
      if (securityProfile === WebviewSecurityProfile.AgentBrowser) webPreferences.enableBlinkFeatures = 'WebMCP'
    })

    mainWindow.webContents.on('did-attach-webview', (_, webContents) => {
      if (
        webContents.session === agentBrowserSession ||
        webContents.session === agentDevSession ||
        webContents.session === agentArtifactSession
      ) {
        webContents.on('destroyed', () => {
          this.agentDevPreviewRequestPolicy.forget(webContents.id)
          this.agentHtmlArtifactRequestPolicy.forget(webContents.id)
        })
        return
      }
      if (webContents.session !== previewSession) return

      webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith(HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX)) {
          event.preventDefault()
        }
      })
    })
  }

  private async showArchitectureWarning(mainWindow: BrowserWindow) {
    if (!isMac || !app.runningUnderARM64Translation || this.architectureWarningShown) return
    this.architectureWarningShown = true

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      message: t('dialog.architecture_mismatch.title'),
      detail: t('dialog.architecture_mismatch.detail'),
      buttons: [t('dialog.architecture_mismatch.download'), t('dialog.architecture_mismatch.later')],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    if (response === 0) {
      await shell.openExternal(
        desktopRegionService.getEdition() === 'cn'
          ? 'https://cherryai.com.cn/download'
          : 'https://cherryai.com/download'
      )
    }
  }

  public reportStartupState(windowId: string, phase: MainStartupState): void {
    const pending = this.pendingMainContent
    if (pending && application.get('WindowManager').getWindow(windowId) === pending.window) pending.report(phase)
  }

  private setupWindowPresentation(main: BrowserWindow): void {
    const launch = this.initialLaunch
    this.initialLaunch = undefined
    const contents = main.webContents
    let throttlingEnabled = false
    const enableBackgroundThrottling = () => {
      if (throttlingEnabled || main.isDestroyed() || contents.isDestroyed()) return
      throttlingEnabled = true
      contents.setBackgroundThrottling(true)
    }

    main.once('ready-to-show', () => {
      contents.setZoomFactor(application.get('PreferenceService').get('app.zoom_factor'))
    })
    if (!launch) {
      main.once('ready-to-show', () => {
        main.show()
        enableBackgroundThrottling()
      })
      return
    }

    let requested = launch === 'foreground'
    // Explicit user intent (tray click, dock activate, second instance). Unlike an
    // automatic foreground launch, this must never wait indefinitely for the
    // first paint — see #26960.
    let explicitShowRequested = false
    let drawable = false
    let presentation: 'hidden' | 'main' | 'error' = 'hidden'
    let content: MainStartupState | undefined
    let logoTimer: NodeJS.Timeout | undefined
    let explicitShowTimer: NodeJS.Timeout | undefined

    const stop = () => {
      clearTimeout(logoTimer)
      clearTimeout(explicitShowTimer)
      if (this.pendingMainContent?.window === main) {
        this.pendingMainContent = undefined
      }
      // Electron destroys BrowserWindow before emitting 'closed', so webContents getter throws.
      if (!main.isDestroyed()) {
        if (!contents.isDestroyed()) {
          contents.removeListener('did-fail-load', onLoadError)
          contents.removeListener('preload-error', onPreloadError)
        }
        main.off('closed', onClosed)
      }
    }
    const onClosed = () => {
      stop()
      application.dismissStartupPanel()
    }
    const show = () => {
      if (presentation !== 'hidden' || main.isDestroyed()) return
      presentation = 'main'
      // Restore the Windows taskbar entry for the deferred first show as well —
      // the pending path returns early from showMainWindow and would otherwise
      // skip the repair done there. Opacity is intentionally untouched: tray
      // hiding no longer sets it, and writing it adds WS_EX_LAYERED.
      if (isWin) {
        main.setSkipTaskbar(false)
      }
      if (main.isFullScreen() && !main.isVisible()) {
        main.setFullScreen(false)
      }
      main.show()
    }
    const update = () => {
      // Initial paint finished (including hidden tray launches), so Chromium can now throttle when occluded.
      if (drawable && content === 'painted') enableBackgroundThrottling()
      if (!requested || presentation === 'error') return
      if (content === 'failed') {
        presentation = 'error'
        application.dismissStartupPanel()
        void this.showMainLoadError()
      } else if (drawable && content === 'painted') {
        show()
        stop()
      } else if (
        explicitShowRequested &&
        drawable &&
        content === 'mounted' &&
        presentation === 'hidden' &&
        !application.startupPanel
      ) {
        // Explicit restore must not wait indefinitely for a missing startup
        // signal — `mounted` proves the page committed while `painted` may
        // never arrive (see #26960).
        logger.warn('Showing main window on explicit restore without waiting for first paint')
        show()
        stop()
      } else if (drawable && !application.startupPanel && !content && !logoTimer) {
        logoTimer = setTimeout(show, application.remainingStartupFeedbackMs)
      }
    }
    const report = (phase: MainStartupState) => {
      if (content === 'failed') return
      content = phase
      clearTimeout(logoTimer)
      update()
    }
    const onLoadError = (
      _event: Electron.Event,
      code: number,
      _description: string,
      _url: string,
      isMainFrame: boolean
    ) => {
      if (isMainFrame && code !== -3) report('failed') // ERR_ABORTED is an interrupted navigation.
    }
    const onPreloadError = () => report('failed')
    this.pendingMainContent = {
      window: main,
      report,
      requestShow: () => {
        if (presentation !== 'hidden') return presentation === 'error'
        requested = true
        explicitShowRequested = true
        const panel = application.startupPanel
        if (panel) focusNativeWindow(panel)
        update()
        // Guarantee restoration even when `ready-to-show`/`painted` never arrives
        // (slow boot or another missing startup signal). The timer re-checks the
        // upgrade panel so an in-progress upgrade keeps focus instead of being
        // covered by the main window.
        if (presentation === 'hidden' && !explicitShowTimer) {
          explicitShowTimer = setTimeout(() => {
            explicitShowTimer = undefined
            if (presentation !== 'hidden') return
            if (this.pendingMainContent?.window !== main) return
            if (main.isDestroyed()) {
              stop()
              return
            }
            if (content === 'failed') return
            const activePanel = application.startupPanel
            if (activePanel) {
              focusNativeWindow(activePanel)
              return
            }
            logger.warn('Forcing main window show after explicit restore timed out waiting for first paint')
            show()
            // Keep failure monitoring armed after the forced show: a late
            // did-fail-load / preload-error or renderer `failed` report must
            // still surface the Restart/Quit dialog. Cleanup happens on
            // `painted` (success), `failed` (error dialog), or window close.
            clearTimeout(logoTimer)
            logoTimer = undefined
          }, 2000)
        }
        return true
      }
    }
    contents.on('did-fail-load', onLoadError)
    contents.on('preload-error', onPreloadError)
    main.once('closed', onClosed)
    if (application.startupPanel) {
      // Tray launches keep Main hidden, so dismiss the completed upgrade panel before Dock sync.
      if (launch === 'tray') application.dismissStartupPanel()
      else main.once('show', () => application.dismissStartupPanel())
    }
    main.once('ready-to-show', () => {
      drawable = true
      if (this.pendingMainContent?.window === main) update()
    })
  }

  private async showMainLoadError(): Promise<void> {
    const { response } = await dialog.showMessageBox({
      type: 'error',
      message: t('startup.main_load_failed'),
      buttons: [t('startup.restart'), t('appMenu.quit')],
      defaultId: 0,
      cancelId: 1
    })
    if (response === 0) application.relaunch()
    else application.quit()
  }

  private setupWindowEvents(mainWindow: BrowserWindow) {
    this.setupWindowPresentation(mainWindow)
    mainWindow.once('show', () => {
      void this.showArchitectureWarning(mainWindow).catch((error) => {
        logger.error('Failed to show architecture warning or open download page', error)
      })
    })

    // Workaround for electron#10572: zoom factor resets to the cached value when
    // the main window is resized after navigating to a new route. Re-apply the
    // user-configured zoom factor on every resize / restore so the page does not
    // visibly snap to the wrong scale.
    mainWindow.on('will-resize', () => {
      mainWindow.webContents.setZoomFactor(application.get('PreferenceService').get('app.zoom_factor'))
    })

    mainWindow.on('restore', () => {
      mainWindow.webContents.setZoomFactor(application.get('PreferenceService').get('app.zoom_factor'))
    })

    // Restore the taskbar entry when show or restore bypasses showMainWindow.
    if (isWin) {
      const restoreTaskbarEntry = () => {
        if (!mainWindow.isDestroyed()) {
          if (this.hiddenToTrayWindow === mainWindow) {
            this.hiddenToTrayWindow = null
          }
          mainWindow.setSkipTaskbar(false)
        }
      }
      mainWindow.on('restore', restoreTaskbarEntry)
      mainWindow.on('show', restoreTaskbarEntry)
    }

    // `will-resize` only fires on Win & Mac; Linux uses `resize` instead (which
    // can cause UI flicker but is the only available signal).
    if (isLinux) {
      mainWindow.on('resize', () => {
        mainWindow.webContents.setZoomFactor(application.get('PreferenceService').get('app.zoom_factor'))
      })
    }
  }

  async openWebsite(url: string, external = false, options?: Electron.OpenExternalOptions): Promise<void> {
    const resolved = resolveSafeExternalUrl(url)
    if (!resolved) {
      logger.warn('Blocked website URL with an unsupported scheme')
      return
    }
    const { url: destination, protocol, requiresConfirmation } = resolved
    if (
      !external &&
      ['http:', 'https:'].includes(protocol) &&
      application.get('PreferenceService').get('app.browser.open_links_in_browser')
    ) {
      this.openBrowserTab(url)
      return
    }
    if (requiresConfirmation) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: t('dialog.external_link.message'),
        detail: destination,
        buttons: [t('dialog.screen_capture_permission.cancel'), t('dialog.external_link.open')],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (response !== 1) {
        logger.warn('External URL opening cancelled', { protocol })
        return
      }
    }
    await shell.openExternal(destination, options)
  }

  openBrowserTab(url: string): void {
    const normalized = normalizeBrowserEntryUrl(url)
    openTabInMainWindow({
      id: randomUUID(),
      type: 'route',
      url: `/app/browser?${new URLSearchParams({ url: normalized })}`,
      title: new URL(normalized).hostname
    })
  }

  private setupExternalWebsiteHandlers(window: BrowserWindow) {
    const contents = window.webContents
    const openWebsite = (url: string) => {
      void this.openWebsite(url).catch((error) => logger.warn('Failed to open website', { error }))
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (resolveSafeExternalUrl(url)) openWebsite(url)
      return { action: 'deny' }
    })
    const navigate = (_event: Electron.Event, url: string) => {
      if (!url.startsWith('http:') && !url.startsWith('https:')) return
      const currentUrl = contents.getURL()
      if (currentUrl && new URL(url).origin !== new URL(currentUrl).origin) openWebsite(url)
    }
    contents.on('will-navigate', navigate)
    const dispose = () => {
      this.externalWebsiteCleanups.delete(dispose)
      window.removeListener('closed', dispose)
      contents.removeListener('will-navigate', navigate)
      if (!contents.isDestroyed()) contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    }
    this.externalWebsiteCleanups.add(dispose)
    window.once('closed', dispose)
  }

  private setupWebContentsHandlers(mainWindow: BrowserWindow) {
    // Fix for Electron bug where zoom resets during in-page navigation (route changes)
    // This complements the resize-based workaround by catching navigation events
    mainWindow.webContents.on('did-navigate-in-page', () => {
      mainWindow.webContents.setZoomFactor(application.get('PreferenceService').get('app.zoom_factor'))
    })

    mainWindow.webContents.on('will-navigate', (event, url) => {
      // In-app navigation (dev-server origin, or a packaged page under the app root).
      if (isAppRendererUrl(url)) {
        return
      }

      event.preventDefault()
      if (isSafeExternalUrl(url)) {
        void this.openWebsite(url).catch((error) => logger.warn('Failed to open website', { error }))
      } else {
        logger.warn(`Blocked navigation to untrusted URL scheme: ${url}`)
      }
    })

    mainWindow.webContents.setWindowOpenHandler((details) => {
      const { url } = details

      const oauthProviderUrls = [
        'https://console.inferera.com/token',
        'https://dash.302.ai/sso/login',
        'https://maas.aiionly.com/login'
      ]
      const billingUrls = [
        'https://cloud.siliconflow.cn/bills',
        'https://cloud.siliconflow.cn/expensebill',
        'https://console.inferera.com/topup',
        'https://console.inferera.com/statistics',
        'https://dash.302.ai/charge'
      ]
      const matchesEntry = (entry: string) =>
        url === entry || ['/', '?', '#'].some((separator) => url.startsWith(entry + separator))
      const isOAuthPopup = oauthProviderUrls.some(matchesEntry)

      if (isOAuthPopup || billingUrls.some(matchesEntry)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              partition: getWebviewPartition(WebviewSecurityProfile.MiniApp),
              // Electron 45 needs the opener's sandbox mode to preserve postMessage callbacks.
              sandbox: !isOAuthPopup,
              nodeIntegration: false,
              contextIsolation: true,
              preload: undefined,
              webviewTag: false
            }
          }
        }
      }

      if (/^https?:/i.test(url) && url.includes('http://file/')) {
        const fileName = url.replace('http://file/', '')
        if (!fileName) {
          logger.warn('Blocked empty file name in http://file/ URL')
          return { action: 'deny' }
        }
        const storageDir = application.getPath('feature.files.data')
        const filePath = path.resolve(storageDir, fileName)
        // Prevent path traversal: ensure resolved path is within storageDir
        if (!filePath.startsWith(path.resolve(storageDir) + path.sep)) {
          logger.warn(`Blocked path traversal attempt: ${fileName}`)
        } else {
          openRequestPath(filePath).catch((err) => logger.error('Failed to open file:', err))
        }
      } else if (isSafeExternalUrl(details.url)) {
        void this.openWebsite(details.url).catch((error) => logger.warn('Failed to open website', { error }))
      } else {
        logger.warn(`Blocked shell.openExternal for untrusted URL scheme: ${details.url}`)
      }

      return { action: 'deny' }
    })
  }

  private setupWindowLifecycleEvents(mainWindow: BrowserWindow) {
    mainWindow.on('close', (event) => {
      // 如果已经触发退出，直接放行窗口关闭
      if (application.isQuitting) {
        return
      }

      // 托盘及关闭行为设置
      const preferenceService = application.get('PreferenceService')
      const isShowTray = preferenceService.get('app.tray.enabled')
      const isTrayOnClose = preferenceService.get('app.tray.on_close')

      // Windows或Linux未开启托盘、设置了直接关闭或托盘不可用时，直接退出
      if (isWin || isLinux) {
        if (!isShowTray || (isShowTray && !isTrayOnClose) || application.get('TrayService').isActivated !== true) {
          event.preventDefault()
          // Let Electron finish cancelling this close before starting a new quit attempt.
          setImmediate(() => application.quit())
          return
        }
      }

      /**
       * 上述逻辑以下:
       * win/linux: 是"开启托盘+设置关闭时最小化到托盘"的情况
       * mac: 任何情况都会到这里，因此需要单独处理mac
       */

      if (!mainWindow.isFullScreen()) {
        event.preventDefault()
      }

      // macOS close-to-tray: opt Main windows out of Dock contribution BEFORE hiding.
      // This tells WindowManager "the app is now in tray mode" so the Dock icon goes
      // away too. Unlike the previous hard-coded app.dock?.hide(), this cooperates
      // with multi-window scenarios: if a SubWindow (or any other Dock-contributing
      // window) is still alive, it will keep the Dock visible. The override is lifted
      // in showMainWindow/toggleMainWindow when the user brings Main back.
      if (isMac && isTrayOnClose) {
        application.get('WindowManager').behavior.setMacShowInDockByType(WindowType.Main, false)
      }

      if (isWin) {
        this.hideToTrayOnWindows(mainWindow)
        return
      }

      mainWindow.hide()
    })
    // No 'closed' handler — WM emits onWindowDestroyedByType which clears this.mainWindow.
  }

  /**
   * @quirk macos-second-instance-app-focus: Call app.focus({ steal: true }) after showing/focusing an existing macOS main window
   * @why On macOS, restoring or focusing a BrowserWindow alone does not activate the application when another app is in front
   * @revisit Permanent macOS AppKit activation behavior; keep unless Electron auto-activates on window.focus()
   */
  public showMainWindow(initData?: MainWindowInitData) {
    // Lift any close-to-tray override so the Dock icon reappears as the user
    // brings the main window back. Idempotent when the app is not currently
    // in tray mode — WM deduplicates via its dockShouldBeVisible flag.
    application.get('WindowManager').behavior.setMacShowInDockByType(WindowType.Main, true)

    const mainWindow = this.mainWindow
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (this.pendingMainContent?.requestShow()) {
        this.pushMainWindowInitData(initData)
        return
      }
      const isMinimized = mainWindow.isMinimized()
      const wasHiddenToTray = this.hiddenToTrayWindow === mainWindow
      if (wasHiddenToTray) {
        this.hiddenToTrayWindow = null
      }
      const minimumSize = isWin && isMinimized && wasHiddenToTray ? mainWindow.getMinimumSize() : undefined
      if (minimumSize) {
        // Avoid applying the minimum at the wrong DPI during Windows tray recovery.
        mainWindow.setMinimumSize(0, 0)
      }
      // Restore the taskbar entry before showing the main window.
      if (isWin) {
        mainWindow.setSkipTaskbar(false)
      }
      if (isMinimized) {
        mainWindow.restore()
        if (isWin) mainWindow.show()
        if (minimumSize) {
          const [width, height] = minimumSize
          mainWindow.setMinimumSize(width, height)
        }
        mainWindow.focus()
        if (isMac) app.focus({ steal: true })
        this.pushMainWindowInitData(initData)
        return
      }

      /**
       * [Linux] Special handling for window activation
       * When the window is visible but covered by other windows, simply calling show() and focus()
       * is not enough to bring it to the front. We need to hide it first, then show it again.
       * This mimics the "close to tray and reopen" behavior which works correctly.
       * X11 only: on Wayland hide() destroys the xdg_toplevel and the re-created one is
       * denied activation, so the window ends up buried; plain show()+focus() works there.
       */
      if (isLinux && !isLinuxWayland && mainWindow.isVisible() && !mainWindow.isFocused()) {
        mainWindow.hide()
        setImmediate(() => {
          // Re-check through the field — the window may have been destroyed
          // between hide() and this tick (e.g. user quit via tray).
          const w = this.mainWindow
          if (w && !w.isDestroyed()) {
            w.show()
            w.focus()
          }
        })
        this.pushMainWindowInitData(initData)
        return
      }

      // Windows uses this toggle to raise covered windows. On macOS it briefly hides the window
      // and Dock while transforming the process type; Linux compositors also handle it poorly.
      if (isWin) {
        mainWindow.setVisibleOnAllWorkspaces(true)
      }

      /**
       * [macOS] After being closed in fullscreen, the fullscreen behavior will become strange when window shows again
       * So we need to set it to FALSE explicitly.
       * althougle other platforms don't have the issue, but it's a good practice to do so
       *
       *  Check if window is visible to prevent interrupting fullscreen state when clicking dock icon
       */
      if (mainWindow.isFullScreen() && !mainWindow.isVisible()) {
        mainWindow.setFullScreen(false)
      }

      mainWindow.show()
      mainWindow.focus()
      if (isMac) app.focus({ steal: true })
      if (isWin) {
        mainWindow.setVisibleOnAllWorkspaces(false)
      }
      this.pushMainWindowInitData(initData)
    } else {
      // Singleton: WM creates a fresh window when none exists; openMainWindow re-injects
      // the dynamic options (windowState bounds, theme, zoom) since the registry only carries statics.
      this.openMainWindow(initData)
    }
  }

  private pushMainWindowInitData(initData?: MainWindowInitData) {
    if (!initData) return

    application.get('WindowManager').pushInitDataToType(WindowType.Main, initData)
  }

  public toggleMainWindow() {
    const mainWindow = this.mainWindow
    // should not toggle main window when in full screen
    // but if the main window is close to tray when it's in full screen, we can show it again
    // (it's a bug in macos, because we can close the window when it's in full screen, and the state will be remained)
    if (mainWindow?.isFullScreen() && mainWindow?.isVisible()) {
      return
    }

    // isVisible() true for minimized; focus() can't restore it — treat as hidden.
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) {
      if (mainWindow.isFocused()) {
        // Same pattern as the close handler when the user opted into tray-close:
        // tell WM to stop counting Main toward Dock visibility BEFORE hiding.
        if (isMac && application.get('PreferenceService').get('app.tray.on_close')) {
          application.get('WindowManager').behavior.setMacShowInDockByType(WindowType.Main, false)
        }

        if (isWin) {
          this.hideToTrayOnWindows(mainWindow)
        } else {
          mainWindow.hide()
        }
      } else {
        mainWindow.focus()
      }
      return
    }

    this.showMainWindow()
  }

  private hideToTrayOnWindows(win: BrowserWindow) {
    // Minimize for Windows focus handoff (#14370). Setting opacity adds
    // WS_EX_LAYERED, which excludes the window from some native app detectors.
    win.setSkipTaskbar(true)
    win.minimize()
    win.hide()
    this.hiddenToTrayWindow = win
  }

  /**
   * Quote text into the window that asked for it, or into the main window.
   * @param text Raw, unformatted text
   * @param sourceWindowId The IPC caller's window. When that window has its own composer
   *   (a detached SubWindow or a selection agent window), the quote lands in that composer;
   *   every other caller (main window, selection toolbar, …) quotes into the main window.
   */
  public quoteToMainWindow(text: string, sourceWindowId?: WindowId | null): void {
    // Track the intended landing spot so a failure log names the right window:
    // quotes either go to a detached SubWindow (identified by id) or fall back
    // to the main window — debugging them requires telling the two paths apart.
    let quoteTarget = 'main window'
    try {
      const ipcApi = application.get('IpcApiService')
      const composerWindowId = this.resolveQuoteSourceWindowId(sourceWindowId)
      if (composerWindowId) {
        quoteTarget = `source window ${composerWindowId}`
        // The source window already has a composer mounted with the same
        // `window.quote_received` listener, so sending here inserts the quote into that window.
        // Deliberately no Dock-visibility side effects: quoting into a detached
        // window must not undo the user's close-to-tray choice (macOS keeps the
        // Dock icon hidden while Main stays hidden; the tray still shows the app).
        ipcApi.send(composerWindowId, 'window.quote_received', text)
        return
      }

      this.showMainWindow()

      const mainWindow = this.mainWindow
      const mainWindowId = mainWindow && application.get('WindowManager').getWindowId(mainWindow)
      if (mainWindowId) {
        // `send` re-checks at fire time: the window can be destroyed during the 100ms
        // gap (e.g. user quits via tray), and it skips a gone or destroyed window.
        setTimeout(() => ipcApi.send(mainWindowId, 'window.quote_received', text), 100)
      }
    } catch (error) {
      logger.error(`Failed to quote to ${quoteTarget}:`, error as Error)
    }
  }

  /**
   * Resolve the id of the window that sent a quote request, when it is a window with its own
   * composer. Returns null otherwise — including when that window is already destroyed — so
   * callers need no further liveness check on the result.
   */
  private resolveQuoteSourceWindowId(sourceWindowId?: WindowId | null): WindowId | null {
    if (!sourceWindowId) return null
    const windowManager = application.get('WindowManager')
    const sourceWindowType = windowManager.getWindowType(sourceWindowId)
    if (sourceWindowType !== WindowType.SubWindow && sourceWindowType !== WindowType.SelectionAgent) return null
    const sourceWindow = windowManager.getWindow(sourceWindowId)
    return sourceWindow && !sourceWindow.isDestroyed() ? sourceWindowId : null
  }
}
