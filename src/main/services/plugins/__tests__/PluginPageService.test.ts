import { EventEmitter } from 'node:events'

import { session, webContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  SurfacePageAction,
  SurfaceProvider,
  SurfaceWorkspaceChoice,
  SurfaceWorkspaceSource
} from '@cherrystudio/plugin-sdk/server'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { PageRoute } from '@shared/utils/pluginSurfaces'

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
const open = (route: PageRoute = input.route, force?: boolean) =>
  pluginHandlers['plugin.page.open']({ ...input, route, force }, caller)

beforeEach(async () => {
  BaseService.resetInstances()
  service = new PluginPageService()
})
afterEach(async () => {
  await service._doStop()
  vi.restoreAllMocks()
})

async function fixture(workspace?: SurfaceWorkspaceSource, route?: PageRoute, force?: boolean) {
  const run = vi.fn(async (_signal: AbortSignal) => {})
  const preparePageAction = vi.fn(
    async (): Promise<SurfacePageAction> => ({ kind: 'command', preview: 'Create example', run })
  )
  const identity = vi.fn<SurfaceProvider['identity']>(async () => 'a')
  const queryPage = vi.fn<NonNullable<SurfaceProvider['queryPage']>>(async ({ route }, model, input) => ({
    route,
    model,
    input
  }))
  const refreshPage = vi.fn()
  const primary = owner()
  const secondary = owner()
  const release = new Emitter<{ id: string }>()
  const destroyed = new Emitter<{ id: string }>()
  const reset = new Emitter<{ id: string }>()
  const send = vi.fn()
  const openWebsite = vi.fn(async () => {})
  const readPage = vi.fn<NonNullable<SurfaceProvider['readPage']>>(async () => ({ count: 42 }))
  const allows = vi.fn((_key: string) => true)
  const publication = new SurfacePublication(
    {
      workspace,
      declaration: {
        workspace: workspace
          ? { id: 'clone', labelKey: 'Clone', search: 'Search', more: 'More', empty: 'None' }
          : undefined,
        header: { id: 'review', labelKey: 'Review', route: 'list' },
        panel: { id: 'page', titleKey: 'Review' },
        launchpad: [{ id: 'list', route: 'list', titleKey: 'List' }]
      },
      identity,
      refreshPage,
      preparePageAction,
      queryPage,
      read: async () => ({ actions: [] }),
      readPage
    },
    '<p>my page</p>',
    undefined,
    undefined,
    allows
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
    if (name === 'MainWindowService') return { openWebsite } as never
    if (name === 'WindowManager')
      return {
        getWindow: (id: string) => ({ isDestroyed: () => false, webContents: id === 'one' ? primary : secondary }),
        onWindowDestroyed: destroyed.event,
        onWindowRendererReset: reset.event,
        onWindowReleasedToPool: release.event
      } as never
    throw new Error(name)
  })
  vi.mocked(webContents.getAllWebContents).mockReturnValue([primary, secondary] as never)
  await service._doInit()
  const page = await open(route, force)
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
  const serve = vi.mocked(scope.protocol.handle).mock.calls.at(-1)![1]
  return {
    preparePageAction,
    queryPage,
    run,
    identity,
    page,
    primary,
    secondary,
    attach,
    guest,
    send,
    openWebsite,
    publication,
    refreshPage,
    allows,
    readPage,
    release,
    destroyed,
    reset,
    serve,
    scope
  }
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
  expect(html.headers.get('Content-Security-Policy')).toContain('font-src data:;')
  expect((await serve(new Request('https://other.invalid/model'))).status).toBe(403)
  expect((await serve(new Request(page.src + 'model', { method: 'POST' }))).status).toBe(403)
  expect(readPage).not.toHaveBeenCalled()
  const model = await serve(new Request(page.src + 'model'))
  expect(await model.json()).toEqual({
    modelId: expect.any(String),
    cacheVersion: 0,
    previewLimit: 8192,
    locale: 'en-us',
    dark: true,
    route: 'list',
    data: { count: 42 }
  })
  await expect(pluginHandlers['plugin.page.open']({ ...input, generation: 3 }, caller)).rejects.toThrow()
})
it('allows a host retry once and ignores guest cache bypass headers', async () => {
  const { page, attach, serve, readPage, refreshPage } = await fixture(undefined, undefined, true)
  attach()
  const target = { route: 'list', locale: 'en-us', target: {} }
  for (const headers of [undefined, { 'X-Plugin-Refresh': '1' }]) {
    expect((await serve(new Request(page.src + 'model', { headers }))).status).toBe(200)
    expect(readPage).toHaveBeenLastCalledWith(
      target,
      expect.any(AbortSignal),
      expect.objectContaining({ signal: expect.any(AbortSignal), changed: expect.any(Function) })
    )
    expect(refreshPage).toHaveBeenCalledExactlyOnceWith(target)
  }
})

