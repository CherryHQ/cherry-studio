import { EventEmitter } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { app, type BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'

import { BaseService, Injectable, LifecycleManager, Phase, ServiceContainer, ServicePhase } from '@main/core/lifecycle'

import { Application, type StartupPanel } from '../Application'

vi.unmock('@application')

function isPrevented(events: EventEmitter, name: 'before-quit' | 'close'): boolean {
  const event = new Event(name, { cancelable: true })
  events.emit(name, event)
  return event.defaultPrevented
}

it.for(['painted', 'failed'])(
  'starts Background while the upgrade window is pending and resumes after it %s',
  async (outcome, { onTestFinished }) => {
    const signals = vi.spyOn(process, 'on')
    onTestFinished(() => {
      for (const [event, handler] of signals.mock.calls) {
        if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, handler)
      }
      signals.mockRestore()
      LifecycleManager.reset()
      ServiceContainer.reset()
      BaseService.resetInstances()
      Reflect.set(Application, 'instance', null)
    })
    const application = Application.getInstance()
    application.initPathRegistry()
    const steps: string[] = []
    const firstPaint = Promise.withResolvers<StartupPanel>()
    const appEvents = new EventEmitter()
    const appOn = vi.spyOn(app, 'on').mockImplementation((name, listener) => {
      appEvents.on(name, listener)
      return app
    })
    onTestFinished(() => appOn.mockRestore())
    const nativeEvents = new EventEmitter()
    const window = Object.assign(nativeEvents, {
      isDestroyed: () => false,
      destroy: vi.fn()
    }) as unknown as BrowserWindow

    @Injectable('BackgroundListener')
    @ServicePhase(Phase.Background)
    class BackgroundListener extends BaseService {
      protected override onInit() {
        steps.push('listening')
      }
    }

    @Injectable('DatabaseStartup')
    @ServicePhase(Phase.BeforeReady)
    class DatabaseStartup extends BaseService {
      protected override onInit() {
        steps.push('database opened')
      }
    }

    application.registerAll([BackgroundListener, DatabaseStartup])
    const boot = application.bootstrap(() => firstPaint.promise)
    await nextTurn()
    expect(steps).toEqual(['listening'])

    const protection = application.protectStartupPanel(window)
    const complete = vi.fn()
    expect(application.startupPanel).toBeUndefined()
    expect(isPrevented(nativeEvents, 'close')).toBe(true)
    expect(isPrevented(appEvents, 'before-quit')).toBe(true)
    expect(application.isQuitting).toBe(false)
    if (outcome === 'painted') firstPaint.resolve({ window, complete, dispose: protection.dispose })
    else {
      nativeEvents.emit('closed')
      firstPaint.reject(new Error('renderer exited'))
    }

    await boot
    expect(steps).toEqual(['listening', 'database opened'])
    expect(complete).toHaveBeenCalledTimes(outcome === 'painted' ? 1 : 0)
    expect(application.startupPanel).toBe(outcome === 'painted' ? window : undefined)
    expect(isPrevented(nativeEvents, 'close')).toBe(false)
    application.dismissStartupPanel()
    expect(application.startupPanel).toBeUndefined()
    expect(window.destroy).toHaveBeenCalledTimes(outcome === 'painted' ? 1 : 0)
    const guard = application.registerQuitGuard(() => false)
    expect(isPrevented(appEvents, 'before-quit')).toBe(true)
    guard.dispose()
    expect(isPrevented(appEvents, 'before-quit')).toBe(false)
  }
)
