import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
}))

import { setupTestDatabase } from '@test-helpers/db'
import { app, session, webContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { browserHistoryService } from '@data/services/BrowserHistoryService'
import { BaseService, Signal } from '@main/core/lifecycle'

import { BrowserSessionService } from '../BrowserSessionService'
import * as browserProfiles from '../import/browserProfiles'
import { createGuest } from './guestFixture'

let events: EventEmitter
let service: BrowserSessionService
beforeEach(async () => {
  events = new EventEmitter()
  vi.spyOn(app, 'on').mockImplementation((event, listener) => {
    events.on(event, listener)
    return app
  })
  vi.spyOn(app, 'removeListener').mockImplementation((event, listener) => {
    events.removeListener(event, listener)
    return app
  })
  vi.useFakeTimers()
  BaseService.resetInstances()
  service = new BrowserSessionService()
  await service._doInit()
})
afterEach(async () => {
  await service._doStop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Browser session ownership', () => {
  it('releases a borrowed debugger only after the last consumer and never closes the page', async () => {
    const { guest, mock } = createGuest()
    const session = await service.acquire(guest, 'annotation', { ownership: 'borrowed' })
    expect(await service.acquire(guest, 'another', { ownership: 'borrowed' })).toBe(session)
    await session.send('Runtime.enable')
    service.release(guest, 'annotation')
    expect(session.isAvailable()).toBe(true)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(service.get(guest.id)).toBe(session)
    await expect(service.acquire(guest, 'mcp', { ownership: 'managed', close: mock.close })).rejects.toThrow(
      'not_allowed'
    )
    service.release(guest, 'another')
    expect(service.get(guest.id)).toBeUndefined()
    expect(mock.debugger.isAttached()).toBe(false)
    expect(mock.isDestroyed()).toBe(false)
  })

  it('waits for WebMCP cancellation before reconnecting to the same borrowed guest', async () => {
    const { guest, mock } = createGuest()
    const previous = await service.acquire(guest, 'old-agent', { ownership: 'borrowed' })
    await previous.send('Runtime.enable')
    const cancellation = new Signal<void>()
    mock.debugger.sendCommand.mockImplementation(async (method) => {
      if (method === 'WebMCP.cancelInvocation') await cancellation
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'document-1' } } }
      return {}
    })
    void previous.cancelWebTool('pending-invocation')
    service.release(guest, 'old-agent')

    const reconnect = service.acquire(guest, 'new-agent', { ownership: 'borrowed' }).then(async (session) => {
      await session.send('Runtime.enable')
      return session
    })
    const annotation = service.acquire(guest, 'annotation', { ownership: 'borrowed' })
    const connected = expect(reconnect).resolves.toMatchObject({ guest })
    cancellation.resolve()
    await connected
    const current = await reconnect
    expect(current.isAvailable()).toBe(true)
    expect(current).not.toBe(previous)
    expect(await annotation).toBe(current)
    service.release(guest, 'new-agent')
    expect(current.isAvailable()).toBe(true)
    service.release(guest, 'annotation')
    expect(mock.debugger.isAttached()).toBe(false)
    expect(mock.isDestroyed()).toBe(false)
  })

  it('reconnects after the bounded cancellation timeout when Chromium does not acknowledge', async () => {
    const { guest, mock } = createGuest()
    const previous = await service.acquire(guest, 'old-agent', { ownership: 'borrowed' })
    await previous.send('Runtime.enable')
    const send = mock.debugger.sendCommand.getMockImplementation()!
    mock.debugger.sendCommand.mockImplementation((method, params) =>
      method === 'WebMCP.cancelInvocation' ? new Promise(() => undefined) : send(method, params)
    )
    void previous.cancelWebTool('pending-invocation')
    service.release(guest, 'old-agent')
    const reconnect = service.acquire(guest, 'new-agent', { ownership: 'borrowed' })
    await vi.advanceTimersByTimeAsync(999)
    expect(service.get(guest.id)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    const current = await reconnect
    await current.send('Runtime.enable')
    expect(current.isAvailable()).toBe(true)
  })

  it.each(['destroy', 'stop'])('rejects a waiting acquisition after %s', async (reason) => {
    const { guest, mock } = createGuest()
    const previous = await service.acquire(guest, 'old-agent', { ownership: 'borrowed' })
    await previous.send('Runtime.enable')
    const cancellation = new Signal<void>()
    mock.debugger.sendCommand.mockImplementation(async (method) => {
      if (method === 'WebMCP.cancelInvocation') await cancellation
      return {}
    })
    void previous.cancelWebTool('pending-invocation')
    service.release(guest, 'old-agent')
    const reconnect = service.acquire(guest, 'new-agent', { ownership: 'borrowed' })
    const rejected = expect(reconnect).rejects.toMatchObject({ code: 'debugger_unavailable' })
    const stopping = reason === 'stop' ? service._doStop() : undefined
    if (reason === 'destroy') mock.close()
    cancellation.resolve()
    await rejected
    await stopping
    expect(service.get(guest.id)).toBeUndefined()
    expect(mock.listenerCount('destroyed')).toBe(0)
  })

  it('evicts the oldest temporary managed tab without counting borrowed pages', async () => {
    const managed = Array.from({ length: 5 }, (_, i) => createGuest(i + 1))
    for (let i = 0; i < 12; i++) await service.acquire(createGuest(100 + i).guest, 'owner', { ownership: 'borrowed' })
    for (const { guest, mock } of managed) {
      await service.acquire(guest, 'owner', { ownership: 'managed', close: mock.close })
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(managed[0].mock.isDestroyed()).toBe(true)
    expect(managed.slice(1).every(({ mock }) => !mock.isDestroyed())).toBe(true)
    expect(service.get(100)).toBeDefined()
  })

  it('rejects acquisitions when the global budget contains only deliverables', async () => {
    for (let i = 0; i < 8; i++) {
      const { guest, mock } = createGuest(i)
      const session = await service.acquire(guest, `owner-${i}`, { ownership: 'managed', close: mock.close })
      session.retention = 'deliverable'
    }
    const { guest, mock } = createGuest(9)
    await expect(service.acquire(guest, 'new', { ownership: 'managed', close: mock.close })).rejects.toThrow(
      'budget_exceeded'
    )
    expect(Array.from({ length: 8 }, (_, i) => service.get(i))).not.toContain(undefined)
  })

  it('rejects a reentrant acquisition during shutdown', async () => {
    const first = createGuest(1)
    const second = createGuest(2)
    let rejected: Promise<unknown> | undefined
    await service.acquire(first.guest, 'owner', {
      ownership: 'managed',
      close: () => {
        rejected = expect(service.acquire(second.guest, 'owner', { ownership: 'borrowed' })).rejects.toMatchObject({
          code: 'debugger_unavailable'
        })
        first.mock.close()
      }
    })
    await service._doStop()
    await rejected
    expect(service.get(2)).toBeUndefined()
    expect(second.mock.listenerCount('destroyed')).toBe(0)
  })

  it('reclaims idle temporary tabs on a real lifecycle timer and cleans up at stop', async () => {
    const temporary = createGuest(1)
    const retained = createGuest(2)
    const borrowed = createGuest(3)
    await service.acquire(temporary.guest, 'owner', { ownership: 'managed', close: temporary.mock.close })
    const retainedSession = await service.acquire(retained.guest, 'owner', {
      ownership: 'managed',
      close: retained.mock.close
    })
    retainedSession.retention = 'deliverable'
    await service.acquire(borrowed.guest, 'owner', { ownership: 'borrowed' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(temporary.mock.isDestroyed()).toBe(true)
    expect(retained.mock.isDestroyed()).toBe(false)
    expect(borrowed.mock.isDestroyed()).toBe(false)
    await service._doStop()
    expect(retained.mock.isDestroyed()).toBe(true)
    expect(borrowed.mock.isDestroyed()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(borrowed.mock.listenerCount('destroyed')).toBe(0)
  })
})

describe('Ordinary browser popup lifecycle', () => {
  it.each([
    ['file:///tmp/private.html', false],
    ['javascript:alert(1)', false],
    ['data:text/html,hello', false],
    ['http://192.168.1.2/page', true],
    ['http://localhost:3000/preview', true]
  ])('validates the page-controlled popup destination %s', (url, allowed) => {
    const { guest, mock } = createGuest(500)
    let handler!: Parameters<Electron.WebContents['setWindowOpenHandler']>[0]
    Object.assign(mock, {
      getType: () => 'webview',
      session: session.fromPartition('persist:agent-browser'),
      isLoadingMainFrame: () => true,
      setWindowOpenHandler: (next: typeof handler) => {
        handler = next
      }
    })
    events.emit('web-contents-created', {}, guest)
    const openTab = vi.mocked(application.get('MainWindowService').openBrowserTab)
    openTab.mockClear()
    expect(handler({ url } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
    expect(openTab.mock.calls.map(([target]) => target)).toEqual(allowed ? [url] : [])
  })

  it('handles guests from any host and stops opening tabs after service shutdown', async () => {
    const { guest, mock } = createGuest(500)
    let handler!: Parameters<Electron.WebContents['setWindowOpenHandler']>[0]
    Object.assign(mock, {
      getType: () => 'webview',
      session: session.fromPartition('persist:agent-browser'),
      isLoadingMainFrame: () => true,
      setWindowOpenHandler: (next: typeof handler) => {
        handler = next
      }
    })
    events.emit('web-contents-created', {}, guest)
    const url = 'https://www.bilibili.com/video/BV1Satr6zETw/?p=2#part'
    const openTab = vi.mocked(application.get('MainWindowService').openBrowserTab)
    openTab.mockClear()
    expect(handler({ url } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
    expect(openTab).toHaveBeenCalledWith(url)
    openTab.mockClear()
    await service._doStop()
    expect(handler({ url } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
    expect(openTab).not.toHaveBeenCalled()
    expect(mock.isDestroyed()).toBe(false)
  })
})

describe('Browser data cleanup', () => {
  setupTestDatabase()

  it('rejects history clearing while an import is active and permits it after the import settles', async () => {
    Object.assign(session.fromPartition('persist:agent-browser'), {
      cookies: { flushStore: vi.fn().mockResolvedValue(undefined) },
      flushStorageData: vi.fn()
    })
    browserHistoryService.record({ url: 'https://example.com/', title: 'Existing visit', visitedAt: 1 })
    let complete!: (profiles: Awaited<ReturnType<typeof browserProfiles.listBrowserProfiles>>) => void
    vi.spyOn(browserProfiles, 'listBrowserProfiles').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    const importing = service.runImport({
      sourceId: 'chrome:Default',
      history: true,
      cookies: false,
      localStorage: false,
      domains: []
    })
    await expect(service.clearData('history')).rejects.toThrow('not_allowed')
    expect(browserHistoryService.list({ offset: 0, limit: 10 }).items.map(({ title }) => title)).toEqual([
      'Existing visit'
    ])
    complete([])
    await expect(importing).rejects.toThrow('Browser profile is no longer available')
    await service.clearData('history')
    expect(browserHistoryService.list({ offset: 0, limit: 10 }).items).toEqual([])
  })

  it('accepts browser data operations again after a lifecycle restart', async () => {
    browserHistoryService.record({ url: 'https://example.com/', title: 'Existing visit', visitedAt: 1 })
    await service._doStop()
    await service._doInit()
    await service.clearData('history')
    expect(browserHistoryService.list({ offset: 0, limit: 10 }).items).toEqual([])
  })

  it('clears rebuildable agent-browser caches while preserving persistent website data', async () => {
    const profile = session.fromPartition('persist:agent-browser')
    const data = new Set(['http', 'cacheStorage', 'shader', 'code', 'cookies', 'indexedDB', 'localStorage'])
    vi.spyOn(profile, 'clearCache').mockImplementation(async () => {
      data.delete('http')
    })
    vi.spyOn(profile, 'clearData').mockImplementation(async ({ dataTypes } = {}) => {
      if (dataTypes?.includes('cache')) {
        for (const cache of ['http', 'cacheStorage', 'shader']) data.delete(cache)
      } else {
        data.clear()
      }
    })
    vi.spyOn(profile, 'clearCodeCaches').mockImplementation(async () => {
      data.delete('code')
    })
    vi.spyOn(profile, 'clearStorageData').mockImplementation(async () => {
      data.clear()
    })

    await service.clearData('cache')

    expect([...data]).toEqual(['cookies', 'indexedDB', 'localStorage'])
  })

  it.each(['cache', 'history'] as const)('clears %s and cancels pending favicon writes', async (kind) => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aetkAAAAASUVORK5CYII=',
      'base64'
    )
    const cache = application.get('CacheService')
    cache.setPersist('browser.favicons', { 'https://example.com': `data:image/png;base64,${png.toString('base64')}` })
    browserHistoryService.record({ url: 'https://example.com', title: 'Keep this visit', visitedAt: 1 })
    const profile = session.fromPartition('persist:agent-browser')
    let complete!: (response: Response) => void
    let signal!: AbortSignal
    vi.mocked(profile.fetch).mockImplementationOnce((_url, options) => {
      signal = options!.signal!
      return new Promise<Response>((resolve) => {
        complete = resolve
      })
    })
    const { guest, mock } = createGuest(501)
    Object.assign(mock, { getType: () => 'webview', session: profile, isLoadingMainFrame: () => true })
    events.emit('web-contents-created', {}, guest)
    mock.emit('page-favicon-updated', {}, ['https://example.com/icon.png'])
    const clearing = service.clearData(kind)
    const cancelled = signal.aborted
    complete(new Response(png))
    await clearing

    expect(cancelled).toBe(true)
    expect(cache.getPersist('browser.favicons')).toEqual({})
    expect(browserHistoryService.list({ offset: 0, limit: 10 }).items.map(({ title }) => title)).toEqual(
      kind === 'history' ? [] : ['Keep this visit']
    )

    vi.mocked(profile.fetch).mockResolvedValueOnce(new Response(png))
    mock.emit('page-favicon-updated', {}, ['https://example.com/new-icon.png'])
    await vi.waitFor(() =>
      expect(cache.getPersist('browser.favicons')['https://example.com']).toMatch(/^data:image\/png;base64,/)
    )
  })
})

describe('Browser site info IPC helpers', () => {
  it('returns sorted cookies for http(s) guests and rejects non-web URLs', async () => {
    const cookiesGet = vi.fn().mockResolvedValue([
      { name: 'z_session', value: '1', domain: '.github.com', path: '/', secure: true, httpOnly: true, session: true },
      { name: 'a_pref', value: 'dark', domain: 'github.com', path: '/', secure: true, httpOnly: false, session: false }
    ] as Electron.Cookie[])
    const { guest, mock } = createGuest(610)
    Object.assign(mock, {
      session: { cookies: { get: cookiesGet } },
      getURL: vi.fn(() => 'https://github.com/trending')
    })
    vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 610 ? guest : undefined))

    const summary = await service.getSiteData(610)
    expect(summary).toEqual({
      origin: 'https://github.com',
      cookieCount: 2,
      cookies: [
        expect.objectContaining({ name: 'a_pref', domain: 'github.com', session: false }),
        expect.objectContaining({ name: 'z_session', domain: '.github.com', httpOnly: true, session: true })
      ]
    })

    mock.getURL.mockReturnValue('about:blank')
    await expect(service.getSiteData(610)).resolves.toBeNull()
    await expect(service.getSiteData(9999)).resolves.toBeNull()
  })

  it('clears origin storage and remaining cookies for the active guest', async () => {
    const clearStorageSpy = vi.fn().mockResolvedValue(undefined)
    const removeSpy = vi.fn().mockResolvedValue(undefined)
    const flushCookiesSpy = vi.fn().mockResolvedValue(undefined)
    const flushStorageSpy = vi.fn()
    const { guest, mock } = createGuest(611)
    Object.assign(mock, {
      session: {
        clearStorageData: clearStorageSpy,
        flushStorageData: flushStorageSpy,
        cookies: {
          get: vi
            .fn()
            .mockResolvedValue([
              { name: '_gh_sess', value: 'abc', domain: '.github.com', path: '/', secure: true, httpOnly: true }
            ] as Electron.Cookie[]),
          remove: removeSpy,
          flushStore: flushCookiesSpy
        }
      },
      getURL: vi.fn(() => 'https://github.com/explore')
    })
    vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 611 ? guest : undefined))

    await expect(service.clearSiteData(611)).resolves.toEqual({ cleared: true, origin: 'https://github.com' })
    expect(clearStorageSpy).toHaveBeenCalledWith({ origin: 'https://github.com' })
    expect(removeSpy).toHaveBeenCalledWith('https://github.com/', '_gh_sess')
    expect(flushCookiesSpy).toHaveBeenCalled()
    expect(flushStorageSpy).toHaveBeenCalled()
  })

  it('forwards native security-state-changed events to the host window', async () => {
    const profile = session.fromPartition('persist:agent-browser')
    const hostWc = { isDestroyed: () => false } as unknown as Electron.WebContents
    const send = vi.fn()
    const baseGet = Object.getPrototypeOf(application).get
    const getSpy = vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'WindowManager') return { getWindowIdByWebContents: vi.fn(() => 'main') } as any
      if (name === 'IpcApiService') return { send } as any
      return baseGet.call(application, name)
    }) as typeof application.get)
    try {
      const { guest, mock } = createGuest(612)
      Object.assign(mock, {
        getType: () => 'webview',
        session: profile,
        isLoadingMainFrame: () => true,
        hostWebContents: hostWc,
        getSecurityState: () => ({
          level: 'secure',
          schemeIsCryptographic: true,
          certStatus: [],
          displayedMixedContent: false,
          ranMixedContent: false,
          maliciousContentStatus: 'none'
        })
      })
      events.emit('web-contents-created', {}, guest)
      const nextState = {
        level: 'warning',
        schemeIsCryptographic: true,
        certStatus: ['date-invalid'],
        displayedMixedContent: true,
        ranMixedContent: false,
        maliciousContentStatus: 'none'
      }
      mock.emit('security-state-changed', {}, nextState)

      expect(send).toHaveBeenCalledWith('main', 'browser.security.state', {
        webviewId: 612,
        state: nextState
      })
    } finally {
      getSpy.mockRestore()
    }
  })

  it('delegates showCertificateViewer to the native guest method and handles missing guests', () => {
    const showCertificateViewer = vi.fn(() => true)
    const { guest, mock } = createGuest(613)
    Object.assign(mock, { showCertificateViewer })
    vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 613 ? guest : undefined))

    expect(service.showCertificateViewer(613)).toBe(true)
    expect(showCertificateViewer).toHaveBeenCalledTimes(1)
    expect(service.showCertificateViewer(9999)).toBe(false)
  })

  it('forwards runtime permission requests to the host window and clears prompt on response', async () => {
    const profile = session.fromPartition('persist:agent-browser')
    let requestHandler: NonNullable<Parameters<Electron.Session['setPermissionRequestHandler']>[0]> | null = null
    vi.spyOn(profile, 'setPermissionRequestHandler').mockImplementation((h) => {
      requestHandler = h
    })

    BaseService.resetInstances()
    const freshService = new BrowserSessionService()
    await freshService._doInit()

    const hostWc = { isDestroyed: () => false } as unknown as Electron.WebContents
    const send = vi.fn()
    const baseGet = Object.getPrototypeOf(application).get
    const getSpy = vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'WindowManager') return { getWindowIdByWebContents: vi.fn(() => 'main') } as any
      if (name === 'IpcApiService') return { send } as any
      return baseGet.call(application, name)
    }) as typeof application.get)

    try {
      const { guest, mock } = createGuest(614)
      Object.assign(mock, {
        session: profile,
        hostWebContents: hostWc,
        getURL: () => 'https://example.com/'
      })
      vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 614 ? guest : undefined))

      const reqCb = vi.fn()
      requestHandler!(guest, 'notifications', reqCb, { requestingUrl: 'https://example.com/', isMainFrame: true })

      expect(send).toHaveBeenCalledWith(
        'main',
        'browser.permissions.prompt',
        expect.objectContaining({
          webviewId: 614,
          origin: 'https://example.com',
          permissions: ['notifications']
        })
      )

      const prompt = send.mock.calls[0][2]
      expect(freshService.getPendingPermissionPrompts(614)).toEqual([prompt])
      expect(freshService.respondToPermissionPrompt(prompt.requestId, 'allow')).toBe(true)
      expect(reqCb).toHaveBeenCalledWith(true)
      expect(freshService.getPendingPermissionPrompts(614)).toEqual([])
      expect(send).toHaveBeenCalledWith('main', 'browser.permissions.prompt_cleared', {
        requestId: prompt.requestId,
        webviewId: 614
      })
    } finally {
      getSpy.mockRestore()
      await freshService._doStop()
    }
  })

  it('rejects permission queries and mutations for non-AgentBrowser partitions', () => {
    const previewProfile = session.fromPartition('persist:agent-dev-preview')
    const { guest, mock } = createGuest(615)
    Object.assign(mock, {
      session: previewProfile,
      getURL: () => 'http://localhost:5173/'
    })
    vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 615 ? guest : undefined))

    expect(service.getSitePermissions(615)).toBeNull()
    expect(service.setSitePermission(615, 'geolocation', 'allow')).toBeNull()
    expect(service.resetSitePermissions(615)).toBeNull()
    expect(service.getPendingPermissionPrompts(615)).toEqual([])
  })

  it('routes cross-origin download approvals through ToolApproval and supports list/respond', async () => {
    const profile = session.fromPartition('persist:agent-browser')
    let policyHandler: ((details: any) => Promise<any>) | null = null
    const prevSetDownloadPolicyHandler = (profile as any).setDownloadPolicyHandler
    ;(profile as any).setDownloadPolicyHandler = (h: any) => {
      policyHandler = h
    }

    BaseService.resetInstances()
    const freshService = new BrowserSessionService()
    await freshService._doInit()

    const hostWc = { isDestroyed: () => false } as unknown as Electron.WebContents
    const send = vi.fn()
    const baseGet = Object.getPrototypeOf(application).get
    const getSpy = vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'WindowManager') return { getWindowIdByWebContents: vi.fn(() => 'main') } as any
      if (name === 'IpcApiService') return { send, broadcast: vi.fn() } as any
      return baseGet.call(application, name)
    }) as typeof application.get)

    const tempDownloadsDir = mkdtempSync(path.join(os.tmpdir(), 'cherry-bss-dl-'))
    const prevGetPath = (application as any).getPath
    ;(application as any).getPath = vi.fn((key: string) =>
      key === 'feature.browser.downloads' ? tempDownloadsDir : prevGetPath?.(key)
    )

    const { guest, mock } = createGuest(616)
    Object.assign(mock, {
      session: profile,
      hostWebContents: hostWc,
      getURL: () => 'https://app.example.com/'
    })
    vi.spyOn(webContents, 'fromId').mockImplementation((id) => (id === 616 ? guest : undefined))

    try {
      await freshService.acquire(guest, 'owner-1', {
        ownership: 'borrowed',
        kind: 'browser'
      } as any)

      const pendingDecisionPromise = policyHandler!({
        guid: 'guid-approval-1',
        url: 'https://other.example.org/report.pdf',
        urlChain: ['https://other.example.org/report.pdf'],
        suggestedFilename: 'report.pdf',
        mimeType: 'application/pdf',
        totalBytes: 512,
        webContentsId: 616,
        dangerType: 'not-dangerous',
        insecureStatus: 'safe'
      })

      await vi.waitFor(() => {
        expect(freshService.listPendingDownloadApprovals('main')).toHaveLength(1)
      })
      const pending = freshService.listPendingDownloadApprovals('main')[0]
      expect(pending.url).toBe('https://other.example.org/report.pdf')
      expect(freshService.respondToDownloadApproval(pending.approvalId, false, 'other-window')).toBe(false)
      expect(freshService.respondToDownloadApproval(pending.approvalId, true, 'main')).toBe(true)

      const decision = await pendingDecisionPromise
      expect(decision.action).toBe('allow')
      expect(decision.savePath).toBe(path.join(tempDownloadsDir, 'report.pdf'))
    } finally {
      ;(application as any).getPath = prevGetPath
      rmSync(tempDownloadsDir, { recursive: true, force: true })
      getSpy.mockRestore()
      await freshService._doStop()
      if (prevSetDownloadPolicyHandler === undefined) {
        delete (profile as any).setDownloadPolicyHandler
      } else {
        ;(profile as any).setDownloadPolicyHandler = prevSetDownloadPolicyHandler
      }
    }
  })

  it('correlates extension shell tabs via registerExtensionShellTab, ignores subframe nav, dispatches tab actions, and gates credential approval', async () => {
    const profile = session.fromPartition('persist:agent-browser')
    let activeDelegate = null as Record<string, (...args: unknown[]) => unknown> | null
    const extensionsMock = Object.assign(new EventEmitter(), {
      setBrowserDelegate: vi.fn((delegate) => {
        activeDelegate = delegate
      }),
      registerTab: vi.fn(),
      unregisterTab: vi.fn(),
      getAllExtensions: vi.fn(() => []),
      isExtensionEnabled: vi.fn(() => true),
      getPermissions: vi.fn(() => ({ apis: [], hosts: [] })),
      setExtensionEnabled: vi.fn(async () => {}),
      getActionState: vi.fn(() => ({ title: '', badgeText: '', badgeBgColor: '', badgeTextColor: '', enabled: true })),
      triggerAction: vi.fn(async () => ({})),
      installCrx: vi.fn()
    })
    const prevExtensions = (profile as any).extensions
    ;(profile as any).extensions = extensionsMock

    BaseService.resetInstances()
    const freshService = new BrowserSessionService()
    await freshService._doInit()

    const hostWc = { isDestroyed: () => false } as unknown as Electron.WebContents
    const send = vi.fn()
    let tabCounter = 0
    const openBrowserTab = vi.fn(() => `shell-tab-${++tabCounter}`)
    const baseGet = Object.getPrototypeOf(application).get
    const getSpy = vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'WindowManager') return { getWindowIdByWebContents: vi.fn(() => 'main') } as any
      if (name === 'IpcApiService') return { send, broadcast: vi.fn() } as any
      if (name === 'MainWindowService') return { openBrowserTab } as any
      return baseGet.call(application, name)
    }) as typeof application.get)

    const { guest: decoyGuest, mock: decoyMock } = createGuest(701)
    Object.assign(decoyMock, {
      getType: () => 'webview',
      session: profile,
      hostWebContents: hostWc,
      isLoadingMainFrame: () => true
    })
    const { guest: extGuest, mock: extMock } = createGuest(702)
    Object.assign(extMock, {
      getType: () => 'webview',
      session: profile,
      hostWebContents: hostWc,
      isLoadingMainFrame: () => true,
      focus: vi.fn()
    })

    try {
      // Untracked guest cannot return true for closeTab / activateTab (#5).
      events.emit('web-contents-created', {}, decoyGuest)
      expect(activeDelegate?.closeTab(701)).toBe(false)
      expect(activeDelegate?.activateTab(701)).toBe(false)

      // Open extension tab in background and verify unrelated guest creation does not resolve waiter (#3, #6).
      const createdPromise = activeDelegate!.createTab({
        url: 'https://docs.example.com/',
        active: false
      }) as Promise<number>
      expect(openBrowserTab).toHaveBeenCalledWith('https://docs.example.com/', { active: false })

      events.emit('web-contents-created', {}, extGuest)
      freshService.registerExtensionShellTab('shell-tab-1', 702, 'main')
      await expect(createdPromise).resolves.toBe(702)

      // Subframe chrome-extension:// navigation must NOT unregister parent main-frame tab (#4).
      extensionsMock.unregisterTab.mockClear()
      extMock.emit('did-start-navigation', {}, 'chrome-extension://id/frame.html', false, false)
      expect(extensionsMock.unregisterTab).not.toHaveBeenCalled()
      extMock.emit('did-start-navigation', {}, 'chrome-extension://id/options.html', false, true)
      expect(extensionsMock.unregisterTab).toHaveBeenCalledWith(extGuest)

      // Navigating back from an extension page to https:// must re-register the tab even if getURL() lags.
      extensionsMock.registerTab.mockClear()
      extGuest.getURL = () => 'chrome-extension://id/options.html'
      extMock.emit('did-start-navigation', {}, 'https://example.com/landing', false, true)
      expect(extensionsMock.registerTab).toHaveBeenCalledWith(extGuest, expect.any(Object))
      extensionsMock.registerTab.mockClear()
      extMock.emit('did-navigate', {}, 'https://example.com/landing')
      expect(extensionsMock.registerTab).toHaveBeenCalledWith(extGuest, expect.any(Object))

      // Registered shell tab routes closeTab / activateTab through browser.tab.action IPC (#5).
      expect(activeDelegate?.activateTab(702)).toBe(true)
      expect(send).toHaveBeenCalledWith('main', 'browser.tab.action', {
        action: 'activate',
        webviewId: 702,
        shellTabId: 'shell-tab-1'
      })
      expect(activeDelegate?.closeTab(702)).toBe(true)
      expect(send).toHaveBeenCalledWith('main', 'browser.tab.action', {
        action: 'close',
        webviewId: 702,
        shellTabId: 'shell-tab-1'
      })

      // Credential fill approval registers with ToolApproval and requires matching window to respond (P1).
      const approvalPromise = freshService.requestCredentialFillApproval({
        webContentsId: 702,
        origin: 'https://app.example.com',
        credentialId: 'cred-1',
        username: 'alice'
      })
      await vi.waitFor(() => {
        expect(freshService.listPendingCredentialApprovals('main')).toHaveLength(1)
      })
      const pendingCred = freshService.listPendingCredentialApprovals('main')[0]
      expect(freshService.respondToCredentialApproval(pendingCred.approvalId, false, 'other-win')).toBe(false)
      expect(freshService.respondToCredentialApproval(pendingCred.approvalId, true, 'main')).toBe(true)
      await expect(approvalPromise).resolves.toBe(true)
    } finally {
      getSpy.mockRestore()
      await freshService._doStop()
      if (prevExtensions === undefined) {
        delete (profile as any).extensions
      } else {
        ;(profile as any).extensions = prevExtensions
      }
    }
  })
})