it('forwards a bounded launchpad search without letting the guest select a different route or target', async () => {
  const { page, attach, serve, readPage } = await fixture()
  attach()
  for (const suffix of ['?route=other', '?query=a&target=other', '?query=a&query=b', '?query=' + 'x'.repeat(257)])
    expect((await serve(new Request(page.src + 'model' + suffix))).status).toBe(403)
  expect(readPage).not.toHaveBeenCalled()
  const search = await serve(new Request(page.src + 'model?query=a%2Bb+%26+%23%F0%9F%90%88'))
  expect(search.status).toBe(200)
  expect(readPage).toHaveBeenCalledWith(
    { route: 'list', locale: 'en-us', target: {}, query: 'a+b & #🐈' },
    expect.any(AbortSignal),
    expect.objectContaining({ signal: expect.any(AbortSignal), changed: expect.any(Function) })
  )
})

it.each(['pool', 'destroyed', 'retire', 'crash', 'owner reset', 'close'])(
  'releases the guest and page reader on %s',
  async (reason) => {
    const { page, attach, guest, send, publication, release, destroyed, reset, scope } = await fixture()
    attach()
    expect(publication.hasPages).toBe(true)
    await pluginHandlers['plugin.page.close']({ id: page.id }, { senderId: 'two' })
    expect(guest.close).not.toHaveBeenCalled()
    if (reason === 'owner reset') {
      reset.fire({ id: 'two' })
      expect(guest.close).not.toHaveBeenCalled()
      reset.fire({ id: 'one' })
    }
    if (reason === 'destroyed') destroyed.fire({ id: 'one' })
    if (reason === 'pool') release.fire({ id: 'one' })
    if (reason === 'retire') publication.dispose()
    if (reason === 'crash') guest.emit('render-process-gone')
    if (reason === 'close') await pluginHandlers['plugin.page.close']({ id: page.id }, caller)
    expect(guest.close).toHaveBeenCalledOnce()
    expect(scope.protocol.unhandle).toHaveBeenCalledWith('https')
    expect(send).toHaveBeenCalledWith('one', 'plugin.page.closed', { id: page.id })
    expect(publication.hasPages).toBe(false)
    expect(attach().blocked).toBe(true)
  }
)

it.each(['renderer replacement', 'service restart'])('cancels pending page creation on %s', async (reason) => {
  const { publication, reset } = await fixture()
  const wait = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<AbortSignal>()
  const original = publication.openPage.bind(publication)
  vi.spyOn(publication, 'openPage').mockImplementationOnce(async (windowId, route, signal) => {
    entered.resolve(signal)
    await wait.promise
    return original(windowId, route, signal)
  })
  const pending = open()
  const signal = await entered.promise
  if (reason === 'renderer replacement') reset.fire({ id: 'one' })
  else {
    await service._doStop()
    await service._doInit()
  }
  wait.resolve()
  await expect(pending).rejects.toThrow()
  expect(signal.aborted).toBe(true)
  await expect(open()).resolves.toHaveProperty('id')
})

