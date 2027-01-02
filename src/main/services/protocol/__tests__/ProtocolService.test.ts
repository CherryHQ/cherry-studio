import type { spawnSync as spawnSyncType } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const {
  appMock,
  execFileMock,
  execMock,
  loggerMock,
  handlersMock,
  ipcApiServiceMock,
  mainWindowServiceMock,
  mcpServerServiceMock,
  openRouteInMainWindowMock,
  openSettingsInMainWindowMock,
  profileMock,
  protocolHandlers,
  platformMock,
  windowManagerMock
} = vi.hoisted(() => {
  const protocolHandlers = new Map<string, { executable?: string; args?: string[] }>()
  const profileMock = {
    root: undefined as string | undefined,
    startupWindow: undefined as { isMinimized(): boolean; restore(): void; focus(): void; show(): void } | undefined
  }
  const execMock = vi.fn((_cmd: string, cb?: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
    cb?.(null, { stdout: '', stderr: '' })
  })
  const execFileMock = vi.fn(
    (_file: string, _args: string[], cb?: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
      cb?.(null, { stdout: '', stderr: '' })
    }
  )
  const appMock = {
    on: vi.fn(),
    removeListener: vi.fn(),
    setAsDefaultProtocolClient: vi.fn((scheme: string, executable?: string, args?: string[]) => {
      protocolHandlers.set(scheme, { executable, args })
      return true
    })
  }
  const loggerMock = {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn()
  }
  const handlersMock = {
    parseMcpInstallProtocolUrl: vi.fn(),
    handleNavigateProtocolUrl: vi.fn(),
    handleProvidersProtocolUrl: vi.fn()
  }
  const ipcApiServiceMock = {
    broadcast: vi.fn()
  }
  const mainWindowServiceMock = {
    showMainWindow: vi.fn()
  }
  const mcpServerServiceMock = {
    createMany: vi.fn()
  }
  const openRouteInMainWindowMock = vi.fn()
  const openSettingsInMainWindowMock = vi.fn()
  const platformMock = {
    isMac: false,
    isLinux: false,
    isPortable: false,
    isWin: false
  }
  const windowManagerMock = {
    getWindowType: vi.fn(() => 'main'),
    getWindowsByType: vi.fn<() => unknown[]>(),
    getWindow: vi.fn<() => EventEmitter & { webContents: EventEmitter }>()
  }
  return {
    appMock,
    execFileMock,
    execMock,
    loggerMock,
    handlersMock,
    ipcApiServiceMock,
    mainWindowServiceMock,
    mcpServerServiceMock,
    openRouteInMainWindowMock,
    openSettingsInMainWindowMock,
    profileMock,
    protocolHandlers,
    platformMock,
    windowManagerMock
  }
})

vi.mock('node:child_process', () => ({
  exec: execMock,
  execFile: execFileMock
}))

vi.mock('electron', () => ({ app: appMock }))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: mcpServerServiceMock
}))

vi.mock('@application', () => ({
  application: {
    get startupPanel() {
      return profileMock.startupWindow
    },
    get: (name: string) => {
      if (name === 'IpcApiService') return ipcApiServiceMock
      if (name === 'MainWindowService') return mainWindowServiceMock
      if (name === 'WindowManager') return windowManagerMock
      throw new Error(`unexpected service: ${name}`)
    },
    getPath: (key: string, filename?: string) => (filename ? `/mock/${key}/${filename}` : `/mock/${key}`)
  }
}))

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {
    protected registerDisposable<T>(disposable: T): T {
      return disposable
    }
  }
  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    Phase: { Background: 'background' }
  }
})

vi.mock('@main/services/mainWindowNavigation', () => ({
  openRouteInMainWindow: openRouteInMainWindowMock,
  openSettingsInMainWindow: openSettingsInMainWindowMock
}))

vi.mock('@main/core/platform', () => platformMock)

vi.mock('@main/core/paths/constants', () => ({
  get DEV_PROFILE_ROOT() {
    return profileMock.root
  }
}))

vi.mock('../handlers/mcpInstall', () => ({
  parseMcpInstallProtocolUrl: handlersMock.parseMcpInstallProtocolUrl
}))

vi.mock('../handlers/navigate', () => ({
  handleNavigateProtocolUrl: handlersMock.handleNavigateProtocolUrl
}))

vi.mock('../handlers/providersImport', () => ({
  handleProvidersProtocolUrl: handlersMock.handleProvidersProtocolUrl
}))

