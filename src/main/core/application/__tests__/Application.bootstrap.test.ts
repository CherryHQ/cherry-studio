import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { app, type BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'

import { BaseService, LifecycleManager, ServiceContainer, Phase } from '@main/core/lifecycle'
import { buildPathRegistry } from '@main/core/paths/pathRegistry'
import * as nativeWindow from '@main/core/window/nativeWindow'
import { onDatabaseUpgradeStarted, runDatabaseUpgrade } from '@main/data/db/databaseUpgrade'
import { DbService } from '@main/data/db/DbService'
import type { DbType } from '@main/data/db/types'
import { watchDatabaseUpgradeWindow } from '@main/services/databaseUpgradeWindow'
import { DATABASE_UPGRADE_COMPLETED_CHANNEL } from '@shared/types/databaseUpgrade'

import { Application } from '../Application'

vi.unmock('@application')
vi.unmock('@main/data/db/DbService')

const fixture = setupTestDatabase({ beforeMigration: '0042_agent_history_artifacts_and_mcp', wal: true })

function isPrevented(events: EventEmitter, name: 'before-quit' | 'close'): boolean {
  const event = new Event(name, { cancelable: true })
  events.emit(name, event)
  return event.defaultPrevented
}

it.for(['quick', 'loading', 'painted', 'second'] as const)(
  'protects the real worker and presents only an ongoing upgrade (%s)',
  async (stage, { onTestFinished }) => {
    const folder = mkdtempSync(join(tmpdir(), 'startup-feedback-'))
    const file = join(folder, 'user.sqlite')
    await fixture.sqlite.backup(file)
    const writer = new Database(file)
    writer.exec('BEGIN IMMEDIATE')
    const application = Application.getInstance()
    const paths = Object.create(buildPathRegistry(), {
      'app.database.file': { value: file },
      'app.database.migrations': { value: resolveMigrationsPath() }
    })
    application.__setPathMapForTesting(paths)
    const signals = vi.spyOn(process, 'on')
    const appEvents = new EventEmitter()
    vi.spyOn(app, 'on').mockImplementation((name, listener) => {
      appEvents.on(name, listener)
      return app
    })
    const panel = Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true
      },
      show: () => {
        visible = true
      },
      webContents: { send: vi.fn() }
    })
    let visible = false
    let destroyed = false
    const create = vi.spyOn(nativeWindow, 'createNativeWindow').mockReturnValue(panel as unknown as BrowserWindow)
    vi.spyOn(nativeWindow, 'loadWindowEntry').mockResolvedValue(undefined)
    const started = Promise.withResolvers<void>()
    const subscription = onDatabaseUpgradeStarted(() => started.resolve())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      writer.close()
      const db = application.get('DbService').getDb() as DbType & { $client: Database.Database }
      db.$client.close()
      subscription.dispose()
      for (const [event, handler] of signals.mock.calls) {
        if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, handler)
      }
      vi.useRealTimers()
      vi.restoreAllMocks()
      LifecycleManager.reset()
      ServiceContainer.reset()
      BaseService.resetInstances()
      Reflect.set(Application, 'instance', null)
      rmSync(folder, { recursive: true, force: true })
    })

    application.registerAll([DbService])
    const second = Promise.withResolvers<void>()
    if (stage === 'second') {
      const lifecycle = application.getLifecycleManager()
      const start = lifecycle.startPhase.bind(lifecycle)
      vi.spyOn(lifecycle, 'startPhase').mockImplementation(async (phase) => {
        await start(phase)
        if (phase === Phase.WhenReady) {
          const db = application.get('DbService').getDb() as DbType & { $client: Database.Database }
          writer.exec('BEGIN IMMEDIATE')
          const cleanup = runDatabaseUpgrade(db.$client, null)
          second.resolve()
          await cleanup
        }
      })
    }
    const boot = application.bootstrap(watchDatabaseUpgradeWindow)
    await Promise.race([
      started.promise,
      boot.then(() => {
        throw new Error('Expected a pending database upgrade')
      })
    ])
    expect(isPrevented(appEvents, 'before-quit')).toBe(true)
    expect(application.isQuitting).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(create).not.toHaveBeenCalled()

    if (stage === 'second') {
      writer.exec('ROLLBACK')
      await Promise.race([second.promise, boot])
      await vi.advanceTimersByTimeAsync(999)
      expect(create).not.toHaveBeenCalled()
    }
    if (stage !== 'quick') {
      await vi.advanceTimersByTimeAsync(1)
      expect(isPrevented(panel, 'close')).toBe(true)
      expect(application.startupPanel).toBeUndefined()
      if (stage === 'painted' || stage === 'second') {
        panel.emit('ready-to-show')
        await vi.advanceTimersByTimeAsync(0)
        expect(visible).toBe(true)
      }
    }
    writer.exec('ROLLBACK')
    await boot
    await vi.advanceTimersByTimeAsync(1000)
    if (stage === 'quick') expect(create).not.toHaveBeenCalled()
    if (stage === 'loading') {
      panel.emit('ready-to-show')
      expect(destroyed).toBe(true)
      expect(visible).toBe(false)
    }
    if (stage === 'painted' || stage === 'second') {
      expect(application.startupPanel).toBe(panel)
      expect(panel.webContents.send).toHaveBeenCalledWith(DATABASE_UPGRADE_COMPLETED_CHANNEL)
      expect(isPrevented(panel, 'close')).toBe(false)
      application.dismissStartupPanel()
      expect(destroyed).toBe(true)
    }
    expect(isPrevented(appEvents, 'before-quit')).toBe(false)
  }
)