it('reuses cleared contexts with a fresh origin and rejects an earlier attachment', async () => {
  const { page, primary, attach, scope, guest, serve } = await fixture()
  expect(attach().blocked).toBe(false)
  const clean = Promise.withResolvers<void>()
  vi.mocked(scope.clearData).mockClear().mockReturnValueOnce(clean.promise)
  await pluginHandlers['plugin.page.close']({ id: page.id }, caller)
  const next = open()
  expect(scope.clearData).not.toHaveBeenCalled()
  guest.emit('destroyed')
  await vi.waitFor(() => expect(scope.clearData).toHaveBeenCalledOnce())
  expect(attach().blocked).toBe(true)
  clean.resolve()
  const reopened = await next
  expect(reopened.partition).toBe(page.partition)
  expect(new URL(reopened.src).origin).not.toBe(new URL(page.src).origin)
  expect(attach().blocked).toBe(true)
  expect(attach(primary, reopened).blocked).toBe(false)
  expect((await serve(new Request(page.src + 'model'))).status).toBe(403)
  const current = vi.mocked(scope.protocol.handle).mock.calls.at(-1)![1]
  expect((await current(new Request(page.src + 'model'))).status).toBe(403)
  expect((await current(new Request(reopened.src + 'model'))).status).toBe(200)
})

it('limits concurrent opens before allocating contexts and recycles unused grants', async () => {
  const { page } = await fixture()
  const get = vi.mocked(session.fromPartition).mockClear()
  const rest = await Promise.allSettled(Array.from({ length: 12 }, () => open()))
  expect(rest.filter((result) => result.status === 'fulfilled')).toHaveLength(7)
  expect(get).toHaveBeenCalledTimes(7)
  expect(new Set([page.partition, ...get.mock.calls.map(([partition]) => partition)]).size).toBe(8)
  let current = page
  for (let i = 0; i < 12; i++) {
    await pluginHandlers['plugin.page.close']({ id: current.id }, caller)
    current = await open()
    expect(current.partition).toBe(page.partition)
    expect(current.src).not.toBe(page.src)
  }
})

it('refuses a dirty partition until its data can be cleared', async () => {
  const { page, scope } = await fixture()
  vi.mocked(scope.clearData).mockRejectedValueOnce(new Error('busy'))
  await pluginHandlers['plugin.page.close']({ id: page.id }, caller)
  await expect(open()).rejects.toThrow()
  await expect(open()).resolves.toMatchObject({ partition: page.partition })
})

it('revokes grants while stopped and issues a working page after the same service restarts', async () => {
  const { page, primary, attach } = await fixture()
  await service._doStop()
  await expect(open()).rejects.toThrow()
  await service._doInit()
  const fresh = await open()
  expect(fresh.id).not.toBe(page.id)
  expect(attach().blocked).toBe(true)
  expect(attach(primary, fresh).blocked).toBe(false)
})

async function pageActions(route?: PageRoute) {
  const f = await fixture(undefined, route)
  f.attach()
  const read = async () => (await (await f.serve(new Request(f.page.src + 'model'))).json()).modelId
  const modelId = await read()
  const click = () => f.guest.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' })
  const propose = (id = modelId, intent: unknown = { title: 'example' }, withGesture = true) => {
    if (withGesture) click()
    return f.serve(
      new Request(f.page.src + 'intent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: id, intent })
      })
    )
  }
  return { ...f, read, click, propose }
}

