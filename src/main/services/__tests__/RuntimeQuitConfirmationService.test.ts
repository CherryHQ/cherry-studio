import { EventEmitter } from 'node:events'
import { setImmediate as nextImmediate } from 'node:timers/promises'

import { app, dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Application } from '@main/core/application/Application'
import { RuntimeActivityService } from '@main/core/application/RuntimeActivityService'
import { BaseService, Injectable, LifecycleManager, Phase, ServiceContainer } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type { AppQuitConfirmationRequestPayload } from '@shared/ipc/schemas/app'

import {
  QUIT_CONFIRMATION_PRESENTATION_TIMEOUT_MS as deadline,
  RuntimeQuitConfirmationService
} from '../RuntimeQuitConfirmationService'

vi.unmock('@application')
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))

@Injectable('PowerService')
class TestPowerService extends BaseService {
  preventSleep() {
    return { dispose() {} }
  }
}

const send = vi.fn()
const showMainWindow = vi.fn()
const createWindow = () =>
  Object.assign(new EventEmitter(), {
    isVisible: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isCrashed: vi.fn(() => false)
    })
  })
let win: ReturnType<typeof createWindow>
let missing: boolean

@Injectable('WindowManager')
class TestWindowManager extends BaseService {
  getWindowsByType(type: WindowType) {
    return !missing && type === WindowType.Main ? [win] : []
  }
  getWindowId() {
    return 'main'
  }
}

@Injectable('MainWindowService')
class TestMainWindowService extends BaseService {
  showMainWindow = showMainWindow
}

@Injectable('IpcApiService')
class TestIpcApiService extends BaseService {
  send = send
}

async function drain() {
  await nextImmediate()
  await nextImmediate()
}

const requested = 'app.quit_confirmation.requested'
const ended = 'app.quit_confirmation.ended'
function latest(): AppQuitConfirmationRequestPayload {
  const call = send.mock.calls.findLast(([, event]) => event === requested)
  expect(call).toBeDefined()
  return call![2]
}

function resetApplication() {
  LifecycleManager.reset()
  ServiceContainer.reset()
  BaseService.resetInstances()
  ;(Application as unknown as { instance: Application | null }).instance = null
}