import { ProtocolService } from '../ProtocolService'

describe('ProtocolService', () => {
  let service: ProtocolService
  let originalArgv: string[]
  let originalDefaultApp: boolean | undefined

  function setDefaultApp(value: boolean | undefined) {
    if (value === undefined) {
      Reflect.deleteProperty(process, 'defaultApp')
    } else {
      ;(process as NodeJS.Process & { defaultApp?: boolean }).defaultApp = value
    }
  }

  async function markProtocolHandlingReady() {
    await (service as any).onAllReady()
    service.onMainRendererReady('main-1')
  }

  beforeEach(() => {
    originalArgv = process.argv
    originalDefaultApp = (process as NodeJS.Process & { defaultApp?: boolean }).defaultApp
    vi.clearAllMocks()
    profileMock.root = undefined
    profileMock.startupWindow = undefined
    const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isFocused: () => false })
    windowManagerMock.getWindow.mockReturnValue(window)
    windowManagerMock.getWindowsByType.mockReturnValue([window])
    protocolHandlers.clear()
    platformMock.isLinux = false
    platformMock.isPortable = false
    platformMock.isWin = false
    service = new ProtocolService()
  })

  afterEach(() => {
    process.argv = originalArgv
    setDefaultApp(originalDefaultApp)
    vi.unstubAllEnvs()
  })

  it('registers the packaged protocol handler without dev arguments', async () => {
    setDefaultApp(false)
    process.argv = ['Cherry Studio.exe']

    await (service as any).onInit()

    expect(protocolHandlers.get('cherrystudio')).toEqual({ executable: undefined, args: undefined })
  })

  it('registers the stable launcher for packaged Windows portable builds', async () => {
    setDefaultApp(false)
    platformMock.isPortable = true
    platformMock.isWin = true
    vi.stubEnv('PORTABLE_EXECUTABLE_FILE', 'D:\\Apps\\Cherry Studio Portable.exe')

    await (service as any).onInit()

    expect(protocolHandlers.get('cherrystudio')).toEqual({
      executable: 'D:\\Apps\\Cherry Studio Portable.exe',
      args: []
    })
  })

  describe('AppImage desktop entry', () => {
    const appImage = '/home/alice/My Apps/Cherry Studio.AppImage'

    it('keeps the original AppImage as the URL handler across different mounts', async () => {
      platformMock.isLinux = true
      vi.stubEnv('APPIMAGE', appImage)
      using writeFile = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)
      const resolvePath = application.getPath.bind(application)
      using getPath = vi.spyOn(application, 'getPath')

      for (const mount of ['/tmp/.mount_CherryA/cherry-studio', '/tmp/.mount_CherryB/cherry-studio']) {
        getPath.mockImplementation((key, filename) => (key === 'app.exe_file' ? mount : resolvePath(key, filename)))
        await new ProtocolService()['onAllReady']()
      }

      expect(writeFile).toHaveBeenCalledTimes(2)
      for (const [target, content] of writeFile.mock.calls) {
        expect(target).toBe('/mock/feature.protocol.desktop_entries/cherrystudio-url-handler.desktop')
        const exec = String(content)
          .split('\n')
          .find((line) => line.startsWith('Exec='))
        expect(exec).toContain(appImage)
        expect(exec).not.toContain('/tmp/.mount_')
        expect(exec).toMatch(/ %U$/)
      }
    })

    it.each([
      { scenario: 'non-Linux host', linux: false, image: appImage },
      { scenario: 'isolated profile', linux: true, image: appImage, root: '/tmp/dev-profile' },
      { scenario: 'missing AppImage', linux: true, image: undefined },
      { scenario: 'relative path', linux: true, image: 'Cherry.AppImage' },
      { scenario: 'line feed', linux: true, image: '/home/alice/Cherry\nStudio.AppImage' },
      { scenario: 'carriage return', linux: true, image: '/home/alice/Cherry\rStudio.AppImage' }
    ])('skips desktop registration ($scenario)', async ({ linux, image, root }) => {
      platformMock.isLinux = linux
      profileMock.root = root
      vi.stubEnv('APPIMAGE', image)
      using writeFile = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)

      await service['onAllReady']()

      expect(writeFile).not.toHaveBeenCalled()
    })
  })

  it('registers the dev protocol handler with an absolute app entry', async () => {
    setDefaultApp(true)
    process.argv = ['electron.exe', '.']

    await (service as any).onInit()

    expect(protocolHandlers.get('cherrystudio')).toEqual({
      executable: process.execPath,
      args: [path.resolve(process.cwd(), '.')]
    })
  })

  it.each([false, true])(
    'preserves the installed protocol handler in an isolated profile (defaultApp=%s)',
    async (defaultApp) => {
      setDefaultApp(defaultApp)
      process.argv = ['electron', '.', 'cherrystudio://navigate/agents']
      profileMock.root = '/private/tmp/isolated-cherry-profile'
      const installedHandler = { executable: '/Applications/Cherry Studio.app', args: [] }
      protocolHandlers.set('cherrystudio', installedHandler)
      const navigations: string[] = []
      handlersMock.handleNavigateProtocolUrl.mockImplementation((url: URL) => navigations.push(url.href))

      await (service as any).onInit()
      await markProtocolHandlingReady()

      expect(protocolHandlers.get('cherrystudio')).toBe(installedHandler)
      expect(navigations).toEqual(['cherrystudio://navigate/agents'])
    }
  )

  it('broadcasts unknown protocol hosts to all windows', async () => {
    await markProtocolHandlingReady()

    ;(service as any).handleProtocolUrl('cherrystudio://unknown/path?foo=bar')

    expect(ipcApiServiceMock.broadcast).toHaveBeenCalledWith('navigation.protocol_data', {
      url: 'cherrystudio://unknown/path?foo=bar',
      params: { foo: 'bar' }
    })
  })

  it('brings the main window forward after Cherry Cloud sign-in without broadcasting the URL', async () => {
    await markProtocolHandlingReady()

    ;(service as any).handleProtocolUrl('cherrystudio://cherry-cloud/login-complete?handoff_code=leak')

    expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
    expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
  })

  it('drops unknown Cherry Cloud protocol paths', async () => {
    await markProtocolHandlingReady()

    ;(service as any).handleProtocolUrl('cherrystudio://cherry-cloud/callback?code=leak')

    expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
    expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
  })

  describe('protocol URL readiness', () => {
    function getOpenUrlHandler() {
      const call = appMock.on.mock.calls.find((call) => call[0] === 'open-url')
      if (!call) throw new Error('open-url listener not registered')
      return call[1] as (event: { preventDefault: () => void }, url: string) => void
    }

    it('queues a cold-start URL until services and the main renderer are ready and replays it only once', async () => {
      process.argv = ['electron', '.']
      await (service as any).onInit()
      const handler = getOpenUrlHandler()
      const event = { preventDefault: vi.fn() }

      handler(event, 'cherrystudio://mcp/install?servers=abc')

      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(handlersMock.parseMcpInstallProtocolUrl).not.toHaveBeenCalled()

      await (service as any).onAllReady()
      await (service as any).onAllReady()

      expect(handlersMock.parseMcpInstallProtocolUrl).not.toHaveBeenCalled()

      service.onMainRendererReady('main-1')
      service.onMainRendererReady('main-1')

      expect(handlersMock.parseMcpInstallProtocolUrl).toHaveBeenCalledTimes(1)
      expect(handlersMock.parseMcpInstallProtocolUrl.mock.calls[0][0].href).toBe(
        'cherrystudio://mcp/install?servers=abc'
      )
    })

    it('handles a hot-start URL immediately', async () => {
      await markProtocolHandlingReady()

      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')

      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(1)
      expect(handlersMock.handleNavigateProtocolUrl.mock.calls[0][0].href).toBe('cherrystudio://navigate/agents')
    })

    it('keeps MCP install payloads in Main until installation succeeds', async () => {
      const servers = [
        {
          name: 'remote-server',
          baseUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer token' },
          installSource: 'protocol',
          isActive: false,
          isTrusted: false,
          installedAt: 1
        }
      ]
      handlersMock.parseMcpInstallProtocolUrl.mockReturnValueOnce(servers)
      await markProtocolHandlingReady()

      ;(service as any).handleProtocolUrl('cherrystudio://mcp/install?servers=secret')

      const path = openRouteInMainWindowMock.mock.calls[0][0] as string
      expect(path).toMatch(/^\/app\/marketplace\/mcp\?protocolInstallRequestId=[0-9a-f-]+$/)
      expect(path).not.toContain('Bearer')
      const [request] = service.listPendingMcpInstallRequests('main-1')
      expect(request).toEqual({ requestId: expect.any(String), servers })
      expect(service.listPendingMcpInstallRequests('main-1')).toEqual([request])

      const createdServers = [{ ...servers[0], id: 'created-server' }]
      mcpServerServiceMock.createMany.mockReturnValueOnce(createdServers)
      expect(service.installPendingMcpInstallRequest('main-1', request.requestId)).toEqual(createdServers)
      expect(mcpServerServiceMock.createMany).toHaveBeenCalledWith(servers)
      expect(service.listPendingMcpInstallRequests('main-1')).toEqual([])
    })

    it('retains a failed MCP install request until it is cancelled', async () => {
      const servers = [
        {
          name: 'local-server',
          command: 'node',
          installSource: 'protocol',
          isActive: false,
          isTrusted: false,
          installedAt: 1
        }
      ]
      handlersMock.parseMcpInstallProtocolUrl.mockReturnValueOnce(servers)
      mcpServerServiceMock.createMany.mockImplementationOnce(() => {
        throw new Error('duplicate server')
      })
      await markProtocolHandlingReady()
      ;(service as any).handleProtocolUrl('cherrystudio://mcp/install?servers=duplicate')
      const [request] = service.listPendingMcpInstallRequests('main-1')

      expect(() => service.installPendingMcpInstallRequest('main-1', request.requestId)).toThrow('duplicate server')
      expect(service.listPendingMcpInstallRequests('main-1')).toEqual([request])

      service.cancelPendingMcpInstallRequest('main-1', request.requestId)
      expect(service.listPendingMcpInstallRequests('main-1')).toEqual([])
    })

    it('queues URLs again while the main renderer reloads or recovers from a crash', async () => {
      await (service as any).onInit()
      const listeners = windowManagerMock.getWindow().webContents
      await markProtocolHandlingReady()

      listeners.emit('did-start-loading')
      listeners.emit('did-start-navigation', {}, 'https://child.test/', false, false)
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledOnce()
      handlersMock.handleNavigateProtocolUrl.mockClear()
      listeners.emit('did-start-navigation', {}, 'http://localhost:5173/#route', true, true)
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledOnce()
      handlersMock.handleNavigateProtocolUrl.mockClear()
      listeners.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true)
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')
      expect(handlersMock.handleNavigateProtocolUrl).not.toHaveBeenCalled()

      service.onMainRendererReady('main-1')
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(1)

      listeners.emit('render-process-gone')
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/knowledge')
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(1)

      service.onMainRendererReady('main-1')
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(2)
    })

    it('replays queued URLs in order and continues after an invalid URL', async () => {
      const handledUrls: string[] = []
      handlersMock.parseMcpInstallProtocolUrl.mockImplementation((url: URL) => {
        handledUrls.push(url.href)
        return null
      })
      handlersMock.handleNavigateProtocolUrl.mockImplementation((url: URL) => handledUrls.push(url.href))

      ;(service as any).handleProtocolUrl('cherrystudio://mcp/install?servers=first')
      ;(service as any).handleProtocolUrl('not a url')
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')

      await (service as any).onAllReady()

      expect(handledUrls).toEqual([])

      service.onMainRendererReady('main-1')

      expect(handledUrls).toEqual(['cherrystudio://mcp/install?servers=first', 'cherrystudio://navigate/agents'])
    })

    it('waits for services when the main renderer becomes ready first', async () => {
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')

      service.onMainRendererReady('main-1')
      expect(handlersMock.handleNavigateProtocolUrl).not.toHaveBeenCalled()

      await (service as any).onAllReady()

      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(1)
    })

    it('ignores readiness notifications from non-main windows', async () => {
      windowManagerMock.getWindowType.mockReturnValueOnce('subWindow')
      await (service as any).onAllReady()
      ;(service as any).handleProtocolUrl('cherrystudio://navigate/agents')

      service.onMainRendererReady('subwindow-1')

      expect(handlersMock.handleNavigateProtocolUrl).not.toHaveBeenCalled()
    })
  })

  describe('application activation', () => {
    function getSecondInstanceHandler() {
      const call = appMock.on.mock.calls.find((call) => call[0] === 'second-instance')
      if (!call) throw new Error('second-instance listener not registered')
      return call[1] as (event: unknown, argv: string[]) => void
    }

    it('dispatches navigation to create a missing Main while renderer broadcasts wait for its listener', async () => {
      await (service as any).onInit()
      await markProtocolHandlingReady()
      windowManagerMock.getWindow().emit('closed')
      windowManagerMock.getWindowsByType.mockReturnValue([])
      const secondInstance = getSecondInstanceHandler()
      secondInstance({}, ['cherrystudio://custom/notify'])
      secondInstance({}, ['cherrystudio://navigate/agents'])

      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledWith(new URL('cherrystudio://navigate/agents'))
      expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
      service.onMainRendererReady('main-2')
      expect(ipcApiServiceMock.broadcast).toHaveBeenCalledWith('navigation.protocol_data', {
        url: 'cherrystudio://custom/notify',
        params: {}
      })
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledTimes(1)
    })

    it('dispatches the URL when argv carries a cherrystudio:// deep link', async () => {
      await (service as any).onInit()
      await markProtocolHandlingReady()
      const handler = getSecondInstanceHandler()

      handler({}, ['/path/to/electron', '.', 'cherrystudio://navigate/agents'])

      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
      expect(handlersMock.handleNavigateProtocolUrl).toHaveBeenCalledWith(new URL('cherrystudio://navigate/agents'))
      expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
    })

    it('discards retired OAuth callbacks without broadcasting their authorization codes', async () => {
      await (service as any).onInit()
      await markProtocolHandlingReady()
      const handler = getSecondInstanceHandler()

      handler({}, ['/path/to/electron', '.', 'cherrystudio://oauth/callback?code=private-code&state=old-state'])

      expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
    })

    it('restores the upgrade window on relaunch while the services are starting', async () => {
      await (service as any).onInit()
      let minimized = true
      let focused = false
      profileMock.startupWindow = {
        isMinimized: () => minimized,
        restore: () => {
          minimized = false
        },
        show: () => {},
        focus: () => {
          focused = true
        }
      }

      getSecondInstanceHandler()({}, [])
      expect(minimized).toBe(false)
      expect(focused).toBe(true)
      await (service as any).onAllReady()
      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
    })

    it('opens the main window on readiness if a tray launch dismissed the upgrade panel after relaunch', async () => {
      await (service as any).onInit()
      let focused = false
      profileMock.startupWindow = {
        isMinimized: () => false,
        restore: () => {},
        show: () => {},
        focus: () => {
          focused = true
        }
      }

      getSecondInstanceHandler()({}, [])
      expect(focused).toBe(true)
      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()

      // Tray launch dismisses the completed upgrade panel in WhenReady before onAllReady runs.
      profileMock.startupWindow = undefined
      await (service as any).onAllReady()
      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
    })

    it('queues a plain relaunch until the main window is ready on a hidden startup', async () => {
      await (service as any).onInit()
      getSecondInstanceHandler()({}, [])
      getSecondInstanceHandler()({}, [])
      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
      await (service as any).onAllReady()
      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
    })

    it('honors a native macOS reopen during a tray upgrade once at readiness and again after startup', async () => {
      await (service as any).onInit()
      const activate = appMock.on.mock.calls.find(([event]) => event === 'activate')?.[1]
      expect(activate).toBeTypeOf('function')
      activate({}, false)
      getSecondInstanceHandler()({}, [])
      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
      await (service as any).onAllReady()
      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
      activate({}, false)
      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(2)
    })

    it('surfaces the main window when argv has no protocol URL', async () => {
      await (service as any).onInit()
      await (service as any).onAllReady()
      const handler = getSecondInstanceHandler()

      handler({}, ['/path/to/electron', '.'])

      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
      expect(ipcApiServiceMock.broadcast).not.toHaveBeenCalled()
    })

    it('keeps focus on a focused Quick Assistant instead of showing Main', async () => {
      await (service as any).onInit()
      await (service as any).onAllReady()
      const quickAssistant = { isFocused: () => true }
      windowManagerMock.getWindowsByType.mockReturnValue([quickAssistant])
      const activate = appMock.on.mock.calls.find(([event]) => event === 'activate')?.[1]
      expect(activate).toBeTypeOf('function')

      activate({}, false)

      expect(mainWindowServiceMock.showMainWindow).not.toHaveBeenCalled()
    })

    it('shows Main when Quick Assistant is not focused', async () => {
      await (service as any).onInit()
      await (service as any).onAllReady()
      const quickAssistant = { isFocused: () => false }
      windowManagerMock.getWindowsByType.mockReturnValue([quickAssistant])
      const activate = appMock.on.mock.calls.find(([event]) => event === 'activate')?.[1]
      expect(activate).toBeTypeOf('function')

      activate({}, false)

      expect(mainWindowServiceMock.showMainWindow).toHaveBeenCalledTimes(1)
    })
  })

  it('handles malformed protocol URLs without throwing', async () => {
    await markProtocolHandlingReady()

    expect(() => (service as any).handleProtocolUrl('not a url')).not.toThrow()
  })

  it('quotes Linux AppImage Exec paths per freedesktop Desktop Entry spec and runs update-desktop-database without a shell', async () => {
    platformMock.isLinux = true
    const appImagePath = '/home/user/My Apps/Cherry "Studio" 100% $HOME `test`\\path.AppImage'
    using writeFileMock = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)
    vi.stubEnv('APPIMAGE', appImagePath)

    await (service as any).onAllReady()

    expect(writeFileMock).toHaveBeenCalledTimes(1)
    const desktopContent = String(writeFileMock.mock.calls[0][1])
    const exec = desktopContent
      .split('\n')
      .find((line) => line.startsWith('Exec='))
      ?.slice(5)
    expect(exec).toBe(
      '"/home/user/My Apps/Cherry \\\\"Studio\\\\" 100%% \\\\$HOME \\\\`test\\\\`\\\\\\\\path.AppImage" %U'
    )
    // Parse the desktop entry string layer first, then the quoted command argument.
    expect(exec).toMatch(/^(?:[^\\]|\\[\\snrt])*$/)
    const command = exec?.replaceAll('\\\\', '\\')
    const argument = command?.match(/^"((?:\\.|[^"\\])*)" %U$/)?.[1]
    expect(argument?.replace(/\\([\\"`$])/g, '$1').replaceAll('%%', '%')).toBe(appImagePath)
    expect(execFileMock).toHaveBeenCalledWith(
      'update-desktop-database',
      ['/mock/feature.protocol.desktop_entries'],
      expect.any(Function)
    )
    expect(execMock).not.toHaveBeenCalled()
  })
  it('round-trips a generated desktop entry through GLib on Linux', async (context) => {
    platformMock.isLinux = true
    const appImagePath = '/tmp/Cherry "Studio" 100% $HOME `test`\\path.AppImage'
    using writeFileMock = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)
    vi.stubEnv('APPIMAGE', appImagePath)

    await (service as any).onAllReady()

    // GLib reads the desktop key-file value before parsing the command argv.
    // The optional native check runs without launching the executable.
    const { spawnSync } = await vi.importActual<{ spawnSync: typeof spawnSyncType }>('node:child_process')
    const parsed = spawnSync(
      'python3',
      [
        '-c',
        `
import ctypes as c, json, sys
try:
    glib = c.CDLL("libglib-2.0.so.0")
except OSError:
    sys.exit(77)
P, S, I = c.c_void_p, c.c_char_p, c.c_int
glib.g_key_file_new.restype = P
glib.g_key_file_load_from_data.argtypes = [P, S, c.c_size_t, I, c.POINTER(P)]
glib.g_key_file_get_string.argtypes = [P, S, S, c.POINTER(P)]
glib.g_key_file_get_string.restype = S
glib.g_shell_parse_argv.argtypes = [S, c.POINTER(I), c.POINTER(c.POINTER(S)), c.POINTER(P)]
data = sys.stdin.buffer.read()
error = P()
key = glib.g_key_file_new()
assert glib.g_key_file_load_from_data(key, data, len(data), 0, c.byref(error)) and not error.value
command = glib.g_key_file_get_string(key, b"Desktop Entry", b"Exec", c.byref(error))
assert command and not error.value
argc, argv = I(), c.POINTER(S)()
assert glib.g_shell_parse_argv(command, c.byref(argc), c.byref(argv), c.byref(error)) and not error.value
print(json.dumps([argv[i].decode("utf-8") for i in range(argc.value)]))
`
      ],
      { input: String(writeFileMock.mock.calls[0][1]), encoding: 'utf8' }
    )
    if ((parsed.error && 'code' in parsed.error && parsed.error.code === 'ENOENT') || parsed.status === 77) {
      context.skip('Python or GLib is unavailable')
    }
    expect(parsed.status, parsed.stderr).toBe(0)
    expect(JSON.parse(parsed.stdout)).toEqual([appImagePath.replaceAll('%', '%%'), '%U'])
  })
})