it('requires a fresh interaction in this guest for each refresh or action and blocks refresh while an action is active', async () => {
  const { guest, read, page, serve, refreshPage, propose, send, preparePageAction, click } = await pageActions()
  const modelId = await read()
  const refresh = (id = modelId) =>
    serve(
      new Request(page.src + 'refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: id, intent: null })
      })
    )
  expect((await refresh()).status).toBe(403)
  click()
  expect((await Promise.all([refresh(), refresh()])).map((r) => r.status)).toEqual([204, 403])
  expect(refreshPage).toHaveBeenCalledExactlyOnceWith(
    { route: 'list', locale: 'en-us', target: {} },
    { count: 42 },
    undefined
  )
  const stream = (await serve(new Request(page.src + 'changes'))).body!.getReader()
  expect(new TextDecoder().decode((await stream.read()).value)).toBe('data: 1\n\n')
  await stream.cancel()
  const next = await read()
  click()
  expect((await refresh()).status).toBe(403)
  guest.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter' })
  expect((await refresh(next)).status).toBe(204)
  guest.emit('before-input-event', {}, { type: 'keyUp', key: 'Enter' })
  expect((await refresh(next)).status).toBe(403)
  guest.emit('before-input-event', {}, { type: 'keyDown', key: ' ' })
  expect((await refresh(next)).status).toBe(403)
  guest.emit('before-input-event', {}, { type: 'keyUp', key: ' ' })
  expect((await refresh(next)).status).toBe(204)
  guest.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter', isAutoRepeat: true })
  expect((await refresh(next)).status).toBe(403)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1)
  click()
  clock.mockReturnValue(2001)
  expect((await refresh(next)).status).toBe(403)
  clock.mockRestore()
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { kind: 'workspace' } })
  })
  const pending = await propose(next)
  const token = send.mock.calls.at(-1)![2].token
  click()
  expect((await refresh(next)).status).toBe(403)
  expect(refreshPage).toHaveBeenCalledTimes(3)
  await pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'cancelled' }, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'cancelled' })
})

it('checks visible pages once a minute, releases suspended readers and rebinds on resume', async () => {
  const { serve, page, guest, readPage } = await pageActions()
  vi.useFakeTimers()
  try {
    const subscribe = async () => (await serve(new Request(page.src + 'changes'))).body!.getReader()
    const initial = await subscribe()
    const first = readPage.mock.calls[0][2]!
    const data = (value?: Uint8Array) => new TextDecoder().decode(value)
    expect(data((await initial.read()).value)).toBe('data: 0\n\n')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(data((await initial.read()).value)).toBe('data: 1\n\n')
    await initial.cancel()
    expect(first.signal.aborted).toBe(true)
    first.changed()
    await vi.advanceTimersByTimeAsync(180_000)
    const resumed = await subscribe()
    expect(data((await resumed.read()).value)).toBe('data: 2\n\n')
    guest.emit('destroyed')
    expect((await resumed.read()).done).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('streams only the current cache revision to its guest without interrupting an active window action', async () => {
  const { serve, page, propose, send, publication, guest, preparePageAction } = await pageActions()
  const changes = () => serve(new Request(page.src + 'changes'))
  const stream = await changes()
  expect(stream.headers.get('Content-Type')).toBe('text/event-stream')
  const reader = stream.body!.getReader()
  const next = async () => new TextDecoder().decode((await reader.read()).value)
  expect(await next()).toBe('data: 0\n\n')
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { kind: 'workspace' } })
  })
  const pending = await propose()
  const token = send.mock.calls.at(-1)![2].token
  publication.invalidate()
  publication.invalidate()
  await pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'cancelled' }, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'cancelled' })
  expect(await next()).toBe('data: 2\n\n')
  await reader.cancel()
  const reconnected = (await changes()).body!.getReader()
  expect(new TextDecoder().decode((await reconnected.read()).value)).toBe('data: 3\n\n')
  guest.emit('destroyed')
  expect((await reconnected.read()).done).toBe(true)
})

it('keeps concurrent detail reads bound to the displayed model while an action is in flight', async () => {
  const { serve, page, read, propose, send, preparePageAction } = await pageActions()
  const id = await read()
  const query = (input: string) =>
    serve(
      new Request(page.src + 'model', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: id, intent: input })
      })
    )
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { kind: 'workspace' } })
  })
  const pending = await propose(id)
  const token = send.mock.calls.at(-1)![2].token
  const results = await Promise.all(['detail', 'diff'].map(async (input) => (await query(input)).json()))
  expect(results).toEqual(['detail', 'diff'].map((input) => ({ route: 'list', model: { count: 42 }, input })))
  await pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'cancelled' }, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'cancelled' })
  await read()
  expect((await query('detail')).status).toBe(403)
})

