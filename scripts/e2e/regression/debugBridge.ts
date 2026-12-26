import { execFileSync } from 'node:child_process'

import { evaluateCdpExpression } from './cdpClient'
import { type AppRecord, readCdpTargets } from './lifecycle'
import { isPathInside, type RunPaths } from './paths'
import { assertOwnedProcess, findListeningPid, isAlive, MAIN_INSPECTOR_PORT } from './process'
import { registerWindowsNotificationShortcut } from './windowsNotificationShortcut'

interface InspectorTarget {
  type: string
  webSocketDebuggerUrl?: string
}

const MAIN_WINDOW_PATH = '/windows/main/index.html'

/** The owned application singleton; production bundles may rename its export, so module exports are scanned. */
export const OWNED_APPLICATION_EXPRESSION = `(() => {
  const modules = Object.values(process.mainModule.require('node:module')._cache)
  const isApplication = candidate =>
    typeof candidate?.getPath === 'function' && typeof candidate?.get === 'function'
  const namedApplication = modules.map(module => module.exports?.application).find(isApplication)
  if (namedApplication) return namedApplication

  // Production builds rename internal exports, and some launchers leave
  // process.mainModule pointing outside the app's own module directory, so a
  // directory match cannot be required. Collect every candidate instead.
  const matches = []
  for (const module of modules) {
    let values
    try {
      values = Object.values(module.exports ?? {})
    } catch {
      continue
    }
    const application = values.find(isApplication)
    if (application) matches.push({ module, application })
  }
  if (matches.length > 0) {
    const sameDirectory = matches.find(match => match.module.path === process.mainModule.path)
    if (sameDirectory) return sameDirectory.application
    const applicationChunk = matches.find(match => String(match.module.filename).includes('Application'))
    if (applicationChunk) return applicationChunk.application
    return matches[0].application
  }

  const applicationModule = modules.find(module => String(module.filename).includes('Application'))
  throw new Error(
    'Owned Cherry Studio application singleton is unavailable; ' +
      JSON.stringify({
        modules: modules.length,
        mainModulePath: process.mainModule && process.mainModule.path,
        applicationModule: applicationModule
          ? {
              path: applicationModule.path,
              filename: String(applicationModule.filename).split('/').pop(),
              exportKeys: Object.keys(applicationModule.exports ?? {})
            }
          : null
      })
  )
})()`

export const CHERRYIN_CALLBACK = 'http://127.0.0.1:29873/oauth/callback'

async function ownedMainInspectorUrl(record: AppRecord): Promise<string> {
  if (findListeningPid(record.platform, MAIN_INSPECTOR_PORT) !== record.electronPid) {
    throw new Error('Owned Cherry Studio instance does not own the main-process inspector')
  }

  const response = await fetch(`http://127.0.0.1:${MAIN_INSPECTOR_PORT}/json/list`, {
    signal: AbortSignal.timeout(5_000)
  })
  if (!response.ok) throw new Error(`Main-process inspector discovery failed with HTTP ${response.status}`)
  const targets = (await response.json()) as InspectorTarget[]
  const target = targets.find((candidate) => candidate.type === 'node' && candidate.webSocketDebuggerUrl)
  if (!target?.webSocketDebuggerUrl) throw new Error('Main-process inspector target is unavailable')

  const debuggerUrl = new URL(target.webSocketDebuggerUrl)
  if (
    debuggerUrl.protocol !== 'ws:' ||
    !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(debuggerUrl.hostname) ||
    debuggerUrl.port !== String(MAIN_INSPECTOR_PORT)
  ) {
    throw new Error('Main-process inspector target is not loopback-owned')
  }
  return debuggerUrl.toString()
}

/** Evaluates `expression` in the owned main process and returns its JSON value. */
export async function evaluateOwnedMainProcess<T>(record: AppRecord, expression: string): Promise<T> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression<T>(await ownedMainInspectorUrl(record), expression)
}

