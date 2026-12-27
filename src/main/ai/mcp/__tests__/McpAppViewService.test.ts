import { EventEmitter } from 'node:events'

import { type McpUiHostContext, McpUiHostContextSchema } from '@modelcontextprotocol/ext-apps/app-bridge'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { ipcMain, nativeTheme } from 'electron'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { ThemeService } from '@main/services/ThemeService'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { mcpAppGuestMessage, mcpAppHostMessage } from '@shared/types/mcpApp'

const mocks = vi.hoisted(() => ({
  owner: undefined as unknown,
  prefersBorder: undefined as boolean | undefined
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    WindowManager: { getWindow: () => ({ webContents: mocks.owner }) },
    McpRuntimeService: {
      runDesktopRequest: (_window: string, _id: string, run: (signal: AbortSignal) => unknown) =>
        run(new AbortController().signal)
    },
    IpcApiService: { send: () => {}, broadcast: () => {} }
  } as Parameters<typeof mockApplicationFactory>[0])
})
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
    resource: { html: '<p>Board</p>', origins: [], csp: '', prefersBorder: mocks.prefersBorder },
    args: {},
    result: { content: [] }
  })
}))

import { MCP_APP_PARTITION_PREFIX, MCP_APP_SCHEME, MCP_APP_SHELL_URL, MCP_APP_VIEW_URL } from '../mcpAppResource'
import { MCP_APP_HOST_STYLE_VARIABLES, MCP_APP_SHELL_BACKGROUND } from '../mcpAppStyles'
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