it('returns only the chosen workspace id to the original guest after its window completes the request', async () => {
  const { page, propose, send, preparePageAction } = await pageActions()
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { kind: 'workspace' } })
  })
  const pending = await propose()
  const id = page.id
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.action', {
    id,
    token: expect.any(String),
    action: { kind: 'window', action: { kind: 'workspace' } }
  })
  const token = send.mock.calls.at(-1)![2].token
  const finish = { id, token, status: 'done' as const, workspaceId: 'project' }
  await expect(pluginHandlers['plugin.page.complete'](finish, { senderId: 'two' })).rejects.toThrow()
  await expect(pluginHandlers['plugin.page.complete']({ ...finish, workspaceId: undefined }, caller)).rejects.toThrow()
  await pluginHandlers['plugin.page.complete'](finish, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'done', data: { id: 'project' } })
  await expect(pluginHandlers['plugin.page.complete'](finish, caller)).rejects.toThrow()
})

it('opens validated https links directly in main on a guest user gesture without confirmation', async () => {
  const { propose, send, openWebsite, preparePageAction } = await pageActions()
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({
      data: null,
      window: { kind: 'link', url: 'https://github.com/CherryHQ/cherry-studio/pull/42' }
    })
  })
  const res = await propose()
  expect(res.status).toBe(202)
  await expect(res.json()).resolves.toEqual({ status: 'done', data: null })
  expect(openWebsite).toHaveBeenCalledExactlyOnceWith('https://github.com/CherryHQ/cherry-studio/pull/42', true)
  expect(send).not.toHaveBeenCalledWith('one', 'plugin.page.action', expect.anything())

  openWebsite.mockClear()
  for (const badUrl of ['http://github.com/a/b', 'file:///etc/passwd', 'https://user:pass@github.com/a/b']) {
    preparePageAction.mockResolvedValueOnce({
      kind: 'command',
      run: async () => ({ data: null, window: { kind: 'link', url: badUrl } })
    })
    const badRes = await propose()
    expect(badRes.status).toBe(202)
    await expect(badRes.json()).resolves.toEqual({ status: 'error' })
  }
  expect(openWebsite).not.toHaveBeenCalled()
})

it('requires a fresh single-use guest gesture and exact model id to run a page command', async () => {
  const { propose, send, preparePageAction, run, read, click } = await pageActions()
  expect((await propose(undefined, { title: 'no gesture' }, false)).status).toBe(403)
  expect((await propose('stale')).status).toBe(403)
  expect((await propose(undefined, 'x'.repeat(512 * 1024))).status).toBe(403)
  expect(preparePageAction).not.toHaveBeenCalled()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1)
  click()
  clock.mockReturnValue(6001)
  expect((await propose(undefined, { title: 'expired' }, false)).status).toBe(403)
  clock.mockRestore()
  const executed = await propose()
  expect(executed.status).toBe(202)
  expect(preparePageAction).toHaveBeenCalledWith(
    expect.objectContaining({ route: 'list' }),
    { count: 42 },
    { title: 'example' },
    expect.any(AbortSignal)
  )
  expect(run).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalledWith('one', 'plugin.page.action', expect.anything())
  await expect(executed.json()).resolves.toEqual({ status: 'done' })
  // Second action without another click is rejected.
  expect((await propose(undefined, { title: 'second' }, false)).status).toBe(403)
  await read()
  expect((await propose()).status).toBe(403)
})

it('dispatches a validated quote directly to the owning session composer without confirmation', async () => {
  const scope = {
    sessionId: 'original',
    workspaceId: 'w',
    workspacePath: '/repo',
    environmentId: null,
    locale: 'en-us'
  }
  const { page, propose, preparePageAction, send, run, serve } = await pageActions({ kind: 'header', scope })
  expect((await serve(new Request(page.src + 'model?query=other'))).status).toBe(403)
  const preview = 'Source @ commit A\nSelected text'.padEnd(8192, 'x')
  preparePageAction.mockResolvedValueOnce({ kind: 'quote', preview: preview + 'x' })
  expect((await propose()).status).toBe(403)
  expect(send).not.toHaveBeenCalled()
  preparePageAction.mockResolvedValueOnce({ kind: 'quote', preview })
  const pending = await propose(undefined, { sessionId: 'other', selectedText: 'untrusted' })
  expect(pending.status).toBe(202)
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.action', {
    id: page.id,
    token: expect.any(String),
    action: { kind: 'quote', sessionId: scope.sessionId, selectedText: preview }
  })
  const token = send.mock.calls.at(-1)![2].token
  await pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'done' }, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'done' })
  await expect(pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'done' }, caller)).rejects.toThrow()
  expect(run).not.toHaveBeenCalled()
})