export async function captureCherryInAuthorizationUrl(
  record: AppRecord,
  authorize: () => Promise<void>
): Promise<string> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  const debuggerUrl = await ownedMainInspectorUrl(record)
  await evaluateCdpExpression(
    debuggerUrl,
    `(() => {
      const { shell } = process.mainModule.require('electron')
      const original = shell.openExternal
      const capture = { original, url: undefined }
      globalThis.__regressionCherryInAuth = capture
      shell.openExternal = async (url, ...args) => {
        const target = new URL(url)
        if (target.origin !== 'https://open.cherryin.ai' || target.pathname !== '/oauth2/auth') {
          return original.call(shell, url, ...args)
        }
        capture.url = target.href
        shell.openExternal = original
      }
    })()`
  )
  try {
    await authorize()
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const url = await evaluateCdpExpression<string | undefined>(
        debuggerUrl,
        'globalThis.__regressionCherryInAuth.url'
      )
      if (url) {
        const callback = new URL(CHERRYIN_CALLBACK)
        if (
          new URL(url).searchParams.get('redirect_uri') !== callback.href ||
          findListeningPid(record.platform, Number(callback.port)) !== record.electronPid
        ) {
          throw new Error('CherryIN OAuth callback does not target the owned Electron process')
        }
        return url
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error('Cherry Studio did not open the CherryIN authorization page')
  } finally {
    await evaluateCdpExpression(
      debuggerUrl,
      `(() => {
        const { shell } = process.mainModule.require('electron')
        shell.openExternal = globalThis.__regressionCherryInAuth.original
        delete globalThis.__regressionCherryInAuth
      })()`
    )
  }
}

export async function inspectOwnedAppEnvironment(record: AppRecord): Promise<{
  version: string
  locale: string
  timezone: string
}> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
    const { app } = process.mainModule.require('electron')
    return { version: app.getVersion(), locale: app.getLocale(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  })()`
  )
}

export async function isOwnedGlobalShortcutRegistered(record: AppRecord, accelerator: string): Promise<boolean> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `process.mainModule.require('electron').globalShortcut.isRegistered(${JSON.stringify(accelerator)})`
  )
}

export async function inspectOwnedWindowsByUrl(
  record: AppRecord,
  url: string
): Promise<
  {
    id: number
    visible: boolean
    focused: boolean
    minimized: boolean
    bounds: { x: number; y: number; width: number; height: number }
  }[]
> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `process.mainModule.require('electron').BrowserWindow.getAllWindows()
      .filter(window => window.webContents.getURL() === ${JSON.stringify(url)}).slice(0, 8)
      .map(window => ({ id: window.id, visible: window.isVisible(), focused: window.isFocused(),
        minimized: window.isMinimized(), bounds: window.getBounds() }))`
  )
}

export async function prepareOwnedMacNotifications(record: AppRecord): Promise<void> {
  if (record.platform !== 'macos') throw new Error('Native macOS notification preparation requires macOS')
  assertOwnedProcess(record, record.electronPid, 'electron')
  await evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(async () => { await process.mainModule.require('electron').Notification.getHistory(); return true })()`
  )
}

export async function prepareOwnedWindowsNotifications(record: AppRecord, paths: RunPaths): Promise<void> {
  if (record.platform !== 'windows' || record.mode !== 'branch')
    throw new Error('Notification shortcut preparation requires a Windows development run')
  assertOwnedProcess(record, record.electronPid, 'electron')
  const source = await evaluateCdpExpression<string>(
    await ownedMainInspectorUrl(record),
    `(async () => {
      const { Notification, shell } = process.mainModule.require('electron')
      const { readdirSync } = process.mainModule.require('node:fs')
      const { join, normalize } = process.mainModule.require('node:path')
      if (!Notification.isSupported()) throw new Error('Windows notifications are unsupported')
      const programs = join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
      const deadline = Date.now() + 10000
      do {
        for (const name of readdirSync(programs).filter(name => name.endsWith('.lnk'))) {
          const path = join(programs, name)
          try {
            const link = shell.readShortcutLink(path)
            if (normalize(link.target).toLowerCase() === normalize(process.execPath).toLowerCase() &&
                link.appUserModelId.endsWith('.Development') && link.appUserModelId.length <= 128 &&
                !/\\s/.test(link.appUserModelId) && link.toastActivatorClsid) return path
          } catch {}
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      } while (Date.now() < deadline)
      throw new Error('The SDK did not register a valid isolated notification shortcut')
    })()`
  )
  const programs = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)'
    ],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true }
  ).trim()
  registerWindowsNotificationShortcut(paths, source, programs)
}

