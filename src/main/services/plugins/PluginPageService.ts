import { randomUUID } from 'node:crypto'

import { app, session, webContents, type WebContents, type WebPreferences } from 'electron'

import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { denyGuestNetwork } from '@main/core/security/guestNetwork'
import type { InputFor, WindowId } from '@shared/ipc/types'
import { pluginPagePartition } from '@shared/utils/pluginSurfaces'

const src = 'https://plugin.invalid/'
const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
interface View {
  owner: WebContents
  windowId: WindowId
  claimed: boolean
  close: () => void
}

/** Each guest has a private, in-memory origin. No preload or listening HTTP server. */
@Injectable('PluginPageService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'PluginRegistryService'])
export class PluginPageService extends BaseService {
  private readonly views = new Map<string, View>()
  private readonly lifetime = new AbortController()

  protected onInit() {
    const views = this.views
    function gate(this: WebContents, event: Electron.Event, prefs: WebPreferences, params: Record<string, string>) {
      if (!params.partition?.startsWith(pluginPagePartition)) return
      const view = views.get(params.partition.slice(pluginPagePartition.length))
      if (
        !view ||
        view.claimed ||
        view.owner !== this ||
        params.src !== src ||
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
    this.registerDisposable(windows.onWindowReleasedToPool(release))
    this.registerDisposable(() => {
      this.lifetime.abort()
      app.removeListener('web-contents-created', onCreated)
      for (const host of webContents.getAllWebContents()) host.removeListener('will-attach-webview', gate)
    })
  }

  async open(
    windowId: WindowId,
    { pluginId, generation, route, dark }: InputFor<'plugin.page.open'>,
    signal: AbortSignal
  ) {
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
    const partition = pluginPagePartition + id
    const isolated = session.fromPartition(partition, { cache: false })
    await denyGuestNetwork(isolated)
    const controller = new AbortController()
    const lifetime = AbortSignal.any([this.lifetime.signal, page.lifetime, controller.signal])
    signal.throwIfAborted()
    lifetime.throwIfAborted()
    if (owner.isDestroyed() || registry.getSurfaces(pluginId, generation) !== publication)
      throw new Error('Retired plugin page')
    if ([...this.views.values()].filter((view) => view.owner === owner).length >= 8)
      throw new Error('Too many plugin pages')
    let guest: WebContents | undefined
    const deny = (event: Electron.Event) => event.preventDefault()
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false))
    isolated.on('will-download', deny)
    isolated.webRequest.onBeforeRequest(({ url }, answer) => answer({ cancel: url !== src && url !== src + 'model' }))
    isolated.protocol.handle('https', async (request) => {
      if (!guest || lifetime.aborted || request.method !== 'GET') return new Response(null, { status: 403 })
      if (request.url === src)
        return new Response(page.html, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': policy,
            'Cache-Control': 'no-store'
          }
        })
      if (request.url !== src + 'model' || registry.getSurfaces(pluginId, generation) !== publication)
        return new Response(null, { status: 403 })
      try {
        const data = await registry.runPluginOperation(
          pluginId,
          (ctx) => page.read(ctx.signal),
          AbortSignal.any([lifetime, request.signal])
        )
        lifetime.throwIfAborted()
        return Response.json(
          { route: page.request.route, locale: page.request.locale, dark, data },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      } catch {
        return new Response(null, { status: 503 })
      }
    })
    const close = () => {
      if (!this.views.delete(id)) return
      clearTimeout(timer)
      controller.abort()
      owner.removeListener('did-attach-webview', attach)
      owner.removeListener('destroyed', close)
      if (guest && !guest.isDestroyed()) guest.close()
      isolated.removeListener('will-download', deny)
      isolated.protocol.unhandle('https')
      isolated.webRequest.onBeforeRequest(null)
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
      guest.on('will-navigate', deny)
      guest.on('will-frame-navigate', deny)
      guest.on('will-redirect', deny)
      guest.once('render-process-gone', close)
      guest.once('destroyed', close)
      guest.on('did-fail-load', (_event, code, _description, _url, main) => {
        if (main && code !== -3) close()
      })
    }
    this.views.set(id, { windowId, owner, claimed: false, close })
    lifetime.addEventListener('abort', close, { once: true })
    owner.once('destroyed', close)
    owner.on('did-attach-webview', attach)
    return { id, src, partition }
  }
  close(windowId: WindowId, id: string) {
    const view = this.views.get(id)
    if (view?.windowId === windowId) view.close()
  }
}