it.each(['account', 'new login', 'crash', 'owner reset', 'refresh', 'retire'])(
  'rejects or aborts a page action on %s',
  async (reason) => {
    const { propose, run, guest, identity, read, publication, reset } = await pageActions()
    if (reason === 'account') identity.mockResolvedValue('b')
    if (reason === 'new login') identity.mockImplementation(async (_, refresh) => (refresh ? 'a:second' : 'a'))
    if (reason === 'owner reset') reset.fire({ id: 'one' })
    if (reason === 'crash') guest.emit('render-process-gone')
    if (reason === 'refresh') await read()
    if (reason === 'retire') publication.dispose()
    const res = await propose()
    if (reason === 'account' || reason === 'new login') {
      expect(res.status).toBe(202)
      await expect(res.json()).resolves.toEqual({ status: 'cancelled' })
    } else {
      expect(res.status).toBe(403)
    }
    expect(run).not.toHaveBeenCalled()
  }
)

it('distinguishes a retired workspace source from a forbidden sender', async () => {
  await fixture()
  const retired = { pluginId: input.pluginId, generation: input.generation - 1 }
  const list = pluginHandlers['plugin.workspace.list']
  await expect(list(retired, { senderId: null })).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
  await expect(list(retired, caller)).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
  await expect(
    pluginHandlers['plugin.workspace.resolve'](
      { ...retired, operationId: 'old', token: 'retired', phase: 'preflight' },
      caller
    )
  ).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
})

it('keeps visible and retryable choices across pagination, but retires them with their owner and login', async () => {
  const owner = { pluginId: input.pluginId, generation: 4 }
  const { identity, publication } = await fixture({
    list: async (cursor) => ({
      items: Array.from({ length: 100 }, (_, index) => {
        const name = (cursor ?? '0') + '-' + index
        return {
          name,
          label: name,
          path: '/' + name,
          preflight: async () => ({ status: 'background' as const }),
          prepare: async () => '/' + name
        }
      }),
      next: String(Number(cursor ?? 0) + 1)
    })
  })
  const list = pluginHandlers['plugin.workspace.list']
  const first = async () => (await list(owner, caller)).items[0].token
  const token = await first()
  const operation = { ...owner, token, phase: 'prepare' as const, operationId: 'retry' }
  const resolve = pluginHandlers['plugin.workspace.resolve']
  await expect(resolve(operation, caller)).resolves.toMatchObject({ path: '/0-0' })
  for (let page = 1; page <= 11; page++) await list({ ...owner, cursor: String(page) }, caller)
  const other = { senderId: 'two' }
  expect((await list(owner, other)).items[0].token).not.toBe(token)
  await expect(resolve(operation, other)).rejects.toThrow()
  await expect(resolve(operation, caller)).resolves.toMatchObject({ path: '/0-0' })
  expect(await first()).toBe(token)
  publication.releaseWindow(caller.senderId)
  const afterReset = await first()
  expect(afterReset).not.toBe(token)
  identity.mockResolvedValue('new-login')
  expect(await first()).not.toBe(afterReset)
  await expect(resolve({ ...operation, token: afterReset }, caller)).rejects.toThrow()
})

