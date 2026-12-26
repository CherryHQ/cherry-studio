import type * as ChildProcess from 'node:child_process'
import { basename, join, normalize } from 'node:path'
import { createContext as createVmContext, runInContext } from 'node:vm'

import { afterEach, vi } from 'vitest'

import {
  assertOwnedAppIsolation,
  hasOwnedAppActiveTasks,
  inspectOwnedNotificationHistory,
  inspectOwnedWindowsByUrl,
  isOwnedGlobalShortcutRegistered,
  prepareOwnedWindowsNotifications,
  requestOwnedAppQuit,
  setOwnedMainWindowFocus
} from '../debugBridge'
import type { AppRecord } from '../lifecycle'
import { getRunPaths } from '../paths'

const { evaluateCdpExpressionMock, execFileSyncMock, registerShortcutMock } = vi.hoisted(() => ({
  evaluateCdpExpressionMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  registerShortcutMock: vi.fn()
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFileSync: execFileSyncMock
}))
vi.mock('../cdpClient', () => ({ evaluateCdpExpression: evaluateCdpExpressionMock }))
vi.mock('../windowsNotificationShortcut', () => ({ registerWindowsNotificationShortcut: registerShortcutMock }))

afterEach(() => {
  evaluateCdpExpressionMock.mockReset()
  execFileSyncMock.mockReset()
  registerShortcutMock.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function ownedApp(platform: 'macos' | 'windows', listenerPid = 42_001): AppRecord {
  const targetRoot = platform === 'macos' ? '/tmp/target-app' : 'D:\\target-app'
  const record: AppRecord = {
    schemaVersion: 1,
    ownership: 'regression-driver',
    policy: 'ephemeral',
    mode: 'branch',
    platform,
    profile: 'authenticated',
    runKey: 'test-run',
    targetRoot,
    command: 'pnpm',
    args: ['debug'],
    cwd: targetRoot,
    runnerPid: 42_000,
    electronPid: 42_001,
    cdpPort: 9222,
    targetUrl: 'http://127.0.0.1:9222',
    logPath: `${targetRoot}/electron.log`,
    startedAt: '2026-08-22T00:00:00.000Z',
    restartCount: 0
  }
  vi.spyOn(process, 'kill').mockReturnValue(true)
  execFileSyncMock.mockImplementation((file: string, args: string[]) => {
    const script = String(args.at(-1))
    if (file === 'lsof') return String(args.includes('-iTCP:9222') ? record.electronPid : listenerPid)
    if (script.includes('Get-NetTCPConnection'))
      return String(script.includes('9222') ? record.electronPid : listenerPid)
    if (file === 'ps' || script.includes('CommandLine'))
      return `${targetRoot}/node_modules/electron/Electron ${targetRoot}`
    throw new Error(`Unexpected command: ${file}`)
  })
  return record
}

function mainInspector() {
  const context = createVmContext({ URL, process: { mainModule: { require: () => ({}) } } })
  evaluateCdpExpressionMock.mockImplementation(async (_url: string, expression: string) =>
    runInContext(expression, context)
  )
  vi.stubGlobal('fetch', async () =>
    Response.json([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/main-process' }])
  )
  return { context }
}

describe('owned application debug bridge', () => {
  it('registers only the SDK shortcut for the owned development executable', async () => {
    const record = ownedApp('windows')
    const paths = getRunPaths('/tmp/cherry-notification-bridge')
    const appData = join(paths.root, 'profiles', 'authenticated', 'home', 'AppData', 'Roaming')
    const executable = 'D:\\target-app\\node_modules\\electron.exe'
    const nativeCommand = execFileSyncMock.getMockImplementation()!
    execFileSyncMock.mockImplementation((file, args) =>
      String(args.at(-1)).includes('GetFolderPath') ? 'D:\\Programs\n' : nativeCommand(file, args)
    )
    const context = createVmContext({
      process: {
        execPath: executable,
        env: { APPDATA: appData },
        mainModule: {
          require(name: string) {
            if (name === 'node:path') return { join, normalize }
            if (name === 'node:fs') return { readdirSync: () => ['foreign.lnk', 'packaged.lnk', 'owned.lnk'] }
            return {
              Notification: { isSupported: () => true },
              shell: {
                readShortcutLink(path: string) {
                  return {
                    target: basename(path) === 'foreign.lnk' ? 'D:\\other.exe' : executable,
                    appUserModelId:
                      basename(path) === 'packaged.lnk'
                        ? 'com.cherryai.cherrystudio.cn'
                        : 'com.cherryai.cherrystudio.cn.Development',
                    toastActivatorClsid: '{CB9A879E-C6D7-4A6D-AD9A-E660721BB679}'
                  }
                }
              }
            }
          }
        }
      }
    })
    evaluateCdpExpressionMock.mockImplementation(async (_url, expression) => runInContext(expression, context))
    vi.stubGlobal('fetch', async () =>
      Response.json([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/main-process' }])
    )

    await prepareOwnedWindowsNotifications(record, paths)

    expect(registerShortcutMock).toHaveBeenCalledWith(
      paths,
      join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'owned.lnk'),
      'D:\\Programs'
    )
  })

  it('returns only notification identifiers matching the case without exposing other notification content', async () => {
    const record = ownedApp('macos')
    const { context } = mainInspector()
    context.process.mainModule.require = () => ({
      Notification: {
        getHistory: async () => [
          { id: 'owned-match', body: 'Unique completed answer' },
          { id: 'other', body: 'Unrelated private notification content' }
        ]
      }
    })

    expect(await inspectOwnedNotificationHistory(record, 'Unique completed answer')).toEqual(['owned-match'])
  })

  it('rejects unsupported notification history instead of reporting an empty Windows history', async () => {
    await expect(inspectOwnedNotificationHistory(ownedApp('windows'), 'Unique completed answer')).rejects.toThrow(
      'Notification history inspection requires macOS'
    )
  })

  it.each([
    ['windows', false],
    ['windows', true],
    ['macos', false],
    ['macos', true]
  ] as const)(
    'sets %s main-window focus to %s when another owned window is listed first',
    async (platform, focused) => {
      const record = ownedApp(platform)
      mainInspector()
      let mainFocused = !focused
      let applicationActive = platform === 'windows'
      const window = (pathname: string, setFocus: (value: boolean) => void, isFocused: () => boolean) => ({
        webContents: { getURL: () => `http://localhost:5173${pathname}`, focus: () => {} },
        show: () => {},
        focus: () => setFocus(applicationActive),
        blur: () => setFocus(false),
        isFocused
      })
      const main = window(
        '/windows/main/index.html',
        (value) => (mainFocused = value),
        () => mainFocused
      )
      const secondary = window(
        '/windows/selection/index.html',
        () => {},
        () => true
      )
      const context = createVmContext({
        URL,
        process: {
          mainModule: {
            require: () => ({
              app: {
                show: () => {},
                focus: () => {
                  applicationActive = true
                }
              },
              BrowserWindow: {
                getAllWindows: () => [{ webContents: { getURL: () => '' } }, secondary, main]
              }
            })
          }
        }
      })
      evaluateCdpExpressionMock.mockImplementation(async (_url: string, expression: string) =>
        runInContext(expression, context)
      )
      expect(await setOwnedMainWindowFocus(record, focused)).toEqual({ focused })
      expect(mainFocused).toBe(focused)
    }
  )

  it.each(['macos', 'windows'] as const)(
    'accepts profile-owned %s paths before connecting the UI',
    async (platform) => {
      const record = ownedApp(platform)
      mainInspector()
      const homeDirectory = join(process.cwd(), 'isolated-profile', 'home')
      evaluateCdpExpressionMock.mockResolvedValue({
        home: homeDirectory,
        temp: join(homeDirectory, 'temp'),
        appData: join(homeDirectory, 'AppData'),
        claude: join(homeDirectory, '.claude'),
        codex: join(homeDirectory, '.codex')
      })
      await expect(assertOwnedAppIsolation(record, homeDirectory)).resolves.toBeUndefined()
    }
  )

  it.each(['home', 'temp', 'appData', 'claude', 'codex'])(
    'rejects a reused instance whose %s path still points outside the test profile',
    async (key) => {
      const record = ownedApp('windows')
      mainInspector()
      const homeDirectory = join(process.cwd(), 'isolated-profile', 'home')
      evaluateCdpExpressionMock.mockResolvedValue({
        ...Object.fromEntries(['home', 'temp', 'appData', 'claude', 'codex'].map((key) => [key, homeDirectory])),
        [key]: join(process.cwd(), 'personal-home')
      })
      await expect(assertOwnedAppIsolation(record, homeDirectory)).rejects.toThrow(`Regression ${key} directory`)
    }
  )

  it.each([
    [
      'window inspection',
      (record: AppRecord) => inspectOwnedWindowsByUrl(record, 'file:///windows/selection/toolbar/index.html')
    ],
    [
      'shortcut inspection',
      (record: AppRecord) => isOwnedGlobalShortcutRegistered(record, 'CommandOrControl+Alt+Shift+K')
    ]
  ] as const)('rejects %s through a main-process inspector owned by another process', async (_name, inspect) => {
    const record = ownedApp('macos', 99_999)
    await expect(inspect(record)).rejects.toThrow('does not own the main-process inspector')
    expect(evaluateCdpExpressionMock).not.toHaveBeenCalled()
  })

  it.each(['macos', 'windows'] as const)(
    'rejects shortcut and window inspection after the %s PID loses ownership',
    async (platform) => {
      const record = ownedApp(platform)
      execFileSyncMock.mockReturnValue('unrelated-application')
      await expect(isOwnedGlobalShortcutRegistered(record, 'CommandOrControl+Alt+Shift+K')).rejects.toThrow(
        'command no longer matches the owned run'
      )
      await expect(inspectOwnedWindowsByUrl(record, 'file:///windows/selection/toolbar/index.html')).rejects.toThrow(
        'command no longer matches the owned run'
      )
      expect(evaluateCdpExpressionMock).not.toHaveBeenCalled()
    }
  )

  it.each(['ws://example.com:9229/node', 'ws://127.0.0.1:9333/node', 'wss://127.0.0.1:9229/node'])(
    'rejects shortcut and window inspection through an unowned discovery target %s',
    async (webSocketDebuggerUrl) => {
      const record = ownedApp('macos')
      vi.stubGlobal('fetch', async () => Response.json([{ type: 'node', webSocketDebuggerUrl }]))
      await expect(isOwnedGlobalShortcutRegistered(record, 'CommandOrControl+Alt+Shift+K')).rejects.toThrow(
        'not loopback-owned'
      )
      await expect(inspectOwnedWindowsByUrl(record, 'file:///windows/selection/toolbar/index.html')).rejects.toThrow(
        'not loopback-owned'
      )
      expect(evaluateCdpExpressionMock).not.toHaveBeenCalled()
    }
  )

  function productionApplication(
    paths: Record<string, string>,
    getService: (name: string) => unknown
  ): Record<string, unknown> {
    return {
      get: getService,
      getOptional: getService,
      getExisting: getService,
      getPath: (key: string) => paths[key],
      isReady: () => true
    }
  }

  it('locates the Application singleton through its API when the production bundle mangles export names', async () => {
    const record = ownedApp('macos')
    const homeDirectory = join(process.cwd(), 'isolated-profile', 'home')
    const services = { RuntimeActivityService: { hasActiveTasks: () => true } }
    const application = productionApplication(
      {
        'sys.home': homeDirectory,
        'sys.temp': join(homeDirectory, 'temp'),
        'sys.appdata': join(homeDirectory, 'AppData')
      },
      (name) => services[name as keyof typeof services]
    )
    const exportsWithGetter: Record<string, unknown> = { __esModule: true }
    Object.defineProperty(exportsWithGetter, 't', { enumerable: true, get: () => application })
    const context = createVmContext({
      URL,
      process: {
        env: { CLAUDE_CONFIG_DIR: join(homeDirectory, '.claude'), CODEX_HOME: join(homeDirectory, '.codex') },
        mainModule: {
          require: (name: string) =>
            name === 'node:module'
              ? { _cache: { '/out/main/Application-minified.js': { exports: exportsWithGetter } } }
              : { app: { quit: () => {} } }
        }
      }
    })
    evaluateCdpExpressionMock.mockImplementation(async (_url: string, expression: string) =>
      runInContext(expression, context)
    )
    vi.stubGlobal('fetch', async () =>
      Response.json([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/main-process' }])
    )

    await expect(assertOwnedAppIsolation(record, homeDirectory)).resolves.toBeUndefined()
    await expect(hasOwnedAppActiveTasks(record)).resolves.toBe(true)
  })

  it('requests quit through a minified Application instance once active tasks finish', async () => {
    const record = ownedApp('windows')
    let activeTasks = true
    let quitCalled = false
    const application = productionApplication({}, (name) =>
      name === 'RuntimeActivityService' ? { hasActiveTasks: () => activeTasks } : undefined
    )
    const context = createVmContext({
      URL,
      Date,
      setTimeout,
      setImmediate,
      process: {
        mainModule: {
          require: (name: string) =>
            name === 'node:module'
              ? { _cache: { '/out/main/Application-minified.js': { exports: { a: application } } } }
              : {
                  app: {
                    quit: () => {
                      quitCalled = true
                    }
                  }
                }
        }
      }
    })
    evaluateCdpExpressionMock.mockImplementation(async (_url: string, expression: string) =>
      runInContext(expression, context)
    )
    vi.stubGlobal('fetch', async () =>
      Response.json([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/main-process' }])
    )
    setTimeout(() => {
      activeTasks = false
    }, 50)

    await requestOwnedAppQuit(record)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(quitCalled).toBe(true)
  })

  it('fails clearly when no cached module exposes the Application singleton', async () => {
    const record = ownedApp('macos')
    const context = createVmContext({
      URL,
      process: {
        mainModule: {
          require: (name: string) =>
            name === 'node:module'
              ? { _cache: { '/out/main/unrelated.js': { exports: { t: { unrelated: true } } } } }
              : {}
        }
      }
    })
    evaluateCdpExpressionMock.mockImplementation(async (_url: string, expression: string) =>
      runInContext(expression, context)
    )
    vi.stubGlobal('fetch', async () =>
      Response.json([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/main-process' }])
    )

    await expect(hasOwnedAppActiveTasks(record)).rejects.toThrow(
      'Cherry Studio application instance is unavailable in the main process'
    )
  })
})
