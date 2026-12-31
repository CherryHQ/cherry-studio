import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { app, session, webContents, type WebContents, type WebPreferences } from 'electron'

import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { denyGuestNetwork } from '@main/core/security/guestNetwork'
import type { InputFor, WindowId } from '@shared/ipc/types'
import { pluginPagePartition, type SurfacePageTab } from '@shared/utils/pluginSurfaces'

import { PageActions } from './PageActions'

interface Slot {
  partition: string
  session: Electron.Session
  owner?: WebContents
  closed?: Promise<void>
}

const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
interface View {
  src: string
  partition: string
  owner: WebContents
  windowId: WindowId
  claimed: boolean
  decide: (token: string, accept: boolean, signal: AbortSignal) => ReturnType<PageActions['decide']>
  complete: PageActions['complete']
  close: () => void
}

/** Each guest has a private, in-memory origin. No preload or listening HTTP server. */
@Injectable('PluginPageService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'PluginRegistryService'])
export class PluginPageService extends BaseService {
  private readonly views = new Map<string, View>()
  private readonly slots: Slot[] = []
  private lifetime!: AbortController

  // Electron retains partition contexts. Reserve synchronously so concurrent opens count towards the window limit.
  private reserve(owner: WebContents) {
    if (this.slots.filter((slot) => slot.owner === owner).length >= 8) throw new Error('Too many plugin pages')
    let slot = this.slots.find((item) => !item.owner)
    if (!slot) {
      const partition = pluginPagePartition + this.slots.length
      slot = { partition, session: session.fromPartition(partition, { cache: false }) }
      this.slots.push(slot)
    }
    slot.owner = owner
    return slot
  }

  protected onInit() {
    const lifetime = new AbortController()
    this.lifetime = lifetime
    const views = this.views
    function gate(this: WebContents, event: Electron.Event, prefs: WebPreferences, params: Record<string, string>) {
      if (!params.partition?.startsWith(pluginPagePartition)) return
      const view = [...views.values()].find((candidate) => candidate.partition === params.partition)
      if (
        !view ||
        view.claimed ||
        view.owner !== this ||
        params.src !== view.src ||
        params.preload ||
        params.webpreferences ||
        params.allowpopups ||
        params.blinkfeatures ||
        params.disableblinkfeatures
      ) {
        event.preventDefault()
        return
      }
      view.claimed = true
      delete prefs.preload
      Object.assign(prefs, {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false
      } satisfies WebPreferences)
    }
    const onCreated = (_: Electron.Event, host: WebContents) => host.on('will-attach-webview', gate)
    for (const host of webContents.getAllWebContents()) host.on('will-attach-webview', gate)
    app.on('web-contents-created', onCreated)
    const release = ({ id }: { id: WindowId }) => {
      for (const view of views.values()) if (view.windowId === id) view.close()
    }
    const windows = application.get('WindowManager')
    this.registerDisposable(windows.onWindowDestroyed(release))
    this.registerDisposable(windows.onWindowRendererReset(release))
    this.registerDisposable(windows.onWindowReleasedToPool(release))
    this.registerDisposable(() => {
      lifetime.abort()
      app.removeListener('web-contents-created', onCreated)
      for (const host of webContents.getAllWebContents()) host.removeListener('will-attach-webview', gate)
    })
  }

  async open(
    windowId: WindowId,
    { pluginId, generation, route, dark, force: refreshOnOpen }: InputFor<'plugin.page.open'>,
    signal: AbortSignal
  ) {
    if (!this.isReady) throw new Error('Unavailable plugin page')
    const service = this.lifetime.signal
    signal = AbortSignal.any([signal, service])
    const owner = application.get('WindowManager').getWindow(windowId)?.webContents
    const registry = application.get('PluginRegistryService')
    const publication = registry.getSurfaces(pluginId, generation)
    if (!owner || owner.isDestroyed() || !publication) throw new Error('Unavailable plugin page')
    const page = await registry.runPluginOperation(
      pluginId,
      (ctx) => publication.openPage(windowId, route, ctx.signal),
      signal
    )
    const id = randomUUID()
    const src = 'https://' + id + '.plugin.invalid/'
    const controller = new AbortController()
    const lifetime = AbortSignal.any([service, page.lifetime, controller.signal])
    signal.throwIfAborted()
    lifetime.throwIfAborted()
    const actions = new PageActions(
      page,
      (action) => application.get('IpcApiService').send(windowId, 'plugin.page.pending', { id, action }),
      refreshOnOpen
    )
    const slot = this.reserve(owner)
    const { partition, session: isolated } = slot
    try {
      publication.trackPage(lifetime, actions.invalidate, page.request)
      await slot.closed
      await isolated.clearData()
      await denyGuestNetwork(isolated)
      signal.throwIfAborted()
      lifetime.throwIfAborted()
      if (owner.isDestroyed() || registry.getSurfaces(pluginId, generation) !== publication)
        throw new Error('Retired plugin page')
    } catch (error) {
      controller.abort()
      slot.owner = undefined
      throw error
    }
    let guest: WebContents | undefined
    let currentTab: SurfacePageTab | null = null
    let refreshUntil = 0
    const deny = (event: Electron.Event) => event.preventDefault()
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false))
    isolated.on('will-download', deny)
    const isModel = (url: string) => {
      if (url === src + 'model') return true
      if (route.kind !== 'launchpad' || !url.startsWith(src + 'model?query=')) return false
      const params = new URL(url).searchParams
      return params.size === 1 && params.get('query')!.length <= 256
    }
    isolated.webRequest.onBeforeRequest(({ url }, answer) =>
      answer({
        cancel:
          url !== src && url !== src + 'intent' && url !== src + 'changes' && url !== src + 'refresh' && !isModel(url)
      })
    )
    isolated.protocol.handle('https', async (request) => {
      if (!guest || lifetime.aborted || registry.getSurfaces(pluginId, generation) !== publication)
        return new Response(null, { status: 403 })
      const signal = AbortSignal.any([lifetime, request.signal])
      if (request.method === 'POST') {
        try {
          if (request.url === src + 'refresh') {
            if (performance.now() >= refreshUntil) return new Response(null, { status: 403 })
            refreshUntil = 0
            await registry.runPluginOperation(pluginId, (ctx) => actions.refresh(request, ctx.signal), signal)
            return new Response(null, { status: 204 })
          }
          if (request.url === src + 'model') {
            const query = await actions.bindQuery(request)
            // Electron cancels the protocol response stream on fetch abort, not the incoming Request.
            const abandoned = new AbortController()
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                const data = await registry.runPluginOperation(
                  pluginId,
                  (ctx) => query(ctx.signal),
                  AbortSignal.any([signal, abandoned.signal])
                )
                if (abandoned.signal.aborted) return
                controller.enqueue(new TextEncoder().encode(JSON.stringify(data)))
                controller.close()
              },
              cancel: () => abandoned.abort()
            })
            return new Response(body, {
              headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
            })
          }
          if (request.url !== src + 'intent') return new Response(null, { status: 403 })
          const { result } = await registry.runPluginOperation(
            pluginId,
            (ctx) => actions.propose(request, ctx.signal),
            signal
          )
          // End plugin dispatch before the user decides. The guest receives only its own result.
          const body = new ReadableStream({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode(JSON.stringify(await result)))
              controller.close()
            }
          })
          return new Response(body, {
            status: 202,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
          })
        } catch {
          return new Response(null, { status: 403 })
        }
      }
      if (request.method !== 'GET') return new Response(null, { status: 403 })
      if (request.url === src + 'changes') return actions.changes(signal)
      if (request.url === src)
        return new Response(page.html, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': policy,
            'Cache-Control': 'no-store'
          }
        })
      if (!isModel(request.url)) return new Response(null, { status: 403 })
      try {
        const query = new URL(request.url).searchParams.get('query') ?? undefined
        const { model, tab } = await registry.runPluginOperation(
          pluginId,
          async (ctx) => {
            const model = await actions.read(ctx.signal, query)
            return { model, tab: page.tab(model.data) }
          },
          signal
        )
        lifetime.throwIfAborted()
        if (!isDeepStrictEqual(tab, currentTab)) {
          currentTab = tab
          application.get('IpcApiService').send(windowId, 'plugin.page.tab', { id, tab })
        }
        return Response.json(
          { route: page.request.route, locale: page.request.locale, dark, ...model },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      } catch {
        return new Response(null, { status: 503 })
      }
    })
    const close = () => {
      if (!this.views.delete(id)) return
      clearTimeout(timer)
      actions.dispose()
      controller.abort()
      owner.removeListener('did-attach-webview', attach)
      owner.removeListener('destroyed', close)
      isolated.removeListener('will-download', deny)
      isolated.protocol.unhandle('https')
      isolated.webRequest.onBeforeRequest((_details, answer) => answer({ cancel: true }))
      if (guest && !guest.isDestroyed()) {
        const previous = guest
        slot.closed = new Promise<void>((resolve) => previous.once('destroyed', resolve))
        previous.close()
      }
      slot.owner = undefined
      application.get('IpcApiService').send(windowId, 'plugin.page.closed', { id })
    }
    const timer = setTimeout(close, 15000).unref()
    const attach = (_: Electron.Event, contents: WebContents) => {
      if (contents.session !== isolated) return
      if (!this.views.get(id)?.claimed || guest) {
        contents.close()
        return
      }
      guest = contents
      clearTimeout(timer)
      owner.removeListener('did-attach-webview', attach)
      guest.setWindowOpenHandler(() => ({ action: 'deny' }))
      guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      guest.on('focus', actions.invalidate)
      guest.on('will-navigate', deny)
      guest.on('will-frame-navigate', deny)
      guest.on('will-redirect', deny)
      // WebView requests carry no proof of a user gesture. Consume each activation at most once.
      const allowRefresh = () => {
        refreshUntil = performance.now() + 1000
      }
      guest.on('before-mouse-event', (_, mouse) => {
        if (mouse.type === 'mouseUp' && mouse.button === 'left') allowRefresh()
      })
      guest.on('before-input-event', (_, input) => {
        if (input.isAutoRepeat) return
        if ((input.key === 'Enter' && input.type === 'keyDown') || (input.key === ' ' && input.type === 'keyUp'))
          allowRefresh()
      })
      guest.once('render-process-gone', close)
      guest.once('destroyed', close)
      guest.on('did-fail-load', (_event, code, _description, _url, main) => {
        if (main && code !== -3) close()
      })
    }
    this.views.set(id, {
      src,
      partition,
      windowId,
      owner,
      claimed: false,
      close,
      complete: (input) => actions.complete(input),
      decide: (token, accept, signal) => {
        if (lifetime.aborted || registry.getSurfaces(pluginId, generation) !== publication)
          throw new Error('Retired page')
        return registry.runPluginOperation(
          pluginId,
          (ctx) => actions.decide(token, accept, AbortSignal.any([lifetime, ctx.signal])),
          signal
        )
      }
    })
    lifetime.addEventListener('abort', close, { once: true })
    owner.once('destroyed', close)
    owner.on('did-attach-webview', attach)
    return { id, src, partition }
  }
  async decide(windowId: WindowId, { id, token, accept }: InputFor<'plugin.page.decide'>, signal: AbortSignal) {
    const view = this.views.get(id)
    if (!view?.claimed || view.windowId !== windowId) throw new Error('Unknown page')
    return view.decide(token, accept, signal)
  }
  complete(windowId: WindowId, input: InputFor<'plugin.page.complete'>) {
    const view = this.views.get(input.id)
    if (!view?.claimed || view.windowId !== windowId) throw new Error('Unknown page')
    view.complete(input)
  }
  close(windowId: WindowId, id: string) {
    const view = this.views.get(id)
    if (view?.windowId === windowId) view.close()
  }
}