async function startPreparation() {
  const started = Promise.withResolvers<Parameters<SurfaceWorkspaceChoice['prepare']>[0]>()
  const done = Promise.withResolvers<string>()
  const { send, identity } = await fixture({
    list: async () => ({
      items: [
        {
          name: 'demo',
          label: 'org/demo',
          path: '/repo',
          preflight: async () => ({ status: 'background' as const }),
          prepare(operation) {
            started.resolve(operation)
            return done.promise
          }
        }
      ]
    })
  })
  const owner = { pluginId: input.pluginId, generation: 4 }
  const list = pluginHandlers['plugin.workspace.list']
  const { items } = await list(owner, caller)
  const op = { ...owner, operationId: 'clone' }
  const pending = pluginHandlers['plugin.workspace.resolve']({ ...op, token: items[0].token, phase: 'prepare' }, caller)
  return { op, pending, done, identity, send, operation: await started.promise }
}

it.each(['provider', 'account reset'])('preserves %s cancellation across the IPC error envelope', async (reason) => {
  const { op, pending, done, identity, operation } = await startPreparation()
  const received = pending.catch((error) => IpcError.fromJSON(IpcError.from(error).toJSON()))
  if (reason === 'account reset') {
    identity.mockResolvedValue('another login')
    await pluginHandlers['plugin.workspace.list']({ pluginId: op.pluginId, generation: op.generation }, caller)
  }
  expect(operation.signal.aborted).toBe(reason === 'account reset')
  done.reject(new PluginError(PluginErrorCode.CANCELLED, 'stopped'))
  await expect(received).resolves.toMatchObject({ code: PluginErrorCode.CANCELLED })
})

it('bounds streamed Git diagnostics and keeps delivering subsequent clone progress', async () => {
  const { op, send, pending, operation, done } = await startPreparation()
  try {
    const line = 'diagnostic'.repeat(700)
    operation.reportProgress({ statusLine: line, logLines: [line] })
    operation.reportProgress({ percent: 999 })
    operation.reportProgress({ percent: 75 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledWith('one', 'plugin.workspace.progress', {
      ...op,
      progress: expect.objectContaining({ statusLine: line.slice(0, 4096), logLines: [line.slice(0, 4096)] })
    })
    expect(send).toHaveBeenLastCalledWith('one', 'plugin.workspace.progress', {
      ...op,
      progress: expect.objectContaining({ percent: 75 })
    })
  } finally {
    done.resolve('/repo')
    await expect(pending).resolves.toEqual({ status: 'ready', path: '/repo' })
  }
})

it('scopes parallel work to a window, validates the selection and stops forwarding after cancellation', async () => {
  const pending = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const ready = vi.fn(async () => ({ status: 'ready' as const, path: '/existing' }))
  const prepare = vi.fn<SurfaceWorkspaceChoice['prepare']>(({ operationId, signal, reportProgress }) => {
    const task = pending[Number(operationId)]
    reportProgress({ statusLine: 'fetch ' + operationId, percent: 25 })
    signal.addEventListener('abort', () => task.reject(signal.reason), { once: true })
    return task.promise
  })
  const { send, identity } = await fixture({
    list: async () => ({
      items: ['a', 'b'].map((name) => ({ name, label: name, path: '/' + name, preflight: ready, prepare }))
    })
  })
  const owner = { pluginId: input.pluginId, generation: 4 }
  const other = { senderId: 'two' }
  const { items } = await pluginHandlers['plugin.workspace.list'](owner, caller)
  const resolve = pluginHandlers['plugin.workspace.resolve']
  const cancel = pluginHandlers['plugin.workspace.cancel']
  const first = { ...owner, operationId: '0', token: items[0].token, phase: 'prepare' as const }
  await expect(resolve(first, other)).rejects.toThrow()
  await expect(resolve({ ...first, phase: 'preflight' }, caller)).resolves.toEqual({
    status: 'ready',
    path: '/existing'
  })
  expect(prepare).not.toHaveBeenCalled()
  const zero = resolve(first, caller)
  const one = resolve({ ...first, operationId: '1', token: items[1].token }, caller)
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2))
  await expect(resolve(first, caller)).rejects.toThrow()
  await cancel({ ...owner, operationId: '0' }, other)
  expect(prepare.mock.calls[0][0].signal.aborted).toBe(false)
  const rejected = expect(zero).rejects.toThrow()
  await cancel({ ...owner, operationId: '0' }, caller)
  await rejected
  pending[1].resolve('/b')
  await expect(one).resolves.toEqual({ status: 'ready', path: '/b' })
  for (const [op] of prepare.mock.calls) op.reportProgress({ percent: 100 })
  expect(send.mock.calls).toEqual(
    ['0', '1'].map((operationId) => [
      'one',
      'plugin.workspace.progress',
      { ...owner, operationId, progress: { statusLine: 'fetch ' + operationId, percent: 25 } }
    ])
  )
  identity.mockResolvedValue('b')
  await expect(resolve({ ...first, phase: 'preflight' }, caller)).rejects.toThrow()
  expect(ready).toHaveBeenCalledTimes(1)
})