async function openApp(service: McpAppViewService, id: string, prefersBorder?: boolean) {
  const { session } = await import('electron')
  const owner = new Contents()
  mocks.owner = owner
  mocks.prefersBorder = prefersBorder
  const opened = await service.open('window', { requestId: id } as Parameters<McpAppViewService['open']>[1])
  const partition = `${MCP_APP_PARTITION_PREFIX}${id}`
  const guestSession = session.fromPartition(partition)
  const protocolHandler = vi
    .mocked(guestSession.protocol.handle)
    .mock.calls.findLast(([scheme]) => scheme === MCP_APP_SCHEME)?.[1]
  const guest = new Contents(guestSession)
  const preferences: Electron.WebPreferences = {}
  service['authorizeAttachment'](owner as unknown as Electron.WebContents, preferences, {
    partition,
    src: MCP_APP_SHELL_URL
  })
  owner.emit('did-attach-webview', {}, guest)
  const listener = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === mcpAppGuestMessage)![1]
  const shellFrame = { url: MCP_APP_SHELL_URL, parent: null }
  const post = (message: object, senderFrame: object = shellFrame) =>
    listener(
      { sender: guest, senderFrame } as unknown as Electron.IpcMainEvent,
      JSON.stringify({ jsonrpc: '2.0', ...message })
    )
  return {
    opened,
    preferences,
    received: guest.received,
    readShell: async () => {
      const response = await protocolHandler!({ url: MCP_APP_SHELL_URL } as Request)
      return { html: await response.text(), csp: response.headers.get('content-security-policy') }
    },
    postFromAppFrame: (message: object) => post(message, { url: MCP_APP_VIEW_URL, parent: shellFrame }),
    async initialize() {
      post({
        id: 1,
        method: 'ui/initialize',
        params: { protocolVersion: '2026-01-26', appInfo: { name: 'app', version: '1' }, appCapabilities: {} }
      })
      await vi.waitFor(() => expect(guest.received.some((message) => message.id === 1)).toBe(true))
      return guest.received.find((message) => message.id === 1)?.result?.hostContext as McpUiHostContext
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

/** Extracts CSS declarations by selector from a shell `<style>` tag without pinning whitespace. */
function parseShell(html: string) {
  const { document } = new JSDOM(html).window
  const css = document.querySelector('style')?.textContent ?? ''
  const declarations = (selector: string) => {
    const entries = new Map<string, string>()
    for (const [, rawSelectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = rawSelectors.split(',').map((item) => item.trim())
      if (!selectors.includes(selector)) continue
      for (const declaration of body.split(';')) {
        const colon = declaration.indexOf(':')
        if (colon === -1) continue
        entries.set(declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim())
      }
    }
    return entries
  }
  return {
    iframe: document.querySelector('iframe'),
    rootStyle: declarations(':root'),
    bodyStyle: declarations('body'),
    iframeStyle: declarations('iframe')
  }
}

describe('McpAppViewService', () => {
  let service: McpAppViewService

  beforeEach(async () => {
    BaseService.resetInstances()
    vi.mocked(nativeTheme.on).mockClear()
    vi.mocked(ipcMain.on).mockClear()
    MockMainPreferenceServiceUtils.resetMocks()
    Object.assign(nativeTheme, { shouldUseDarkColors: false })
    service = new McpAppViewService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    Object.assign(nativeTheme, { shouldUseDarkColors: false })
  })

  it('keeps the preload isolated to the shell frame and rejects messages from the app frame', async () => {
    const app = await openApp(service, 'isolated')
    expect(app.preferences).toMatchObject({
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    })

    app.postFromAppFrame({ id: 7, method: 'ping' })
    await app.initialize()
    expect(app.received.map((message) => message.id)).toEqual([1])
  })

  it('serves a transparent normal-color-scheme iframe over the themed shell surface and propagates prefersBorder', async () => {
    const bordered = await openApp(service, 'bordered')
    expect(bordered.opened.prefersBorder).toBe(true)
    const borderedShell = await bordered.readShell()
    const borderedDoc = parseShell(borderedShell.html)
    expect(borderedShell.csp).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'")
    expect(borderedDoc.rootStyle.get('color-scheme')).toBe('light dark')
    expect(borderedDoc.rootStyle.get('background')).toBe(MCP_APP_SHELL_BACKGROUND.bordered)
    expect(borderedDoc.bodyStyle.get('background')).toBe('transparent')
    expect(borderedDoc.iframeStyle.get('background')).toBe('transparent')
    expect(borderedDoc.iframeStyle.get('color-scheme')).toBe('normal')
    expect(borderedDoc.iframe?.getAttribute('sandbox')).toBe('allow-scripts allow-forms')
    expect(borderedDoc.iframe?.getAttribute('src')).toBe(MCP_APP_VIEW_URL)

    const borderless = await openApp(service, 'borderless', false)
    expect(borderless.opened.prefersBorder).toBe(false)
    const borderlessDoc = parseShell((await borderless.readShell()).html)
    expect(borderlessDoc.rootStyle.get('background')).toBe(MCP_APP_SHELL_BACKGROUND.borderless)
    expect(borderlessDoc.iframeStyle.get('color-scheme')).toBe('normal')
  })

  it('provides standardized host style variables in hostContext', async () => {
    const app = await openApp(service, 'styled')
    const context = await app.initialize()
    expect(() => McpUiHostContextSchema.parse(context)).not.toThrow()
    expect(context).toMatchObject({
      theme: 'light',
      platform: 'desktop',
      displayMode: 'inline',
      availableDisplayModes: ['inline'],
      styles: {
        variables: MCP_APP_HOST_STYLE_VARIABLES
      }
    })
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

      MockMainPreferenceServiceUtils.setPreferenceValue('ui.theme_mode', chosen)
      await vi.waitFor(() => expect(app.themes()).toEqual([{ theme: chosen }]))
      const later = await openApp(service, 'later')
      expect(await later.initialize()).toMatchObject({ theme: chosen })

      MockMainPreferenceServiceUtils.setPreferenceValue('ui.theme_mode', ThemeMode.system)
      await vi.waitFor(() => expect(app.themes()).toEqual([{ theme: chosen }, { theme: os }]))
    } finally {
      await themeService._doStop()
      Object.defineProperty(nativeTheme, 'themeSource', { configurable: true, writable: true, value: 'system' })
    }
  })
})
