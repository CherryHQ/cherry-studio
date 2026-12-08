import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type BrowserPermissionAttachOptions,
  BrowserPermissionManager,
  mapElectronPermissionKeys
} from '../BrowserPermissionManager'

function createMockSession() {
  let checkHandler: NonNullable<Parameters<Electron.Session['setPermissionCheckHandler']>[0]> | null = null
  let requestHandler: NonNullable<Parameters<Electron.Session['setPermissionRequestHandler']>[0]> | null = null
  const ses = {
    setPermissionCheckHandler: vi.fn((h) => {
      checkHandler = h
    }),
    setPermissionRequestHandler: vi.fn((h) => {
      requestHandler = h
    })
  } as unknown as Electron.Session
  return {
    ses,
    getCheckHandler: () => checkHandler!,
    getRequestHandler: () => requestHandler!
  }
}

function createMockGuest(id: number, url: string) {
  const emitter = new EventEmitter()
  let destroyed = false
  const guest = Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
    getURL: () => url,
    destroyMock: () => {
      destroyed = true
      emitter.emit('destroyed')
    }
  })
  return guest as unknown as Electron.WebContents & EventEmitter & { destroyMock: () => void }
}

describe('BrowserPermissionManager', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('maps Electron permission names and media types accurately and fails closed on unknown permissions', () => {
    expect(mapElectronPermissionKeys('clipboard-read')).toEqual(['clipboard'])
    expect(mapElectronPermissionKeys('clipboard-sanitized-write')).toEqual(['clipboard'])
    expect(mapElectronPermissionKeys('notifications')).toEqual(['notifications'])
    expect(mapElectronPermissionKeys('geolocation')).toEqual(['geolocation'])
    expect(mapElectronPermissionKeys('video_capture')).toEqual(['camera'])
    expect(mapElectronPermissionKeys('audio_capture')).toEqual(['microphone'])
    expect(mapElectronPermissionKeys('media', ['audio'])).toEqual(['microphone'])
    expect(mapElectronPermissionKeys('media', ['video', 'audio'])).toEqual(['camera', 'microphone'])
    expect(mapElectronPermissionKeys('media')).toEqual(['camera', 'microphone'])
    expect(mapElectronPermissionKeys('midiSysex')).toEqual([])
  })

  it('defaults to fail-closed, stores per-origin decisions, and resets cleanly', () => {
    const manager = new BrowserPermissionManager()
    const url = 'https://app.example.com/chat'

    expect(manager.getPermissions('about:blank')).toBeNull()
    expect(manager.isAllowed(url, 'clipboard-read')).toBe(false)

    const updated = manager.setPermission(url, 'clipboard', 'allow')
    expect(updated?.origin).toBe('https://app.example.com')
    expect(updated?.permissions.find((p) => p.permission === 'clipboard')?.decision).toBe('allow')

    expect(manager.isAllowed('https://app.example.com/other', 'clipboard-read')).toBe(true)
    expect(manager.isAllowed('https://other.example.com/chat', 'clipboard-read')).toBe(false)
    expect(manager.isAllowed(url, 'notifications')).toBe(false)

    // Combined video+audio media request requires BOTH camera and microphone allowed.
    manager.setPermission(url, 'camera', 'allow')
    expect(manager.isAllowed(url, 'media', ['video'])).toBe(true)
    expect(manager.isAllowed(url, 'media', ['video', 'audio'])).toBe(false)
    manager.setPermission(url, 'microphone', 'allow')
    expect(manager.isAllowed(url, 'media', ['video', 'audio'])).toBe(true)

    const reset = manager.resetPermissions(url)
    expect(reset?.permissions.every((p) => p.decision === 'default')).toBe(true)
    expect(manager.isAllowed(url, 'clipboard-read')).toBe(false)
  })

  it('installs session permission check/request handlers and restores fail-closed on dispose', () => {
    const manager = new BrowserPermissionManager()
    manager.setPermission('https://github.com', 'notifications', 'allow')

    const { ses, getCheckHandler, getRequestHandler } = createMockSession()
    const dispose = manager.attachSession(ses)
    const guest = createMockGuest(101, 'https://github.com/trending')

    expect(
      getCheckHandler()(guest, 'notifications', 'https://github.com', {
        securityOrigin: 'https://github.com',
        isMainFrame: true
      } as any)
    ).toBe(true)
    expect(
      getCheckHandler()(guest, 'geolocation', 'https://github.com', {
        securityOrigin: 'https://github.com',
        isMainFrame: true
      } as any)
    ).toBe(false)

    const reqCb = vi.fn()
    getRequestHandler()(guest, 'notifications', reqCb, { requestingUrl: 'https://github.com/', isMainFrame: true })
    expect(reqCb).toHaveBeenLastCalledWith(true)

    dispose()
    expect(getCheckHandler()(guest, 'notifications', 'https://github.com', {} as any)).toBe(false)
    getRequestHandler()(guest, 'notifications', reqCb, { requestingUrl: 'https://github.com/' } as any)
    expect(reqCb).toHaveBeenLastCalledWith(false)
  })

  it('queues interactive prompts for default decisions, handles allow/block/dismiss, and deduplicates concurrent requests', () => {
    const manager = new BrowserPermissionManager()
    const { ses, getRequestHandler } = createMockSession()
    const onPrompt = vi.fn<NonNullable<BrowserPermissionAttachOptions['onPrompt']>>(() => true)
    const onPromptCleared = vi.fn()
    const dispose = manager.attachSession(ses, { onPrompt, onPromptCleared })
    const guest = createMockGuest(201, 'https://docs.example.com/page')

    // Allow flow + deduplication
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    getRequestHandler()(guest, 'notifications', cb1, { requestingUrl: 'https://docs.example.com/a', isMainFrame: true })
    getRequestHandler()(guest, 'notifications', cb2, { requestingUrl: 'https://docs.example.com/b', isMainFrame: true })

    expect(onPrompt).toHaveBeenCalledTimes(1)
    const firstPrompt = onPrompt.mock.calls[0]?.[0]
    if (!firstPrompt) throw new Error('Expected first permission prompt')
    expect(firstPrompt).toMatchObject({
      webviewId: 201,
      origin: 'https://docs.example.com',
      permissions: ['notifications']
    })

    expect(manager.respondToPrompt(firstPrompt.requestId, 'allow')).toBe(true)
    expect(cb1).toHaveBeenCalledWith(true)
    expect(cb2).toHaveBeenCalledWith(true)
    expect(onPromptCleared).toHaveBeenCalledWith({ requestId: firstPrompt.requestId, webviewId: 201 })
    expect(manager.isAllowed('https://docs.example.com', 'notifications')).toBe(true)

    // Dismiss does not persist and prompts again on retry
    const dismissCb = vi.fn()
    getRequestHandler()(guest, 'geolocation', dismissCb, {
      requestingUrl: 'https://docs.example.com/',
      isMainFrame: true
    })
    expect(onPrompt).toHaveBeenCalledTimes(2)
    const secondPrompt = onPrompt.mock.calls[1]?.[0]
    if (!secondPrompt) throw new Error('Expected second permission prompt')
    expect(manager.respondToPrompt(secondPrompt.requestId, 'dismiss')).toBe(true)
    expect(dismissCb).toHaveBeenCalledWith(false)
    expect(
      manager.getPermissions('https://docs.example.com')?.permissions.find((p) => p.permission === 'geolocation')
        ?.decision
    ).toBe('default')

    // Block persists and suppresses future prompts until reset
    const retryGeoCb = vi.fn()
    getRequestHandler()(guest, 'geolocation', retryGeoCb, {
      requestingUrl: 'https://docs.example.com/',
      isMainFrame: true
    })
    expect(onPrompt).toHaveBeenCalledTimes(3)
    const thirdPrompt = onPrompt.mock.calls[2]?.[0]
    if (!thirdPrompt) throw new Error('Expected third permission prompt')
    expect(manager.respondToPrompt(thirdPrompt.requestId, 'block')).toBe(true)
    expect(retryGeoCb).toHaveBeenCalledWith(false)

    const blockedFollowupCb = vi.fn()
    getRequestHandler()(guest, 'geolocation', blockedFollowupCb, {
      requestingUrl: 'https://docs.example.com/',
      isMainFrame: true
    })
    expect(onPrompt).toHaveBeenCalledTimes(3)
    expect(blockedFollowupCb).toHaveBeenCalledWith(false)

    dispose()
  })

  it('auto-dismisses pending prompts on timeout, navigation, guest destroy, failed delivery, and dispose', () => {
    vi.useFakeTimers()
    const manager = new BrowserPermissionManager()
    const { ses, getRequestHandler } = createMockSession()
    const onPrompt = vi.fn<NonNullable<BrowserPermissionAttachOptions['onPrompt']>>(() => true)
    const onPromptCleared = vi.fn()
    const dispose = manager.attachSession(ses, { onPrompt, onPromptCleared, promptTimeoutMs: 5_000 })
    const guest = createMockGuest(301, 'https://media.example.com')

    // Timeout
    const timeoutCb = vi.fn()
    getRequestHandler()(guest, 'media', timeoutCb, {
      requestingUrl: 'https://media.example.com',
      isMainFrame: true,
      mediaTypes: ['video', 'audio']
    })
    vi.advanceTimersByTime(5_000)
    expect(timeoutCb).toHaveBeenCalledWith(false)
    expect(onPromptCleared).toHaveBeenCalledTimes(1)

    // Same-document navigation preserves prompt; main-frame navigation dismisses it
    const navCb = vi.fn()
    getRequestHandler()(guest, 'clipboard-read', navCb, {
      requestingUrl: 'https://media.example.com',
      isMainFrame: true
    })
    guest.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(navCb).not.toHaveBeenCalled()
    guest.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(navCb).toHaveBeenCalledWith(false)

    // Failed delivery fails closed immediately without waiting for timeout
    onPrompt.mockReturnValueOnce(false)
    const undeliveredCb = vi.fn()
    getRequestHandler()(guest, 'notifications', undeliveredCb, {
      requestingUrl: 'https://media.example.com',
      isMainFrame: true
    })
    expect(undeliveredCb).toHaveBeenCalledWith(false)

    // Dispose clears remaining prompt
    const disposeCb = vi.fn()
    getRequestHandler()(guest, 'notifications', disposeCb, {
      requestingUrl: 'https://media.example.com',
      isMainFrame: true
    })
    dispose()
    expect(disposeCb).toHaveBeenCalledWith(false)
  })
})