it('rechecks the plugin grant before forwarding a window operation', async () => {
  const { propose, send, preparePageAction, allows } = await pageActions()
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { kind: 'workspace' } })
  })
  allows.mockImplementation((key) => key !== 'workspace.register')
  const res = await propose()
  expect(res.status).toBe(202)
  await expect(res.json()).resolves.toEqual({ status: 'error' })
  expect(send).not.toHaveBeenCalledWith('one', 'plugin.page.action', expect.anything())
})

it('opens a manual conversation without attaching context when only embedding is allowed', async () => {
  const { page, propose, send, preparePageAction, allows } = await pageActions()
  const conversation = { kind: 'conversation', title: 'Review', sessionId: 's' } as const
  preparePageAction.mockResolvedValueOnce({
    kind: 'command',
    run: async () => ({ data: null, window: { ...conversation, context: { id: 'pr', content: 'private' } } })
  })
  allows.mockImplementation((key) => key !== 'agent.context.provide')
  const pending = await propose()
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.action', {
    id: page.id,
    token: expect.any(String),
    action: { kind: 'window', action: conversation }
  })
  const token = send.mock.calls.at(-1)![2].token
  await pluginHandlers['plugin.page.complete']({ id: page.id, token, status: 'done' }, caller)
  await expect(pending.json()).resolves.toEqual({ status: 'done', data: null })
})

it('waits for a dispatched comment before refreshing and reports its actual result once', async () => {
  const { propose, run, read, readPage } = await pageActions()
  const started = Promise.withResolvers<void>()
  const posted = Promise.withResolvers<void>()
  run.mockImplementationOnce(async () => {
    started.resolve()
    await posted.promise
  })
  const pending = propose()
  await started.promise
  const refresh = read()
  posted.resolve()
  const [response] = await Promise.all([pending, refresh])
  await expect(response.json()).resolves.toEqual({ status: 'done' })
  expect(run).toHaveBeenCalledOnce()
  expect(readPage).toHaveBeenCalledTimes(2)
})

it('stops only the abandoned guest query when Electron cancels its response stream', async () => {
  const { page, serve, read, queryPage } = await pageActions()
  const id = await read()
  const query = () =>
    serve(
      new Request(page.src + 'model', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: id, intent: 'artifacts' })
      })
    )
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  queryPage.mockImplementationOnce(async (_request, _model, _input, signal) => {
    started.resolve(signal)
    await release.promise
    return []
  })
  const response = Promise.resolve(query())
  const signal = await started.promise
  const cancel = response.then((reply) => reply.body!.cancel())
  try {
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  } finally {
    release.resolve()
    await cancel
  }
  await expect((await query()).json()).resolves.toMatchObject({ input: 'artifacts' })
})

it('accepts a 65,536-character PR body command without increasing the quote limit', async () => {
  const { propose, preparePageAction } = await pageActions()
  const body = '改'.repeat(65_536)
  const preview = 'Update PR #42\n' + body
  const run = vi.fn(async () => {})
  preparePageAction.mockResolvedValueOnce({ kind: 'command', preview, run })
  const res = await propose(undefined, { body })
  expect(res.status).toBe(202)
  await expect(res.json()).resolves.toEqual({ status: 'done' })
  expect(run).toHaveBeenCalledOnce()
})
