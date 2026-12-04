import { setImmediate as nextTurn } from 'node:timers/promises'

import type { BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'

import { BaseService, Injectable, LifecycleManager, Phase, ServiceContainer, ServicePhase } from '@main/core/lifecycle'

import { Application } from '../Application'

vi.unmock('@application')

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
    const firstPaint = Promise.withResolvers<BrowserWindow | undefined>()
    const window = { isDestroyed: () => false } as BrowserWindow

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

    if (outcome === 'painted') firstPaint.resolve(window)
    else firstPaint.reject(new Error('renderer exited'))

    await boot
    expect(steps).toEqual(['listening', 'database opened'])
    expect(application.takeStartupMainWindow()).toBe(outcome === 'painted' ? window : undefined)
    expect(application.takeStartupMainWindow()).toBeUndefined()
  }
)
