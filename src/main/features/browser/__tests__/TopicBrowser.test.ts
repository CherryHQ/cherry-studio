import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { session, webContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { assistantTable } from '@data/db/schemas/assistant'
import { topicTable } from '@data/db/schemas/topic'
import { assistantDataService } from '@data/services/AssistantService'
import { topicService } from '@data/services/TopicService'
import { BaseService, Signal } from '@main/core/lifecycle'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { EventPayload, WindowId } from '@shared/ipc/types'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { BrowserSessionService } from '../BrowserSessionService'
import { BrowserSessionError } from '../session/BrowserSessionError'
import { createGuest } from './guestFixture'

const topicId = '22222222-2222-4222-8222-222222222222'
const secondTopic = '33333333-3333-4333-8333-333333333333'
const assistantId = '11111111-1111-4111-8111-111111111111'
const windowId = 'main:browser-test' as WindowId

describe('topic browser ownership and cancellation', () => {
  const dbh = setupTestDatabase()
  let service: BrowserSessionService
  beforeEach(async () => {
    dbh.db
      .insert(assistantTable)
      .values({ id: assistantId, name: 'Assistant', emoji: '', orderKey: 'a0', settings: DEFAULT_ASSISTANT_SETTINGS })
      .run()
    dbh.db
      .insert(topicTable)
      .values([topicId, secondTopic].map((id, i) => ({ id, assistantId, orderKey: `a${i}` })))
      .run()
    await application.get('PreferenceService').set('app.browser.agent_control.enabled', true)
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    BaseService.resetInstances()
    service = new BrowserSessionService()
    await service._doInit()
  })
  afterEach(async () => {
    await service._doStop()
    vi.useRealTimers()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  function attachTopicGuest(
    profile: WebviewSecurityProfile = WebviewSecurityProfile.AgentBrowser,
    guestId = 71,
    pageId = topicId
  ) {
    const host = { getZoomFactor: () => 1 } as Electron.WebContents
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValue({
      webContents: host,
      on: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimized: () => false
    } as unknown as Electron.BrowserWindow)
    const fixture = createGuest(guestId)
    Object.assign(fixture.mock, {
      getType: () => 'webview',
      getZoomFactor: () => 1,
      hostWebContents: host,
      session: session.fromPartition(getWebviewPartition(profile))
    })
    vi.mocked(webContents.fromId).mockReturnValue(fixture.guest)
    const { tabId } = service.topicBrowser.attach(topicId, guestId, windowId, pageId)
    return { fixture, tabId }
  }

  function topicControl(ownerId = assistantId, sessionId = topicId) {
    return service.createControl({ kind: 'topic', sessionId, ownerId })
  }

  function listTabs(control: ReturnType<typeof topicControl>, signal = new AbortController().signal) {
    return control.run((controller) => controller.listTabs(), signal)
  }

  it.each(['focused', 'background'] as const)(
    'accepts %s keyboard input after a topic changes assistant',
    async (status) => {
      vi.useRealTimers()
      const { fixture, tabId } = attachTopicGuest()
      const oldControl = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: assistantId })
      const newOwner = '44444444-4444-4444-8444-444444444444'
      dbh.db
        .insert(assistantTable)
        .values({ id: newOwner, name: 'New owner', emoji: '', orderKey: 'a1', settings: DEFAULT_ASSISTANT_SETTINGS })
        .run()
      dbh.db.update(topicTable).set({ assistantId: newOwner }).where(eq(topicTable.id, topicId)).run()
      const control = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: newOwner })
      let input = ''
      const send = fixture.mock.debugger.sendCommand.getMockImplementation()!
      fixture.mock.debugger.sendCommand.mockImplementation(async (method, params) => {
        if (method === 'Input.dispatchKeyEvent' && (params as { type: string }).type === 'char')
          input += (params as { text: string }).text
        return send(method, params)
      })
      vi.mocked(application.get('IpcApiService').send).mockImplementation((eventWindow, event, payload) => {
        if (event !== 'browser.input.focus_requested') return
        const request = payload as EventPayload<'browser.input.focus_requested'>
        service.topicBrowser.inputFocused(request.sessionId, request.tabId, request.requestId, status, eventWindow)
      })
      try {
        await expect(
          oldControl.execute('pressKey', { key: 'x' }, tabId, new AbortController().signal)
        ).rejects.toMatchObject({ code: 'not_allowed' })
        expect(input).toBe('')
        await control.execute('pressKey', { key: 'x' }, tabId, new AbortController().signal)
        expect(input).toBe('x')
        expect(service.topicBrowser.get({ sessionId: topicId, ownerId: newOwner })?.tabId).toBe(tabId)
      } finally {
        await oldControl.close()
        await control.close()
      }
    }
  )

  it.each(['cancel', 'owner-change', 'detach', 'unavailable'] as const)(
    'rejects keyboard input when %s occurs during focus acknowledgement',
    async (failure) => {
      vi.useRealTimers()
      const { fixture, tabId } = attachTopicGuest()
      const control = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: assistantId })
      const abort = new AbortController()
      let inputs = 0
      const send = fixture.mock.debugger.sendCommand.getMockImplementation()!
      fixture.mock.debugger.sendCommand.mockImplementation(async (method, params) => {
        if (method.startsWith('Input.')) inputs++
        return send(method, params)
      })
      vi.mocked(application.get('IpcApiService').send).mockImplementation((eventWindow, event, payload) => {
        if (event !== 'browser.input.focus_requested') return
        const request = payload as EventPayload<'browser.input.focus_requested'>
        if (failure === 'cancel') abort.abort(new Error('cancelled'))
        if (failure === 'detach') service.topicBrowser.detach(topicId, tabId, windowId)
        if (failure === 'owner-change') {
          const next = '44444444-4444-4444-8444-444444444444'
          dbh.db
            .insert(assistantTable)
            .values({ id: next, name: 'Next', emoji: '', orderKey: 'a1', settings: DEFAULT_ASSISTANT_SETTINGS })
            .run()
          dbh.db.update(topicTable).set({ assistantId: next }).where(eq(topicTable.id, topicId)).run()
        }
        service.topicBrowser.inputFocused(
          request.sessionId,
          request.tabId,
          request.requestId,
          failure === 'unavailable' ? 'unavailable' : 'background',
          eventWindow
        )
      })
      try {
        await expect(control.execute('pressKey', { key: 'x' }, tabId, abort.signal)).rejects.toThrow()
        expect(inputs).toBe(0)
      } finally {
        await control.close()
      }
    }
  )

  it('returns a usable tab handle when the first observation opens a dialog', async () => {
    vi.useRealTimers()
    const { fixture, tabId } = attachTopicGuest()
    const control = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: assistantId })
    let opened = false
    let accepted: boolean | undefined
    fixture.mock.debugger.sendCommand.mockImplementation(async (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'document-1' } } }
      if (method === 'Accessibility.getFullAXTree') {
        if (!opened) {
          opened = true
          fixture.mock.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
            type: 'confirm',
            message: 'Continue?'
          })
        }
        return { nodes: [] }
      }
      if (method === 'DOMSnapshot.captureSnapshot')
        return {
          strings: ['main'],
          documents: [
            {
              frameId: 0,
              nodes: { backendNodeId: [], nodeName: [], attributes: [] },
              layout: { nodeIndex: [], bounds: [], styles: [] }
            }
          ]
        }
      if (method === 'Runtime.evaluate') return { result: { value: { x: 0, y: 0, w: 800, h: 600 } } }
      if (method === 'Page.handleJavaScriptDialog') accepted = (params as { accept: boolean }).accept
      return {}
    })
    const signal = new AbortController().signal
    try {
      const initial = await control.execute('getTab', {}, undefined, signal)
      expect(initial).toMatchObject({
        observation: true,
        value: { tabId, complete: false, dialog: { type: 'confirm', message: 'Continue?' } }
      })
      await control.execute('handleDialog', { accept: false }, initial.value.tabId as string, signal)
      expect(accepted).toBe(false)
      const recovered = await control.execute('getAXState', {}, initial.value.tabId as string, signal)
      expect(recovered.value).toMatchObject({ tabId, complete: true })
      expect(recovered.value).not.toHaveProperty('dialog')
    } finally {
      await control.close()
    }
  })

  it('completes artifact-to-web navigation while invalidating the old handle', async () => {
    const old = attachTopicGuest(WebviewSecurityProfile.AgentHtmlArtifact)
    const control = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: assistantId })
    let replacement: ReturnType<typeof attachTopicGuest> | undefined
    let navigatedUrl = 'about:blank'
    vi.mocked(application.get('IpcApiService').send).mockImplementation((ownerWindow, event) => {
      if (event !== 'browser.guest.ensure_requested') return
      expect(ownerWindow).toBe(windowId)
      replacement = attachTopicGuest(WebviewSecurityProfile.AgentBrowser, 72)
      const next = replacement.fixture.mock
      next.getURL.mockImplementation(() => navigatedUrl)
      next.debugger.sendCommand.mockImplementation(async (method, params) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'document-1' } } }
        if (method === 'Page.navigate') {
          navigatedUrl = (params as { url: string }).url
          next.debugger.emit('message', {}, 'Page.frameStartedLoading', { frameId: 'main' })
          next.debugger.emit('message', {}, 'Page.loadEventFired', {})
        }
        return {}
      })
    })
    const signal = new AbortController().signal
    try {
      const result = await control.execute('goto', { url: 'https://example.com' }, old.tabId, signal)
      expect(navigatedUrl).toBe('https://example.com/')
      expect(result.value).toMatchObject({ tabId: replacement?.tabId, handleInvalidated: true })
      expect(signal.aborted).toBe(false)
      await expect(control.execute('goto', { url: 'https://example.org' }, old.tabId, signal)).rejects.toMatchObject({
        code: 'not_found'
      })
      expect(navigatedUrl).toBe('https://example.com/')
    } finally {
      await control.close()
    }
  })

  it('creates an independent page through the conversation REPL without replacing its existing guest', async () => {
    const first = attachTopicGuest()
    const control = topicControl()
    let created: ReturnType<typeof attachTopicGuest> | undefined
    let currentUrl = 'about:blank'
    const broadcast = vi.mocked(application.get('IpcApiService').broadcast)
    broadcast.mockClear()
    vi.mocked(application.get('IpcApiService').send).mockImplementation((ownerWindow, event, payload) => {
      if (event !== 'browser.guest.ensure_requested') return
      expect(ownerWindow).toBe(windowId)
      const request = payload as EventPayload<'browser.guest.ensure_requested'>
      created = attachTopicGuest(WebviewSecurityProfile.AgentBrowser, 73, request.pageId)
      created.fixture.mock.getURL.mockImplementation(() => currentUrl)
      const page = created.fixture.mock
      const send = page.debugger.sendCommand.getMockImplementation()!
      page.debugger.sendCommand.mockImplementation(async (method, params) => {
        if (method === 'Page.navigate') {
          currentUrl = (params as { url: string }).url
          page.debugger.emit('message', {}, 'Page.frameStartedLoading', { frameId: 'main' })
          page.debugger.emit('message', {}, 'Page.loadEventFired', {})
        }
        return send(method, params)
      })
    })
    try {
      await control.run((controller) => controller.getSession(false, first.tabId), new AbortController().signal)
      const result = await control.execute(
        'newTab',
        { url: 'https://example.org/report' },
        undefined,
        new AbortController().signal
      )
      expect(result.value).toMatchObject({ tabId: created?.tabId, currentUrl: 'https://example.org/report' })
      expect(broadcast).not.toHaveBeenCalledWith('browser.guest.ensure_requested', expect.anything())
      expect(first.fixture.guest.getURL()).toBe('https://example.com')
      const pages = await control.execute('listTabs', {}, undefined, new AbortController().signal)
      expect(pages.value.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId: first.tabId }),
          expect.objectContaining({ tabId: created?.tabId })
        ])
      )
      expect(service.topicBrowser.list({ sessionId: topicId, ownerId: assistantId })).toHaveLength(2)
      await expect(
        control.run((controller) => controller.getSession(false, first.tabId), new AbortController().signal)
      ).resolves.toMatchObject({ tabId: first.tabId })
    } finally {
      await control.close()
    }
  })

  it('preserves caller cancellation while waiting for a replacement guest', async () => {
    const old = attachTopicGuest(WebviewSecurityProfile.AgentHtmlArtifact)
    const control = service.createControl({ kind: 'topic', sessionId: topicId, ownerId: assistantId })
    const abort = new AbortController()
    const cancelled = new Error('cancelled by user')
    vi.mocked(application.get('IpcApiService').send).mockImplementation((ownerWindow, event) => {
      if (event === 'browser.guest.ensure_requested') {
        expect(ownerWindow).toBe(windowId)
        abort.abort(cancelled)
      }
    })
    try {
      await expect(control.execute('goto', { url: 'https://example.com' }, old.tabId, abort.signal)).rejects.toBe(
        cancelled
      )
      expect(service.topicBrowser.get({ sessionId: topicId, ownerId: assistantId })?.tabId).toBe(old.tabId)
    } finally {
      await control.close()
    }
  })

  it('confines targets to their topic and window while allowing the topic to move between assistants', async () => {
    const { fixture, tabId } = attachTopicGuest()
    expect(service.topicBrowser.get({ sessionId: secondTopic, ownerId: assistantId })).toBeUndefined()
    expect(() => service.topicBrowser.attach(secondTopic, 71, windowId)).toThrow()
    expect(() => service.topicBrowser.getCursor(topicId, tabId, 'other')).toThrow()
    const control = topicControl()
    expect(await listTabs(control)).toEqual([expect.objectContaining({ tabId })])
    dbh.db
      .update(assistantTable)
      .set({ settings: { ...DEFAULT_ASSISTANT_SETTINGS, enableBrowser: false } })
      .where(eq(assistantTable.id, assistantId))
      .run()
    await expect(listTabs(control)).rejects.toThrow(new BrowserSessionError('not_allowed'))
    const newOwner = '44444444-4444-4444-8444-444444444444'
    dbh.db
      .insert(assistantTable)
      .values({ id: newOwner, name: 'New owner', emoji: '', orderKey: 'a1', settings: DEFAULT_ASSISTANT_SETTINGS })
      .run()
    dbh.db.update(topicTable).set({ assistantId: newOwner }).where(eq(topicTable.id, topicId)).run()
    const moved = topicControl(newOwner)
    expect(await Promise.all([1, 2].map(() => listTabs(moved)))).toEqual([
      [expect.objectContaining({ tabId })],
      [expect.objectContaining({ tabId })]
    ])
    expect(() => service.topicBrowser.get({ sessionId: topicId, ownerId: assistantId })).toThrow()
    expect(fixture.guest.isDestroyed()).toBe(false)
  })

  it.each(['topic', 'assistant'] as const)('rejects tools after their %s is deleted', async (entity) => {
    attachTopicGuest()
    if (entity === 'topic') dbh.db.delete(topicTable).where(eq(topicTable.id, topicId)).run()
    else dbh.db.delete(assistantTable).where(eq(assistantTable.id, assistantId)).run()

    await expect(listTabs(topicControl())).rejects.toThrow(new BrowserSessionError('not_allowed'))
  })

  it('rejects deleted topic bindings without requesting a replacement guest', async () => {
    attachTopicGuest()
    dbh.db.delete(topicTable).where(eq(topicTable.id, topicId)).run()
    const context = { sessionId: topicId, ownerId: assistantId }
    const denied = new BrowserSessionError('not_allowed')
    const broadcast = vi.mocked(application.get('IpcApiService').broadcast)
    broadcast.mockClear()

    expect(() => service.topicBrowser.get(context)).toThrow(denied)
    expect(() => service.topicBrowser.attach(topicId, 71, windowId)).toThrow(denied)
    await expect(service.topicBrowser.ensureGuest(context, new AbortController().signal)).rejects.toThrow(denied)
    expect(broadcast).not.toHaveBeenCalled()
  })

  it.each(['topic', 'assistant'] as const)('rechecks deleted %s before queued dispatch', async (entity) => {
    attachTopicGuest()
    const control = topicControl()
    const started = new Signal<void>()
    const gate = new Signal<void>()
    const busy = control.run(async () => {
      started.resolve()
      await gate
    }, new AbortController().signal)
    await started
    const pending = listTabs(control)
    if (entity === 'topic') dbh.db.delete(topicTable).where(eq(topicTable.id, topicId)).run()
    else dbh.db.delete(assistantTable).where(eq(assistantTable.id, assistantId)).run()
    gate.resolve()
    await busy

    await expect(pending).rejects.toThrow(new BrowserSessionError('not_allowed'))
  })

  it.each(['topic', 'assistant'] as const)('preserves unexpected %s lookup failures', async (entity) => {
    const failure = new Error('database unavailable')
    const lookup = entity === 'topic' ? vi.spyOn(topicService, 'getById') : vi.spyOn(assistantDataService, 'getById')
    lookup.mockImplementation(() => {
      throw failure
    })

    await expect(listTabs(topicControl())).rejects.toBe(failure)
    if (entity === 'topic') {
      expect(() => service.topicBrowser.get({ sessionId: topicId, ownerId: assistantId })).toThrow(failure)
      await expect(
        service.topicBrowser.ensureGuest({ sessionId: topicId, ownerId: assistantId }, new AbortController().signal)
      ).rejects.toBe(failure)
    }
  })

  it('aborts a tool waiting for its guest without waiting for the ensure timeout', async () => {
    const control = topicControl()
    const abort = new AbortController()
    const cancelled = new Error('cancelled by user')
    const findBrowserOwner = vi.fn(async () => windowId)
    MockApplicationUtils.setService('ConversationNavigationService', { findBrowserOwner })
    const send = vi.mocked(application.get('IpcApiService').send)
    const broadcast = vi.mocked(application.get('IpcApiService').broadcast)
    send.mockClear()
    broadcast.mockClear()
    const pending = control.run((controller) => controller.getSession(), abort.signal)
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        windowId,
        'browser.guest.ensure_requested',
        expect.objectContaining({ scope: 'topic', sessionId: topicId })
      )
    )
    expect(findBrowserOwner).toHaveBeenCalledWith(topicId, expect.any(AbortSignal))
    expect(broadcast).not.toHaveBeenCalledWith('browser.guest.ensure_requested', expect.anything())
    abort.abort(cancelled)
    const next = listTabs(control)
    await expect(pending).rejects.toBe(cancelled)
    await expect(next).resolves.toEqual([])
    await expect(listTabs(topicControl(assistantId, secondTopic))).resolves.toEqual([])
  })
})