it('presents the upgrade window even when app.tray.on_launch is enabled', async ({ onTestFinished }) => {
  const folder = mkdtempSync(join(tmpdir(), 'startup-feedback-tray-'))
  const file = join(folder, 'user.sqlite')
  await fixture.sqlite.backup(file)
  const writer = new Database(file)
  writer
    .prepare(
      "INSERT INTO preference (scope, key, value, created_at, updated_at) VALUES ('default', 'app.tray.on_launch', 'true', 1, 1)"
    )
    .run()
  writer.exec('BEGIN IMMEDIATE')
  const application = Application.getInstance()
  const paths = Object.create(buildPathRegistry(), {
    'app.database.file': { value: file },
    'app.database.migrations': { value: resolveMigrationsPath() }
  })
  application.__setPathMapForTesting(paths)
  const signals = vi.spyOn(process, 'on')
  const appEvents = new EventEmitter()
  vi.spyOn(app, 'on').mockImplementation((name, listener) => {
    appEvents.on(name, listener)
    return app
  })
  let visible = false
  let destroyed = false
  const panel = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true
    },
    show: () => {
      visible = true
    },
    webContents: { send: vi.fn() }
  })
  vi.spyOn(nativeWindow, 'createNativeWindow').mockReturnValue(panel as unknown as BrowserWindow)
  vi.spyOn(nativeWindow, 'loadWindowEntry').mockResolvedValue(undefined)
  const started = Promise.withResolvers<void>()
  const subscription = onDatabaseUpgradeStarted(() => started.resolve())
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    writer.close()
    const db = application.get('DbService').getDb() as DbType & { $client: Database.Database }
    db.$client.close()
    subscription.dispose()
    for (const [event, handler] of signals.mock.calls) {
      if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, handler)
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
    LifecycleManager.reset()
    ServiceContainer.reset()
    BaseService.resetInstances()
    Reflect.set(Application, 'instance', null)
    rmSync(folder, { recursive: true, force: true })
  })

  application.registerAll([DbService])
  const boot = application.bootstrap(watchDatabaseUpgradeWindow)
  await Promise.race([
    started.promise,
    boot.then(() => {
      throw new Error('Expected a pending database upgrade')
    })
  ])

  await vi.advanceTimersByTimeAsync(1000)
  panel.emit('ready-to-show')
  await vi.advanceTimersByTimeAsync(0)
  expect(visible).toBe(true)
  expect(application.startupPanel).toBe(panel)

  writer.exec('ROLLBACK')
  await boot
  expect(panel.webContents.send).toHaveBeenCalledWith(DATABASE_UPGRADE_COMPLETED_CHANNEL)
  application.dismissStartupPanel()
  expect(destroyed).toBe(true)
})

it('releases the SQLite connection when the migration resources are missing', async ({ onTestFinished }) => {
  const folder = mkdtempSync(join(tmpdir(), 'missing-migration-resources-'))
  const file = join(folder, 'user.sqlite')
  await fixture.sqlite.backup(file)
  const application = Application.getInstance()
  const migrations = join(folder, 'migrations')
  application.__setPathMapForTesting(
    Object.create(buildPathRegistry(), {
      'app.database.file': { value: file },
      'app.database.migrations': { value: migrations }
    })
  )
  application.registerAll([DbService])
  const service = application.get('DbService')
  const sqlite = service['sqlite']
  onTestFinished(() => {
    if (sqlite.open) sqlite.close()
    LifecycleManager.reset()
    ServiceContainer.reset()
    BaseService.resetInstances()
    Reflect.set(Application, 'instance', null)
    rmSync(folder, { recursive: true, force: true })
  })

  await expect(service._doInit()).rejects.toThrow(/_journal\.json/)
  expect(sqlite.open).toBe(false)
})