describe('RuntimeQuitConfirmationService', () => {
  let application: Application
  let activity: RuntimeActivityService
  let events: EventEmitter
  let service: RuntimeQuitConfirmationService
  let acceptedExits: number
  let prompt: ReturnType<typeof Promise.withResolvers<Electron.MessageBoxReturnValue>>

  const requestNativeQuit = () => {
    const event = { preventDefault: vi.fn() }
    events.emit('before-quit', event)
    if (event.preventDefault.mock.calls.length === 0) acceptedExits++
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    resetApplication()
    acceptedExits = 0
    prompt = Promise.withResolvers<Electron.MessageBoxReturnValue>()
    events = new EventEmitter()
    win = createWindow()
    missing = false
    showMainWindow.mockReset()
    Object.assign(app, {
      on: events.on.bind(events),
      off: events.off.bind(events),
      quit: vi.fn(requestNativeQuit)
    })
    vi.spyOn(dialog, 'showMessageBox').mockImplementation(() => prompt.promise)
    const container = ServiceContainer.getInstance()
    container.register(TestWindowManager)
    container.register(TestMainWindowService)
    container.register(TestIpcApiService)
    container.register(TestPowerService)
    container.register(RuntimeActivityService)
    container.register(RuntimeQuitConfirmationService)
    application = Application.getInstance()
    service = application.get('RuntimeQuitConfirmationService')
    activity = application.get('RuntimeActivityService')
    application['setupQuitHandlers']()
    await LifecycleManager.getInstance().startPhase(Phase.WhenReady)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await service._doStop()
    await drain()
    vi.restoreAllMocks()
    resetApplication()
  })

  it('allows an idle native quit without showing a dialog', () => {
    requestNativeQuit()
    expect(acceptedExits).toBe(1)
    expect(application.isQuitting).toBe(true)
    expect(showMainWindow).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it.each(['native', 'application'] as const)('keeps tasks running when a %s quit is cancelled', async (source) => {
    const hold = activity.begin('request')
    if (source === 'native') requestNativeQuit()
    else application.quit()
    expect(acceptedExits).toBe(0)
    expect(application.isQuitting).toBe(false)
    expect(send).toHaveBeenCalledWith('main', requested, {
      requestId: expect.any(String),
      title: 'dialog.quit_active_tasks.title',
      message: 'dialog.quit_active_tasks.message',
      detail: 'dialog.quit_active_tasks.detail',
      continueLabel: 'dialog.quit_active_tasks.continue',
      quitLabel: 'dialog.quit_active_tasks.quit'
    })
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    const { requestId } = latest()
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(true)
    service.respondPrompt(requestId, 'continue', 'main')
    await drain()
    expect(send).toHaveBeenCalledWith('main', ended, { requestId })
    expect(activity.hasActiveTasks()).toBe(true)
    expect(acceptedExits).toBe(0)
    hold.dispose()
  })

  it('coalesces repeated quit requests and resumes the normal quit flow after confirmation', async () => {
    activity.begin('request')
    requestNativeQuit()
    requestNativeQuit()
    application.quit()
    expect(send).toHaveBeenCalledTimes(1)
    expect(acceptedExits).toBe(0)
    service.respondPrompt(latest().requestId, 'quit', 'main')
    await vi.waitFor(() => expect(acceptedExits).toBe(1))
    expect(application.isQuitting).toBe(true)
    expect(activity.hasActiveTasks()).toBe(true)
  })

  it('continues blocking repeated quits while a prompt is pending even if the task finishes', async () => {
    const hold = activity.begin('request')
    requestNativeQuit()
    hold.dispose()
    requestNativeQuit()
    expect(acceptedExits).toBe(0)
    service.respondPrompt(latest().requestId, 'continue', 'main')
    await drain()
    requestNativeQuit()
    expect(acceptedExits).toBe(1)
  })

  it('does not bypass a hard quit hold acquired while the confirmation dialog is open', async () => {
    activity.begin('request')
    requestNativeQuit()
    const critical = application.preventQuit('migration')
    const { requestId } = latest()
    service.respondPrompt(requestId, 'quit', 'main')
    await drain()
    expect(acceptedExits).toBe(0)
    expect(application.isQuitting).toBe(false)
    critical.dispose()
    requestNativeQuit()
    expect(latest().requestId).not.toBe(requestId)
  })

  it('leaves the app running if the dialog fails, and allows another attempt', async () => {
    activity.begin('request')
    missing = true
    requestNativeQuit()
    await drain()
    prompt.reject(new Error('dialog unavailable'))
    await prompt.promise.catch(() => {})
    await nextImmediate()
    expect(acceptedExits).toBe(0)
    expect(application.isQuitting).toBe(false)
    prompt = Promise.withResolvers<Electron.MessageBoxReturnValue>()
    requestNativeQuit()
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
    prompt.resolve({ response: 0, checkboxChecked: false })
    await prompt.promise
    await nextImmediate()
  })

  it('skips user confirmation for system shutdown while preserving hard quit holds', () => {
    activity.begin('request')
    const critical = application.preventQuit('migration')
    application.quit('system-shutdown')
    expect(acceptedExits).toBe(0)
    critical.dispose()
    application.quit('system-shutdown')
    expect(acceptedExits).toBe(1)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('does not resume a stale prompt after system shutdown has already been accepted', async () => {
    activity.begin('request')
    requestNativeQuit()
    application.quit('system-shutdown')
    expect(acceptedExits).toBe(1)
    const { requestId } = latest()
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(false)
    service.respondPrompt(requestId, 'quit', 'main')
    await drain()
    expect(acceptedExits).toBe(1)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('does not prompt again when the updater has already marked the app as quitting', () => {
    activity.begin('request')
    application.markQuitting()
    requestNativeQuit()
    expect(acceptedExits).toBe(1)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('unregisters its quit guard when stopped', async () => {
    activity.begin('request')
    await application.get('RuntimeQuitConfirmationService')._doStop()
    requestNativeQuit()
    expect(acceptedExits).toBe(1)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('registers the guard again after restart without duplicate prompts', async () => {
    const service = application.get('RuntimeQuitConfirmationService')
    await service._doStop()
    await service._doInit()
    activity.begin('request')
    requestNativeQuit()
    expect(send).toHaveBeenCalledTimes(1)
    service.respondPrompt(latest().requestId, 'quit', 'main')
    await drain()
    expect(acceptedExits).toBe(1)
  })

  it('ignores a late native approval after the guard is stopped', async () => {
    activity.begin('request')
    missing = true
    requestNativeQuit()
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
    await service._doStop()
    prompt.resolve({ response: 1, checkboxChecked: false })
    await drain()
    expect(acceptedExits).toBe(0)
  })

  it('cancels the outstanding prompt on stop without fallback or stale approval', async () => {
    activity.begin('request')
    requestNativeQuit()
    const { requestId } = latest()
    await service._doStop()
    expect(send).toHaveBeenCalledWith('main', ended, { requestId })
    service.respondPrompt(requestId, 'quit', 'main')
    win.emit('closed')
    await drain()
    expect(acceptedExits).toBe(0)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('falls back at the deadline when visible Main never gains focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    win.isFocused.mockReturnValue(false)
    requestNativeQuit()
    expect(showMainWindow).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    vi.advanceTimersByTime(deadline - 1)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it('keeps the original deadline when Main loses focus before ACK', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    requestNativeQuit()
    const { requestId } = latest()
    vi.advanceTimersByTime(deadline - 1)
    win.isFocused.mockReturnValue(false)
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(false)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it.each(['show', 'restore', 'focus'])(
    'waits for deferred %s and accepts ACK only while presentable',
    async (event) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      activity.begin('agent')
      win.isFocused.mockReturnValue(event !== 'focus')
      win.isVisible.mockReturnValue(event !== 'show')
      win.isMinimized.mockReturnValue(event === 'restore')
      requestNativeQuit()
      service.onMainRendererReady('main')
      expect(showMainWindow).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
      win.isVisible.mockReturnValue(true)
      win.isMinimized.mockReturnValue(false)
      win.isFocused.mockReturnValue(true)
      win.emit(event)
      const { requestId } = latest()
      const readiness = event === 'focus' ? win.isFocused : win.isVisible
      readiness.mockReturnValue(false)
      expect(service.acknowledgePrompt(requestId, 'main')).toBe(false)
      readiness.mockReturnValue(true)
      win.emit(event)
      expect(service.acknowledgePrompt(latest().requestId, 'main')).toBe(true)
      vi.advanceTimersByTime(deadline + 1)
      await drain()
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    }
  )

  it('replays an unacknowledged prompt only to the rebuilt Main on readiness', () => {
    activity.begin('job')
    missing = true
    showMainWindow.mockImplementation(() => {
      missing = false
    })
    requestNativeQuit()
    const payload = latest()
    win.webContents.emit('did-navigate')
    service.onMainRendererReady('other')
    expect(send).toHaveBeenCalledOnce()
    service.onMainRendererReady('main')
    expect(send).toHaveBeenNthCalledWith(2, 'main', requested, payload)
    expect(service.acknowledgePrompt(payload.requestId, 'main')).toBe(true)
    service.onMainRendererReady('main')
    expect(send).toHaveBeenCalledTimes(2)
    win.isFocused.mockReturnValue(false)
    expect(service.acknowledgePrompt(payload.requestId, 'main')).toBe(true)
  })

  it('ignores mismatched IDs, foreign and untracked senders', async () => {
    activity.begin('request')
    requestNativeQuit()
    const { requestId } = latest()
    for (const [id, sender] of [
      [requestId, null],
      [requestId, 'other'],
      ['wrong', 'main']
    ] as const) {
      expect(service.acknowledgePrompt(id, sender)).toBe(false)
      service.respondPrompt(id, 'quit', sender)
    }
    await drain()
    expect(acceptedExits).toBe(0)
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(true)
  })

  it('restores on repeat without extending the ACK deadline and ignores late decisions', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    win.isFocused.mockReturnValue(false)
    showMainWindow.mockImplementationOnce(() => win.isFocused.mockReturnValue(true))
    requestNativeQuit()
    expect(showMainWindow).toHaveBeenCalledOnce()
    const { requestId } = latest()
    win.isFocused.mockReturnValue(false)
    vi.advanceTimersByTime(deadline - 1)
    requestNativeQuit()
    expect(showMainWindow).toHaveBeenCalledTimes(2)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await drain()
    expect(send).toHaveBeenCalledWith('main', ended, { requestId })
    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'warning',
      title: 'dialog.quit_active_tasks.title',
      message: 'dialog.quit_active_tasks.message',
      detail: 'dialog.quit_active_tasks.detail',
      buttons: ['dialog.quit_active_tasks.continue', 'dialog.quit_active_tasks.quit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(false)
    service.respondPrompt(requestId, 'quit', 'main')
    prompt.resolve({ response: 0, checkboxChecked: false })
    await drain()
    expect(acceptedExits).toBe(0)
    expect(activity.hasActiveTasks()).toBe(true)
  })

  it('ends the acknowledged prompt and falls back when repeat quit cannot regain focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    requestNativeQuit()
    const { requestId } = latest()
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(true)
    vi.advanceTimersByTime(30_000)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    win.isFocused.mockReturnValue(false)
    requestNativeQuit()
    expect(showMainWindow).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(false)
    vi.advanceTimersByTime(deadline)
    await drain()
    expect(send).toHaveBeenCalledWith('main', ended, { requestId })
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it('allows unlimited deliberation but bounds recovery if the host silently disappears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    requestNativeQuit()
    const payload = latest()
    expect(service.acknowledgePrompt(payload.requestId, 'main')).toBe(true)
    vi.advanceTimersByTime(30_000)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    win.isVisible.mockReturnValue(false)
    showMainWindow.mockImplementation(() => win.isVisible.mockReturnValue(true))
    requestNativeQuit()
    expect(send).toHaveBeenNthCalledWith(2, 'main', requested, payload)
    vi.advanceTimersByTime(deadline)
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it('preserves the next prompt when Main closes during a repeated quit after ACK', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    activity.begin('request')
    requestNativeQuit()
    const first = latest().requestId
    expect(service.acknowledgePrompt(first, 'main')).toBe(true)
    win.isVisible.mockReturnValue(false)
    showMainWindow.mockImplementationOnce(() => win.emit('closed'))
    requestNativeQuit()
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
    prompt.resolve({ response: 0, checkboxChecked: false })
    await drain()

    win = createWindow()
    requestNativeQuit()
    const second = latest().requestId
    expect(second).not.toBe(first)
    expect(service.acknowledgePrompt(second, 'main')).toBe(true)
    expect.soft(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(deadline)
    service.respondPrompt(second, 'quit', 'main')
    await drain()
    expect(acceptedExits).toBe(1)
    expect(send.mock.calls.filter(([, event]) => event === ended).map(([, , payload]) => payload.requestId)).toEqual([
      first,
      second
    ])
  })

  it.each(['closed', 'unresponsive', 'render-process-gone', 'did-navigate'])(
    'falls back once on %s after ACK',
    async (event) => {
      activity.begin('request')
      requestNativeQuit()
      expect(service.acknowledgePrompt(latest().requestId, 'main')).toBe(true)
      const target = event === 'closed' || event === 'unresponsive' ? win : win.webContents
      target.emit(event)
      win.emit('closed')
      await drain()
      expect(dialog.showMessageBox).toHaveBeenCalledOnce()
      prompt.resolve({ response: 1, checkboxChecked: false })
      await drain()
      expect(acceptedExits).toBe(1)
    }
  )

  it('falls back once only for a non-aborted main-frame load failure after ACK', async () => {
    activity.begin('request')
    requestNativeQuit()
    const { requestId } = latest()
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:5173', true)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(service.acknowledgePrompt(requestId, 'main')).toBe(true)

    win.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://localhost:5173', true)
    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:5173/frame', false)
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    win.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:5173', true)
    await drain()
    expect.soft(send).toHaveBeenCalledWith('main', ended, { requestId })
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
    win.emit('closed')
    win.webContents.emit('did-navigate')
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
    prompt.resolve({ response: 1, checkboxChecked: false })
    await drain()
    expect(acceptedExits).toBe(1)
  })

  it.each(['missing', 'crashed', 'throws'])('defers fallback for a %s Main', async (failure) => {
    activity.begin('job')
    missing = failure !== 'crashed'
    win.webContents.isCrashed.mockReturnValue(failure === 'crashed')
    if (failure === 'throws')
      showMainWindow.mockImplementation(() => {
        throw new Error('unavailable')
      })
    requestNativeQuit()
    await Promise.resolve()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    await drain()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
  })

  it.each(['stop', 'updater'])('suppresses deferred fallback after %s', async (mode) => {
    activity.begin('request')
    missing = true
    requestNativeQuit()
    if (mode === 'stop') await service._doStop()
    else application.markQuitting()
    await drain()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('keeps a hard hold ahead of active task presentation', () => {
    activity.begin('request')
    application.preventQuit('migration')
    requestNativeQuit()
    expect(acceptedExits).toBe(0)
    expect(send).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })
})
