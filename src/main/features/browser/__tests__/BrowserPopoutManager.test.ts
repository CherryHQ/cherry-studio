import { MockApplicationUtils } from '@test-mocks/main/application'
import { screen, session, webContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { WindowType } from '@main/core/window/types'
import { browserRequestSchemas } from '@shared/ipc/schemas/browser'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { BrowserPopoutManager } from '../BrowserPopoutManager'
import { createGuest } from './guestFixture'
import { createPopoutHarness, popoutDisplay, popoutInput } from './popoutFixture'

vi.mock('@main/core/platform', () => ({ isWin: true }))
vi.mock('electron', () => {
  const sessions = new Map<string, object>()
  return {
    session: {
      fromPartition: (partition: string) => {
        if (!sessions.has(partition)) sessions.set(partition, {})
        return sessions.get(partition)
      }
    },
    screen: { getDisplayMatching: vi.fn(), getAllDisplays: vi.fn(), getPrimaryDisplay: vi.fn() },
    webContents: { fromId: vi.fn() }
  }
})

describe('BrowserPopoutManager', () => {
  let harness: ReturnType<typeof createPopoutHarness>
  let manager: BrowserPopoutManager
  let subscription: ReturnType<BrowserPopoutManager['init']>
  const screenshotChat = { hasMatchingTarget: vi.fn(), deliverPngToTarget: vi.fn() }
  const ipc = () => vi.mocked(application.get('IpcApiService').send)

  const attach = (id: string, profile = WebviewSecurityProfile.AgentBrowser as WebviewSecurityProfile) => {
    const window = harness.windows.get(id)!
    const fixture = createGuest()
    fixture.mock.getType.mockReturnValue('webview')
    Object.assign(fixture.mock, {
      hostWebContents: window.webContents,
      session: session.fromPartition(getWebviewPartition(profile))
    })
    window.webContents.emit('did-attach-webview', {}, fixture.guest)
    return fixture
  }

  beforeEach(() => {
    vi.clearAllMocks()
    const display = popoutDisplay as Electron.Display
    vi.mocked(screen.getDisplayMatching).mockReturnValue(display)
    vi.mocked(screen.getPrimaryDisplay).mockReturnValue(display)
    vi.mocked(screen.getAllDisplays).mockReturnValue([display])
    screenshotChat.hasMatchingTarget.mockReset().mockReturnValue(true)
    screenshotChat.deliverPngToTarget.mockReset().mockResolvedValue(true)
    harness = createPopoutHarness()
    MockApplicationUtils.setService('WindowManager', harness.manager)
    MockApplicationUtils.setService('SubWindowService', { createWindow: harness.createSubWindow })
    MockApplicationUtils.setService('MainWindowService', { attachBrowserWebviewSecurityProfiles: vi.fn() })
    MockApplicationUtils.setService('ScreenshotChatService', screenshotChat)
    application.get('CacheService').deletePersist('browser.popout.bounds')
    manager = new BrowserPopoutManager(vi.fn())
    subscription = manager.init()
  })

  afterEach(() => {
    Object.assign(application, { isQuitting: false })
    subscription.dispose()
    manager.dispose()
    MockApplicationUtils.resetServices()
  })

  it('keeps two pages separate, deduplicates a repeated open and restores each guest snapshot once in reverse order', () => {
    const input = popoutInput('session-a', 'page-a')
    const a = manager.open(input, 'source')
    expect(manager.open(input, 'source')).toEqual({ windowId: a.windowId, reused: true })
    const b = manager.open({ ...popoutInput('topic-b', 'page-b'), scope: 'topic' }, 'source')
    expect(harness.createSubWindow).toHaveBeenCalledTimes(2)
    expect(a.windowId).not.toBe(b.windowId)
    expect(harness.createSubWindow.mock.calls[0][0]).toMatchObject({
      url: '/app/browser?url=https%3A%2F%2Fpopout.example%2Finitial',
      browserPopout: { scope: 'agent', sessionId: 'session-a', pageId: 'page-a', securityProfile: 'agent-browser' }
    })
    harness.source.show.mockClear()
    harness.source.focus.mockClear()
    harness.source.isMinimized.mockReturnValue(true)

    const first = attach(a.windowId)
    const second = attach(b.windowId)
    first.mock.emit('did-navigate', {}, 'https://first.example/redirected')
    first.mock.emit('did-navigate-in-page', {}, 'https://ignored.example', false)
    first.mock.emit('page-title-updated', {}, 'First page')
    second.mock.emit('did-navigate-in-page', {}, 'https://second.example/spa#tab', true)
    first.mock.getURL.mockImplementation(() => {
      throw new Error('Guest was destroyed')
    })
    second.mock.getURL.mockImplementation(() => {
      throw new Error('Guest was destroyed')
    })

    const secondWindow = harness.windows.get(b.windowId)!
    secondWindow.emit('close')
    harness.complete(b.windowId)
    harness.close(a.windowId)
    harness.complete(a.windowId)

    expect(ipc().mock.calls).toEqual([
      [
        'source',
        'browser.popout.redocked',
        expect.objectContaining({
          scope: 'topic',
          sessionId: 'topic-b',
          pageId: 'page-b',
          url: 'https://second.example/spa#tab',
          focusSource: false
        })
      ],
      [
        'source',
        'browser.popout.redocked',
        expect.objectContaining({
          scope: 'agent',
          sessionId: 'session-a',
          pageId: 'page-a',
          url: 'https://first.example/redirected',
          title: 'First page',
          focusSource: false
        })
      ]
    ])
    expect(harness.source.show).not.toHaveBeenCalled()
    expect(harness.source.restore).not.toHaveBeenCalled()
    expect(harness.source.focus).not.toHaveBeenCalled()
    expect(first.mock.listenerCount('did-navigate')).toBe(0)
    expect(second.mock.listenerCount('did-navigate-in-page')).toBe(0)
  })

  it('explicitly redocks to the original minimized source and updates a replaced guest profile', () => {
    const { windowId } = manager.open(popoutInput('session-a'), 'source')
    const obsolete = attach(windowId)
    const preview = attach(windowId, WebviewSecurityProfile.AgentDevPreview)
    preview.mock.emit('did-navigate', {}, 'http://localhost:3000/preview')
    obsolete.mock.emit('did-navigate', {}, 'https://ignored.example')
    obsolete.mock.close()
    harness.source.isMinimized.mockReturnValue(true)

    manager.redock(windowId, true)

    expect(harness.manager.close).toHaveBeenCalledWith(windowId)
    expect(harness.source.restore).toHaveBeenCalledOnce()
    expect(harness.source.show).toHaveBeenCalledOnce()
    expect(harness.source.focus).toHaveBeenCalledOnce()
    expect(ipc()).toHaveBeenCalledExactlyOnceWith(
      'source',
      'browser.popout.redocked',
      expect.objectContaining({
        url: 'http://localhost:3000/preview',
        securityProfile: WebviewSecurityProfile.AgentDevPreview,
        focusSource: true
      })
    )
  })

  it('uses the live main window as a silent fallback after losing a detached source', () => {
    harness = createPopoutHarness('source', WindowType.SubWindow)
    MockApplicationUtils.setService('WindowManager', harness.manager)
    MockApplicationUtils.setService('SubWindowService', { createWindow: harness.createSubWindow })
    subscription.dispose()
    subscription = manager.init()
    const main = createPopoutHarness('main').source
    harness.windows.set('main', main)
    vi.spyOn(harness.manager, 'getWindowsByType').mockReturnValue([main])
    const { windowId } = manager.open(popoutInput('session-a'), 'source')
    harness.close('source')

    harness.close(windowId)

    expect(ipc()).toHaveBeenCalledExactlyOnceWith(
      'main',
      'browser.popout.redocked',
      expect.objectContaining({
        sessionId: 'session-a',
        focusSource: false
      })
    )
    expect(main.show).not.toHaveBeenCalled()
  })

  it('restores outer bounds twice on Windows, maximizes after show and persists only geometry on quit', () => {
    const saved = { x: 40, y: 60, width: 1020, height: 705 }
    const cache = application.get('CacheService')
    cache.setPersist('browser.popout.bounds', { byDisplay: { '1': { ...saved, isMaximized: true } } })
    const { windowId } = manager.open(popoutInput('session-a'), 'source')
    const window = harness.windows.get(windowId)!
    expect(window.setBounds.mock.calls).toEqual([[saved], [saved]])
    expect(window.setBounds).toHaveBeenCalledBefore(window.show)
    expect(window.show).toHaveBeenCalledBefore(window.maximize)

    window.bounds = { x: 0, y: 0, width: 0, height: 0 }
    window.emit('resize')
    Object.assign(application, { isQuitting: true })
    harness.close(windowId)
    expect(cache.getPersist('browser.popout.bounds')).toEqual({
      lastDisplayId: '1',
      byDisplay: { '1': { ...saved, isMaximized: true } }
    })
    expect(ipc()).not.toHaveBeenCalled()
    expect(harness.source.show).not.toHaveBeenCalled()
  })

  it('rejects a foreign guest and unsupported preview URL before creating a window', () => {
    const { mock, guest } = createGuest(12)
    mock.getType.mockReturnValue('webview')
    vi.mocked(webContents.fromId).mockReturnValue(guest)
    expect(() => manager.open({ ...popoutInput('session-a'), webviewId: 12 }, 'source')).toThrow('not_allowed')
    expect(() =>
      manager.open(
        {
          ...popoutInput('session-a'),
          securityProfile: WebviewSecurityProfile.AgentDevPreview
        },
        'source'
      )
    ).toThrow('not_allowed')
    expect(harness.createSubWindow).not.toHaveBeenCalled()
  })

  it('reopens the committed URL of a source guest in the same session profile', () => {
    const { mock, guest } = createGuest(12)
    mock.getType.mockReturnValue('webview')
    mock.getURL.mockReturnValue('https://popout.example/redirected')
    Object.assign(mock, {
      hostWebContents: harness.source.webContents,
      session: session.fromPartition(getWebviewPartition(WebviewSecurityProfile.AgentBrowser))
    })
    vi.mocked(webContents.fromId).mockReturnValue(guest)

    manager.open({ ...popoutInput('session-a'), webviewId: 12 }, 'source')
    expect(harness.createSubWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/app/browser?url=https%3A%2F%2Fpopout.example%2Fredirected',
        browserPopout: expect.objectContaining({ securityProfile: WebviewSecurityProfile.AgentBrowser })
      })
    )
  })

  it('delivers annotations and current guest selection only to the matching source conversation', async () => {
    const { windowId } = manager.open(popoutInput('session-a'), 'source')
    const { guest } = attach(windowId)
    const share = browserRequestSchemas['browser.popout.share'].input.parse({
      kind: 'annotation',
      updated: true,
      annotation: {
        id: '11c1ce51-38a6-4e3b-9275-29bb44d6eeed',
        comment: 'Clarify the primary action',
        element: { selector: '#submit', tagName: 'button', text: 'Submit', ariaLabel: null, role: null }
      },
      page: { url: 'https://example.com', title: 'A' }
    })
    await expect(manager.share(windowId, share)).resolves.toEqual({ status: 'delivered' })
    manager.shareSelection(guest, ' Selected excerpt ')
    expect(screenshotChat.hasMatchingTarget).toHaveBeenCalledWith('source', 'agent-session:session-a')
    expect(ipc().mock.calls).toEqual([
      ['source', 'browser.popout.shared', { scope: 'agent', sessionId: 'session-a', payload: share }],
      [
        'source',
        'browser.popout.shared',
        { scope: 'agent', sessionId: 'session-a', payload: { kind: 'quote', text: 'Selected excerpt' } }
      ]
    ])
    screenshotChat.hasMatchingTarget.mockReturnValue(false)
    await expect(manager.share(windowId, share)).resolves.toEqual({
      status: 'unavailable',
      reason: 'target_unavailable'
    })
    expect(manager.getSelectionContext(guest)).toEqual({ enabled: false })
    manager.shareSelection(guest, 'Selected excerpt')
    expect(ipc()).toHaveBeenCalledTimes(2)
  })

  it('captures and passes the guest PNG without focusing its source window', async () => {
    vi.spyOn(application.get('PreferenceService'), 'get').mockReturnValue(true)
    const { windowId } = manager.open({ ...popoutInput('topic-a'), scope: 'topic' }, 'source')
    const { mock } = attach(windowId)
    const png = Buffer.from('PNG')
    Object.assign(mock, { capturePage: vi.fn().mockResolvedValue({ isEmpty: () => false, toPNG: () => png }) })

    await expect(manager.share(windowId, { kind: 'screenshot' })).resolves.toEqual({ status: 'delivered' })
    expect(screenshotChat.deliverPngToTarget).toHaveBeenCalledExactlyOnceWith('source', 'topic-a', png, '', {
      focusTargetWindow: false
    })
    expect(harness.source.focus).not.toHaveBeenCalled()
    vi.mocked(application.get('PreferenceService').get).mockRestore()
  })

  it('drops a captured PNG if the guest was destroyed before capture completes', async () => {
    vi.spyOn(application.get('PreferenceService'), 'get').mockReturnValue(true)
    const { windowId } = manager.open(popoutInput('session-a'), 'source')
    const { mock } = attach(windowId)
    let complete!: (image: Partial<Electron.NativeImage>) => void
    Object.assign(mock, {
      capturePage: () =>
        new Promise((resolve) => {
          complete = resolve
        })
    })
    const capturing = manager.share(windowId, { kind: 'screenshot' })
    mock.close()
    complete({ isEmpty: () => false })
    await expect(capturing).resolves.toEqual({ status: 'unavailable', reason: 'guest_unavailable' })
    expect(screenshotChat.deliverPngToTarget).not.toHaveBeenCalled()
    vi.mocked(application.get('PreferenceService').get).mockRestore()
  })
})