export async function inspectOwnedNotificationHistory(record: AppRecord, text: string): Promise<string[]> {
  if (record.platform !== 'macos') throw new Error('Notification history inspection requires macOS')
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(async () => {
      const history = await process.mainModule.require('electron').Notification.getHistory()
      return history.filter(notification => notification.body.includes(${JSON.stringify(text)}))
        .map(notification => notification.id)
    })()`
  )
}

export async function requestOwnedAppQuit(record: AppRecord): Promise<void> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  await evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const { app } = process.mainModule.require('electron')
      const application = ${OWNED_APPLICATION_EXPRESSION}
      const activity = application.get('RuntimeActivityService')
      const deadline = Date.now() + 30000
      const quitWhenIdle = () => {
        if (!activity.hasActiveTasks()) app.quit()
        else if (Date.now() < deadline) setTimeout(quitWhenIdle, 100)
      }
      setImmediate(quitWhenIdle)
      return true
    })()`
  )
}

export async function hasOwnedAppActiveTasks(record: AppRecord): Promise<boolean> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const application = ${OWNED_APPLICATION_EXPRESSION}
      return application.get('RuntimeActivityService').hasActiveTasks()
    })()`
  )
}

/** One entry of the owned tray's current context menu; separators have a null label. */
export interface OwnedTrayMenuItem {
  label: string | null
  enabled: boolean
  submenu: OwnedTrayMenuItem[] | null
}

export interface ComputerUsePermissionProbe {
  /** Permission queries answered by the owned ComputerUseService since instrumentation began. */
  queries: number
  /** Permission IDs for each request received by the owned ComputerUseService since instrumentation began. */
  requests: string[][]
}

/**
 * Observes the owned ComputerUseService answering the settings page. `count` passes every call through
 * unchanged; `fail-query` rejects permission queries and `fail-request` rejects permission requests so
 * the page's failure contracts can be read without a native permission flow. The bridge never produces
 * a successful permission result; the page always talks to the service itself.
 */
export async function instrumentOwnedComputerUsePermissions(
  record: AppRecord,
  mode: 'count' | 'fail-query' | 'fail-request'
): Promise<void> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  await evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const application = ${OWNED_APPLICATION_EXPRESSION}
      const service = application.get('ComputerUseService')
      if (typeof service.getPermissionStatus !== 'function' || typeof service.requestPermissions !== 'function')
        throw new Error('Owned ComputerUseService does not expose the permission helpers')
      let state = globalThis.__regressionComputerUsePermissionProbe
      if (!state) {
        const capture = name => ({
          own: Object.prototype.hasOwnProperty.call(service, name),
          original: service[name]
        })
        state = globalThis.__regressionComputerUsePermissionProbe = {
          service,
          getPermissionStatus: capture('getPermissionStatus'),
          requestPermissions: capture('requestPermissions'),
          queries: 0,
          requests: []
        }
      }
      if (state.service !== service) throw new Error('Owned ComputerUseService changed while instrumented')
      const failQuery = ${JSON.stringify(mode)} === 'fail-query'
      const failRequest = ${JSON.stringify(mode)} === 'fail-request'
      service.getPermissionStatus = async function (...args) {
        state.queries += 1
        if (failQuery) throw new Error('Regression injected permission helper failure')
        return state.getPermissionStatus.original.apply(this, args)
      }
      service.requestPermissions = function (ids) {
        state.requests.push([...ids])
        if (failRequest) return Promise.reject(new Error('Regression injected permission helper failure'))
        return state.requestPermissions.original.call(this, ids)
      }
      return true
    })()`
  )
}

export async function readOwnedComputerUsePermissionProbe(record: AppRecord): Promise<ComputerUsePermissionProbe> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const state = globalThis.__regressionComputerUsePermissionProbe
      if (!state) throw new Error('Owned ComputerUseService permissions are not instrumented')
      return { queries: state.queries, requests: state.requests }
    })()`
  )
}

/** Puts the owned ComputerUseService's permission helpers back as they were before instrumentation. */
export async function restoreOwnedComputerUsePermissions(record: AppRecord): Promise<void> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  await evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const application = ${OWNED_APPLICATION_EXPRESSION}
      const state = globalThis.__regressionComputerUsePermissionProbe
      if (!state) return false
      if (state.service !== application.get('ComputerUseService'))
        throw new Error('Owned ComputerUseService changed while instrumented')
      const restore = name => {
        const captured = state[name]
        if (captured.own) state.service[name] = captured.original
        else delete state.service[name]
      }
      restore('getPermissionStatus')
      restore('requestPermissions')
      delete globalThis.__regressionComputerUsePermissionProbe
      return true
    })()`
  )
}

