import { EventEmitter } from 'node:events'

import { session, webContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'

import { PluginPageService } from '../PluginPageService'
import { PluginRegistryService } from '../PluginRegistryService'
import { SurfacePublication } from '../SurfacePublication'

let service: PluginPageService
const owner = () => Object.assign(new EventEmitter(), { isDestroyed: () => false })
const input = {
  pluginId: 'cherry.demo',
  generation: 4,
  dark: true,
  route: { kind: 'launchpad' as const, route: 'list', locale: 'en-us' }
}
const caller = { senderId: 'one' }
const open = () => pluginHandlers['plugin.page.open'](input, caller)

beforeEach(async () => {
  BaseService.resetInstances()
  service = new PluginPageService()
})
afterEach(async () => {
  await service._doStop()
  vi.restoreAllMocks()
})

async function fixture() {
  const primary = owner()
  const secondary = owner()
  const release = new Emitter<{ id: string }>()
  const send = vi.fn()
  const readPage = vi.fn(async () => ({ count: 42 }))
  const publication = new SurfacePublication(
    {
      declaration: { routes: [{ id: 'list', label: 'List', launchpad: true }] },
      identity: async () => 'a',
      read: async () => ({ actions: [] }),
      readPage
    },
    new Map([['list', '<p>my page</p>']])
  )
  const registry = new PluginRegistryService()
  vi.spyOn(registry, 'getSurfaces').mockImplementation((id, generation) =>
    id === input.pluginId && generation === input.generation ? publication : undefined
  )
  vi.spyOn(registry, 'runPluginOperation').mockImplementation(async (pluginId, run, signal) =>
    run({ pluginId, generation: 4, requestId: 'test', signal: signal ?? new AbortController().signal })
  )
  vi.spyOn(application, 'get').mockImplementation((name) => {
    if (name === 'PluginPageService') return service
    if (name === 'PluginRegistryService') return registry
    if (name === 'IpcApiService') return { send } as never
    if (name === 'WindowManager')
      return {
        getWindow: (id: string) => ({ isDestroyed: () => false, webContents: id === 'one' ? primary : secondary }),
        onWindowDestroyed: release.event,
        onWindowReleasedToPool: release.event
      } as never
    throw new Error(name)
  })
  vi.mocked(webContents.getAllWebContents).mockReturnValue([primary, secondary] as never)
  await service._doInit()
  const page = await open()
  const scope = session.fromPartition(page.partition)
  const guest = Object.assign(owner(), {
    session: scope,
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    close: vi.fn()
  })
  function attach(host = primary, extra = {}) {
    const event = { preventDefault: vi.fn() }
    const prefs = { preload: 'inherited' }
    host.emit('will-attach-webview', event, prefs, { ...page, ...extra })
    if (!event.preventDefault.mock.calls.length) host.emit('did-attach-webview', {}, guest)
    return { blocked: event.preventDefault.mock.calls.length > 0, prefs }
  }
  const serve = vi.mocked(scope.protocol.handle).mock.calls[0][1]
  return { page, primary, secondary, attach, guest, send, publication, readPage, release, serve, scope }
}

it('grants one sandboxed attachment to the issuing window and serves only the packaged document and model', async () => {
  const { page, primary, secondary, attach, serve, readPage } = await fixture()
  expect(attach(secondary).blocked).toBe(true)
  for (const extra of [
    { src: 'https://other.invalid/' },
    { webpreferences: 'x' },
    { preload: 'x' },
    { allowpopups: true }
  ])
    expect(attach(primary, extra).blocked).toBe(true)
  const { blocked, prefs } = attach()
  expect(blocked).toBe(false)
  expect(prefs).toMatchObject({
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    webSecurity: true,
    contextIsolation: true
  })
  expect(prefs).not.toHaveProperty('preload')
  expect(attach().blocked).toBe(true)
  const html = await serve(new Request(page.src))
  expect(await html.text()).toBe('<p>my page</p>')
  expect(html.headers.get('Content-Security-Policy')).toContain("default-src 'none'")
  expect((await serve(new Request('https://other.invalid/model'))).status).toBe(403)
  expect((await serve(new Request(page.src + 'model', { method: 'POST' }))).status).toBe(403)
  expect(readPage).not.toHaveBeenCalled()
  const model = await serve(new Request(page.src + 'model'))
  expect(await model.json()).toEqual({ locale: 'en-us', dark: true, route: 'list', data: { count: 42 } })
  await expect(pluginHandlers['plugin.page.open']({ ...input, generation: 3 }, caller)).rejects.toThrow()
})
it.each(['pool', 'retire', 'crash', 'close'])('releases the guest and page reader on %s', async (reason) => {
  const { page, attach, guest, send, publication, release, scope } = await fixture()
  attach()
  await pluginHandlers['plugin.page.close']({ id: page.id }, { senderId: 'two' })
  expect(guest.close).not.toHaveBeenCalled()
  if (reason === 'pool') release.fire({ id: 'one' })
  if (reason === 'retire') publication.dispose()
  if (reason === 'crash') guest.emit('render-process-gone')
  if (reason === 'close') await pluginHandlers['plugin.page.close']({ id: page.id }, caller)
  expect(guest.close).toHaveBeenCalledOnce()
  expect(scope.protocol.unhandle).toHaveBeenCalledWith('https')
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.closed', { id: page.id })
  expect(attach().blocked).toBe(true)
})
