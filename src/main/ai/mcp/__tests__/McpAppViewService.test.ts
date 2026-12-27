import { EventEmitter } from 'node:events'

import { ipcMain, nativeTheme } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { ThemeService } from '@main/services/ThemeService'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { mcpAppGuestMessage, mcpAppHostMessage } from '@shared/types/mcpApp'

const mocks = vi.hoisted(() => ({
  owner: undefined as unknown,
  send: vi.fn(),
  setAppTheme: undefined as unknown as (theme: ThemeMode) => void
}))

vi.mock('@application', () => ({
  application: {
    getPath: () => '/mock/mcpAppGuest.js',
    get: (name: string) => {
      if (name === 'WindowManager') return { getWindow: () => ({ webContents: mocks.owner }) }
      if (name === 'McpRuntimeService') {
        return {
          runDesktopRequest: (_window: string, _id: string, run: (signal: AbortSignal) => unknown) =>
            run(new AbortController().signal)
        }
      }
      if (name === 'IpcApiService') return { send: mocks.send, broadcast: () => {} }
      if (name === 'PreferenceService') {
        return {
          get: () => 'system',
          subscribeChange: (_key: string, listener: typeof mocks.setAppTheme) => {
            mocks.setAppTheme = listener
            return () => {}
          }
        }
      }
      throw new Error(`unexpected service: ${name}`)
    }
  }
}))
vi.mock('@data/services/AssistantService', () => ({ assistantDataService: { onChanged: () => () => {} } }))
vi.mock('@data/services/McpServerService', () => ({ mcpServerService: { onChanged: () => () => {} } }))
vi.mock('@data/services/TopicService', () => ({ topicService: { onChanged: () => () => {} } }))
vi.mock('@main/i18n', () => ({ getAppLanguage: () => 'en-US' }))
vi.mock('../mcpAppNetwork', () => ({ installMcpAppNetworkPolicy: async () => () => {} }))
vi.mock('../mcpAppLaunch', () => ({
  loadMcpApp: async () => ({
    assistantId: 'assistant',
    topicId: 'topic',
    serverId: 'server',
    verifySource: () => {},
    resource: { html: '<p>Board</p>', origins: [], csp: '' },
    args: {},
    result: { content: [] }
  })
}))

import { MCP_APP_PARTITION_PREFIX, MCP_APP_SHELL_URL } from '../mcpAppResource'
import { McpAppViewService } from '../McpAppViewService'

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> }

class Contents extends EventEmitter {
  received: Message[] = []
  isDestroyed = () => false
  setWindowOpenHandler = () => {}
  setWebRTCIPHandlingPolicy = () => {}
  close = () => {}
  send = (channel: string, message: Message) => {
    if (channel === mcpAppHostMessage) this.received.push(message)
  }
  constructor(readonly session?: Electron.Session) {
    super()
  }
}

function setTheme(theme: 'light' | 'dark') {
  Object.assign(nativeTheme, { shouldUseDarkColors: theme === 'dark' })
  for (const [event, listener] of vi.mocked(nativeTheme.on).mock.calls) {
    if (event === 'updated') listener()
  }
}

async function openApp(service: McpAppViewService, id: string) {
  const { session } = await import('electron')
  const owner = new Contents()
  mocks.owner = owner
  await service.open('window', { requestId: id } as Parameters<McpAppViewService['open']>[1])
  const partition = `${MCP_APP_PARTITION_PREFIX}${id}`
  const guest = new Contents(session.fromPartition(partition))
  service['authorizeAttachment'](owner as unknown as Electron.WebContents, {}, { partition, src: MCP_APP_SHELL_URL })
  owner.emit('did-attach-webview', {}, guest)
  const listener = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === mcpAppGuestMessage)![1]
  const post = (message: object) =>
    listener(
      { sender: guest, senderFrame: { url: MCP_APP_SHELL_URL, parent: null } } as unknown as Electron.IpcMainEvent,
      JSON.stringify({ jsonrpc: '2.0', ...message })
    )
  return {
    async initialize() {
      post({
        id: 1,
        method: 'ui/initialize',
        params: { protocolVersion: '2026-01-26', appInfo: { name: 'app', version: '1' }, appCapabilities: {} }
      })
      await vi.waitFor(() => expect(guest.received.some((message) => message.id === 1)).toBe(true))
      return guest.received.find((message) => message.id === 1)?.result?.hostContext as { theme: string }
    },
    async finish() {
      post({ method: 'ui/notifications/initialized', params: {} })
      await vi.waitFor(() =>
        expect(guest.received.some((message) => message.method === 'ui/notifications/tool-result')).toBe(true)
      )
    },
    themes: () =>
      guest.received
        .filter((message) => message.method === 'ui/notifications/host-context-changed')
        .map((message) => message.params)
  }
}

describe('McpAppViewService theme', () => {
  let service: McpAppViewService

  beforeEach(async () => {
    BaseService.resetInstances()
    vi.mocked(nativeTheme.on).mockClear()
    vi.mocked(ipcMain.on).mockClear()
    Object.assign(nativeTheme, { shouldUseDarkColors: false })
    service = new McpAppViewService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    Object.assign(nativeTheme, { shouldUseDarkColors: false })
  })

  it('tells every open app when the theme changes', async () => {
    const first = await openApp(service, 'first')
    expect(await first.initialize()).toMatchObject({ theme: 'light' })
    await first.finish()
    const second = await openApp(service, 'second')
    await second.initialize()
    await second.finish()

    setTheme('dark')
    await vi.waitFor(() => expect(first.themes()).toEqual([{ theme: 'dark' }]))
    expect(second.themes()).toEqual([{ theme: 'dark' }])

    setTheme('light')
    await vi.waitFor(() => expect(first.themes()).toEqual([{ theme: 'dark' }, { theme: 'light' }]))
  })

  it('holds a change made while an app starts until the app is initialized', async () => {
    const app = await openApp(service, 'starting')
    await app.initialize()

    setTheme('dark')
    await new Promise((resolve) => setTimeout(resolve))
    expect(app.themes()).toEqual([])

    await app.finish()
    expect(app.themes()).toEqual([{ theme: 'dark' }])
  })

  it.each([
    { os: 'light', chosen: ThemeMode.dark },
    { os: 'dark', chosen: ThemeMode.light }
  ])('follows the $chosen app theme on a $os system, then the system again', async ({ os, chosen }) => {
    // Electron resolves shouldUseDarkColors from themeSource first and the system second.
    let source = 'system'
    Object.defineProperty(nativeTheme, 'themeSource', {
      configurable: true,
      get: () => source,
      set: (value: string) => {
        source = value
        setTheme((value === 'system' ? os : value) as 'light' | 'dark')
      }
    })
    const themeService = new ThemeService()
    await themeService._doInit()
    try {
      const app = await openApp(service, 'open')
      expect(await app.initialize()).toMatchObject({ theme: os })
      await app.finish()

      mocks.setAppTheme(chosen)
      await vi.waitFor(() => expect(app.themes()).toEqual([{ theme: chosen }]))
      const later = await openApp(service, 'later')
      expect(await later.initialize()).toMatchObject({ theme: chosen })

      mocks.setAppTheme(ThemeMode.system)
      await vi.waitFor(() => expect(app.themes()).toEqual([{ theme: chosen }, { theme: os }]))
    } finally {
      await themeService._doStop()
      Object.defineProperty(nativeTheme, 'themeSource', { configurable: true, writable: true, value: 'system' })
    }
  })
})