/** The owned tray's current context menu, or null while the profile keeps the tray icon off. */
export async function inspectOwnedTrayMenu(record: AppRecord): Promise<OwnedTrayMenuItem[] | null> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const service = ${OWNED_APPLICATION_EXPRESSION}.get('TrayService')
      const tray = service.tray
      const menu = service.contextMenu
      if (!tray || tray.isDestroyed() || !menu) return null
      const describe = items =>
        items.map(item => ({
          label: item.type === 'separator' ? null : String(item.label ?? ''),
          enabled: item.type !== 'separator' && item.enabled !== false,
          submenu: item.submenu ? describe(item.submenu.items) : null
        }))
      return describe(menu.items)
    })()`
  )
}

export async function assertOwnedAppIsolation(record: AppRecord, homeDirectory: string): Promise<void> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  const directories = await evaluateCdpExpression<Record<string, string | undefined>>(
    await ownedMainInspectorUrl(record),
    `(() => {
      const application = ${OWNED_APPLICATION_EXPRESSION}
      return {
        home: application.getPath('sys.home'), temp: application.getPath('sys.temp'),
        appData: application.getPath('sys.appdata'),
        claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME
      }
    })()`
  )
  const required = ['home', 'temp', 'claude', 'codex']
  if (record.platform === 'windows') required.push('appData')
  for (const key of required) {
    const directory = directories[key]
    if (!directory || !isPathInside(homeDirectory, directory)) {
      throw new Error(`Regression ${key} directory is outside the isolated profile; restart the regression app`)
    }
  }
}

export async function setOwnedMainWindowFocus(record: AppRecord, focused: boolean): Promise<{ focused: boolean }> {
  assertOwnedProcess(record, record.electronPid, 'electron')
  return evaluateCdpExpression(
    await ownedMainInspectorUrl(record),
    `(() => {
      const { app, BrowserWindow } = process.mainModule.require('electron')
      const window = BrowserWindow.getAllWindows().find(candidate => {
        try {
          return new URL(candidate.webContents.getURL()).pathname.endsWith(${JSON.stringify(MAIN_WINDOW_PATH)})
        } catch {
          return false
        }
      })
      if (!window) throw new Error('Owned main window is unavailable')
      if (${JSON.stringify(focused)}) {
        if (${JSON.stringify(record.platform)} === 'macos') {
          app.show()
          app.focus({ steal: true })
        }
        window.show()
        window.focus()
        window.webContents.focus()
      } else {
        window.blur()
      }
      return { focused: window.isFocused() }
    })()`
  )
}

export async function prepareWindowsCdpConnection(record: AppRecord): Promise<void> {
  if (record.platform !== 'windows') return
  if (!isAlive(record.electronPid)) throw new Error('Owned Cherry Studio instance is not running')
  assertOwnedProcess(record, record.electronPid, 'electron')
  const debuggerUrl = await ownedMainInspectorUrl(record)
  const destroyed = await evaluateCdpExpression<number>(
    debuggerUrl,
    `(() => {
      const electron = process.mainModule?.require?.('electron')
      if (!electron?.BrowserWindow) throw new Error('Electron BrowserWindow is unavailable')
      const mainWindowPath = ${JSON.stringify(MAIN_WINDOW_PATH)}
      let destroyed = 0
      for (const window of electron.BrowserWindow.getAllWindows()) {
        let pathname = ''
        try {
          pathname = new URL(window.webContents.getURL()).pathname.toLowerCase()
        } catch {}
        if (!pathname.endsWith(mainWindowPath)) {
          window.destroy()
          destroyed += 1
        }
      }
      return destroyed
    })()`
  )
  if (!Number.isInteger(destroyed) || destroyed < 0) {
    throw new Error('Windows CDP preparation returned an invalid result')
  }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const targets = await readCdpTargets()
    const hasNonMainTarget = targets.some((target) => {
      try {
        return target.type === 'page' && !new URL(target.url).pathname.toLowerCase().endsWith(MAIN_WINDOW_PATH)
      } catch {
        return target.type === 'page'
      }
    })
    if (!hasNonMainTarget) return
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  }
  throw new Error('Non-main Windows CDP targets did not close')
}
