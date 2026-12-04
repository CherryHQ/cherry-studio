import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import type { Session } from 'node:inspector'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Application as ApplicationInstance } from '@application'
import type { PathMap } from '@main/core/paths/pathRegistry'

// Keep real Application across vi.resetModules() so bootstrap() and LifecycleManager share it.
vi.unmock('@application')

interface FakeInspectorState {
  sessionCount: number
  sessionIds: WeakMap<Session, number>
  connectedSessions: Set<Session>
  startedSessions: Set<Session>
  failOn?: (sessionId: number, method: string) => boolean
  blockOn?: (sessionId: number, method: string) => Promise<void> | undefined
}

const SAMPLE_PROFILE = {
  nodes: [{ id: 1, callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 } }],
  startTime: 0,
  endTime: 1000,
  samples: [1],
  timeDeltas: [1000]
}

interface CpuProfileData {
  nodes: Array<{
    id: number
    callFrame: { functionName: string }
  }>
  samples?: number[]
}

let sentinelSink = 0

function postBootSentinelWorkload(): number {
  const deadline = performance.now() + 80
  let acc = 0
  while (performance.now() < deadline) {
    acc = (acc * 31 + 17) | 0
  }
  return acc
}

function installStatefulInspectorFake(SessionClass: typeof Session, state: FakeInspectorState): void {
  vi.spyOn(SessionClass.prototype, 'connect').mockImplementation(function (this: Session) {
    if (state.connectedSessions.has(this)) {
      throw new Error('Inspector session is already connected')
    }
    state.sessionCount += 1
    state.sessionIds.set(this, state.sessionCount)
    state.connectedSessions.add(this)
  })

  vi.spyOn(SessionClass.prototype, 'disconnect').mockImplementation(function (this: Session) {
    state.connectedSessions.delete(this)
    state.startedSessions.delete(this)
  })

  vi.spyOn(SessionClass.prototype, 'post').mockImplementation(function (
    this: Session,
    method: string,
    paramsOrCallback?: unknown,
    maybeCallback?: unknown
  ) {
    const callback = (typeof paramsOrCallback === 'function' ? paramsOrCallback : maybeCallback) as
      | ((err: Error | null, result?: unknown) => void)
      | undefined

    const finish = (err: Error | null, result?: unknown) => {
      const blocker = state.blockOn?.(state.sessionIds.get(this) ?? 0, method)
      if (blocker) {
        void blocker.then(() => callback?.(err, result))
      } else {
        callback?.(err, result)
      }
    }

    if (!state.connectedSessions.has(this)) {
      finish(new Error(`Inspector session not connected for ${method}`))
      return
    }

    const sessionId = state.sessionIds.get(this) ?? 0
    if (state.failOn?.(sessionId, method)) {
      finish(new Error(`Simulated inspector failure on session ${sessionId} (${method})`))
      return
    }

    if (method === 'Profiler.start') {
      state.startedSessions.add(this)
      finish(null, {})
      return
    }

    if (method === 'Profiler.stop') {
      if (!state.startedSessions.has(this)) {
        finish(new Error('Profiler has not been started or was already stopped'))
        return
      }
      state.startedSessions.delete(this)
      finish(null, { profile: SAMPLE_PROFILE })
      return
    }

    finish(null, {})
  })
}

describe('Application post-boot diagnostics', () => {
  let tempDir: string
  let logsDir: string
  let savedDiagnosticsEnv: string | undefined
  let initialSigint: Set<NodeJS.SignalsListener>
  let initialSigterm: Set<NodeJS.SignalsListener>

  beforeEach(() => {
    savedDiagnosticsEnv = process.env.CS_DIAGNOSTICS
    initialSigint = new Set(process.listeners('SIGINT'))
    initialSigterm = new Set(process.listeners('SIGTERM'))
    tempDir = mkdtempSync(join(tmpdir(), 'cherry-app-diagnostics-'))
    logsDir = join(tempDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()

    for (const listener of process.listeners('SIGINT')) {
      if (!initialSigint.has(listener)) {
        process.off('SIGINT', listener)
      }
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (!initialSigterm.has(listener)) {
        process.off('SIGTERM', listener)
      }
    }

    if (savedDiagnosticsEnv === undefined) {
      delete process.env.CS_DIAGNOSTICS
    } else {
      process.env.CS_DIAGNOSTICS = savedDiagnosticsEnv
    }

    rmSync(tempDir, { recursive: true, force: true })
  })

  async function loadHarness(enabled: boolean) {
    if (enabled) {
      process.env.CS_DIAGNOSTICS = '1'
    } else {
      delete process.env.CS_DIAGNOSTICS
    }

    vi.resetModules()

    const electron = await import('electron')
    const { Session } = await import('node:inspector')
    const { Application } = await import('@application')
    const { BaseService, Injectable, LifecycleManager, ServiceContainer, SERVICE_STOP_TIMEOUT_MS } =
      await import('@main/core/lifecycle')
    const { bootConfigService } = await import('@main/data/bootConfig')
    const { loggerService } = await import('@logger')
    const { POST_BOOT_DIAGNOSTICS_DURATION_MS, POST_BOOT_DIAGNOSTICS_FILENAME } = await import('@main/core/diagnostics')

    LifecycleManager.reset()
    ServiceContainer.reset()
    BaseService.resetInstances()
    ;(Application as unknown as { instance: ApplicationInstance | null }).instance = null

    const appOn = vi.fn<(event: string, listener: (event: { preventDefault: () => void }) => void) => void>()
    Object.assign(electron.app, {
      on: appOn,
      exit: vi.fn(),
      quit: vi.fn(),
      whenReady: vi.fn().mockResolvedValue(undefined)
    })

    vi.spyOn(bootConfigService, 'hasLoadError').mockReturnValue(false)
    vi.spyOn(bootConfigService, 'flush').mockImplementation(() => {})

    const logger = loggerService as unknown as {
      finish: () => void
      info: ReturnType<typeof vi.fn>
      warn: ReturnType<typeof vi.fn>
      error: ReturnType<typeof vi.fn>
    }
    vi.spyOn(logger, 'finish').mockImplementation(() => {})
    logger.info.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()

    const application = Application.getInstance()
    application.__setPathMapForTesting({ 'app.logs': logsDir } as PathMap)

    return {
      app: electron.app,
      appOn,
      application,
      BaseService,
      Injectable,
      Session,
      logger,
      POST_BOOT_DIAGNOSTICS_DURATION_MS,
      POST_BOOT_DIAGNOSTICS_FILENAME,
      SERVICE_STOP_TIMEOUT_MS
    }
  }

  const logMessages = (spy: ReturnType<typeof vi.fn>): string[] => spy.mock.calls.map((call) => String(call[0]))

  it('performs no diagnostic resource acquisition, path lookup, or file writes when disabled', async () => {
    vi.useFakeTimers()
    const { application, BaseService, Injectable, Session } = await loadHarness(false)

    const connectSpy = vi.spyOn(Session.prototype, 'connect')
    const getPathSpy = vi.spyOn(application, 'getPath')
    const events: string[] = []

    @Injectable('DisabledDiagService')
    class DisabledDiagService extends BaseService {
      protected override onInit() {
        events.push('onInit')
      }
      protected override onAllReady() {
        events.push('onAllReady')
      }
      protected override onStop() {
        events.push('onStop')
      }
      protected override onDestroy() {
        events.push('onDestroy')
      }
    }

    application.register(DisabledDiagService)
    await application.bootstrap()

    expect(events).toEqual(['onInit', 'onAllReady'])
    expect(connectSpy).not.toHaveBeenCalled()
    expect(getPathSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    expect(readdirSync(logsDir)).toEqual([])

    await vi.advanceTimersByTimeAsync(300_000)
    await application.shutdown()

    expect(events).toEqual(['onInit', 'onAllReady', 'onStop', 'onDestroy'])
    expect(connectSpy).not.toHaveBeenCalled()
    expect(readdirSync(logsDir)).toEqual([])
  })

  it('starts post-boot capture after whenReady profiling and before onAllReady, then writes once at 300,000 ms', async () => {
    vi.useFakeTimers()
    const {
      application,
      BaseService,
      Injectable,
      Session,
      POST_BOOT_DIAGNOSTICS_DURATION_MS,
      POST_BOOT_DIAGNOSTICS_FILENAME
    } = await loadHarness(true)

    const inspectorState: FakeInspectorState = {
      sessionCount: 0,
      sessionIds: new WeakMap(),
      connectedSessions: new Set(),
      startedSessions: new Set()
    }
    installStatefulInspectorFake(Session, inspectorState)

    const observations: {
      bootProfileExistsBeforeAllReady: boolean
      postBootProfileExistsBeforeAllReady: boolean
      activeSessionsAtAllReady: number
    }[] = []
    const lifecycleEvents: string[] = []

    @Injectable('ObservedStartupService')
    class ObservedStartupService extends BaseService {
      protected override onAllReady() {
        observations.push({
          bootProfileExistsBeforeAllReady: existsSync(join(logsDir, 'boot-whenReady.cpuprofile')),
          postBootProfileExistsBeforeAllReady: existsSync(join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME)),
          activeSessionsAtAllReady: inspectorState.connectedSessions.size
        })
      }
      protected override onStop() {
        lifecycleEvents.push('onStop')
      }
      protected override onDestroy() {
        lifecycleEvents.push('onDestroy')
      }
    }

    application.register(ObservedStartupService)
    await application.bootstrap()

    expect(observations).toEqual([
      {
        bootProfileExistsBeforeAllReady: true,
        postBootProfileExistsBeforeAllReady: false,
        activeSessionsAtAllReady: 1
      }
    ])

    const postBootPath = join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME)

    await vi.advanceTimersByTimeAsync(POST_BOOT_DIAGNOSTICS_DURATION_MS - 1)
    expect(existsSync(postBootPath)).toBe(false)
    expect(inspectorState.connectedSessions.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(existsSync(postBootPath)).toBe(true)
    const parsed = JSON.parse(readFileSync(postBootPath, 'utf8')) as CpuProfileData
    expect(Array.isArray(parsed.nodes)).toBe(true)
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    rmSync(postBootPath)
    await application.shutdown()

    expect(lifecycleEvents).toEqual(['onStop', 'onDestroy'])
    expect(existsSync(postBootPath)).toBe(false)
  })

  it('writes post-boot profile once on shutdown before expiry and clears pending timers', async () => {
    vi.useFakeTimers()
    const { application, BaseService, Injectable, Session, logger, POST_BOOT_DIAGNOSTICS_FILENAME } =
      await loadHarness(true)

    const inspectorState: FakeInspectorState = {
      sessionCount: 0,
      sessionIds: new WeakMap(),
      connectedSessions: new Set(),
      startedSessions: new Set()
    }
    installStatefulInspectorFake(Session, inspectorState)

    const lifecycleEvents: string[] = []

    @Injectable('EarlyShutdownService')
    class EarlyShutdownService extends BaseService {
      protected override onStop() {
        lifecycleEvents.push('onStop')
      }
      protected override onDestroy() {
        lifecycleEvents.push('onDestroy')
      }
    }

    application.register(EarlyShutdownService)
    await application.bootstrap()

    const postBootPath = join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME)

    await vi.advanceTimersByTimeAsync(45_000)
    expect(existsSync(postBootPath)).toBe(false)
    expect(inspectorState.connectedSessions.size).toBe(1)

    await application.shutdown()

    expect(lifecycleEvents).toEqual(['onStop', 'onDestroy'])
    expect(existsSync(postBootPath)).toBe(true)
    const parsed = JSON.parse(readFileSync(postBootPath, 'utf8')) as CpuProfileData
    expect(Array.isArray(parsed.nodes)).toBe(true)
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    const infoLogs = logMessages(logger.info)
    const writtenLog = infoLogs.find(
      (msg) => msg.includes('[Diagnostics/post-boot]') && msg.includes(postBootPath) && msg.includes('45000.0ms')
    )
    expect(writtenLog).toBeDefined()

    rmSync(postBootPath)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(existsSync(postBootPath)).toBe(false)
  })

  it('logs inspector startup failure without suppressing allReady or service teardown', async () => {
    vi.useFakeTimers()
    const { application, BaseService, Injectable, Session, logger, POST_BOOT_DIAGNOSTICS_FILENAME } =
      await loadHarness(true)

    const inspectorState: FakeInspectorState = {
      sessionCount: 0,
      sessionIds: new WeakMap(),
      connectedSessions: new Set(),
      startedSessions: new Set(),
      failOn: (sessionId, method) => sessionId === 2 && method === 'Profiler.start'
    }
    installStatefulInspectorFake(Session, inspectorState)

    const lifecycleEvents: string[] = []

    @Injectable('ResilientStartService')
    class ResilientStartService extends BaseService {
      protected override onAllReady() {
        lifecycleEvents.push('onAllReady')
      }
      protected override onStop() {
        lifecycleEvents.push('onStop')
      }
      protected override onDestroy() {
        lifecycleEvents.push('onDestroy')
      }
    }

    application.register(ResilientStartService)
    await application.bootstrap()

    expect(lifecycleEvents).toEqual(['onAllReady'])
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(existsSync(join(logsDir, 'boot-whenReady.cpuprofile'))).toBe(true)
    expect(existsSync(join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME))).toBe(false)
    expect(logMessages(logger.warn)).toContainEqual(expect.stringContaining('[Diagnostics/post-boot]'))

    await application.shutdown()
    expect(lifecycleEvents).toEqual(['onAllReady', 'onStop', 'onDestroy'])
  })

  it('logs file-write failure during shutdown, releases the active session, and does not block teardown', async () => {
    vi.useFakeTimers()
    const { application, BaseService, Injectable, Session, logger, POST_BOOT_DIAGNOSTICS_FILENAME } =
      await loadHarness(true)

    const inspectorState: FakeInspectorState = {
      sessionCount: 0,
      sessionIds: new WeakMap(),
      connectedSessions: new Set(),
      startedSessions: new Set()
    }
    installStatefulInspectorFake(Session, inspectorState)

    const lifecycleEvents: string[] = []

    @Injectable('ResilientStopService')
    class ResilientStopService extends BaseService {
      protected override onStop() {
        lifecycleEvents.push('onStop')
      }
      protected override onDestroy() {
        lifecycleEvents.push('onDestroy')
      }
    }

    application.register(ResilientStopService)
    await application.bootstrap()

    // Turning the target path into a directory makes real writeFileSync fail with EISDIR.
    mkdirSync(join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME))

    await application.shutdown()

    expect(lifecycleEvents).toEqual(['onStop', 'onDestroy'])
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(logMessages(logger.warn)).toContainEqual(expect.stringContaining('[Diagnostics/post-boot]'))
  })

  it('captures a real inspector profile attributing a post-allReady workload outside boot-whenReady', async () => {
    const { application, BaseService, Injectable, POST_BOOT_DIAGNOSTICS_FILENAME } = await loadHarness(true)
    const workloadDone = Promise.withResolvers<void>()

    @Injectable('RealInspectorWorkloadService')
    class RealInspectorWorkloadService extends BaseService {
      protected override onAllReady() {
        setTimeout(() => {
          sentinelSink ^= postBootSentinelWorkload()
          workloadDone.resolve()
        }, 10)
      }
    }

    application.register(RealInspectorWorkloadService)
    await application.bootstrap()
    await workloadDone.promise
    await application.shutdown()

    const bootProfilePath = join(logsDir, 'boot-whenReady.cpuprofile')
    const postBootProfilePath = join(logsDir, POST_BOOT_DIAGNOSTICS_FILENAME)

    expect(existsSync(bootProfilePath)).toBe(true)
    expect(existsSync(postBootProfilePath)).toBe(true)

    const bootProfile = JSON.parse(readFileSync(bootProfilePath, 'utf8')) as CpuProfileData
    const postBootProfile = JSON.parse(readFileSync(postBootProfilePath, 'utf8')) as CpuProfileData

    expect(Array.isArray(bootProfile.nodes)).toBe(true)
    expect(bootProfile.nodes.some((node) => node.callFrame.functionName === 'postBootSentinelWorkload')).toBe(false)

    expect(Array.isArray(postBootProfile.nodes)).toBe(true)
    expect(Array.isArray(postBootProfile.samples)).toBe(true)
    expect(postBootProfile.samples!.length).toBeGreaterThan(0)
    expect(postBootProfile.nodes.some((node) => node.callFrame.functionName === 'postBootSentinelWorkload')).toBe(true)
    expect(typeof sentinelSink).toBe('number')
  })

  async function startCaptureWithDeferredInspector() {
    vi.useFakeTimers()
    const { app, appOn, application, BaseService, Injectable, Session, logger, SERVICE_STOP_TIMEOUT_MS } =
      await loadHarness(true)
    const start = Promise.withResolvers<void>()
    const stop = Promise.withResolvers<void>()
    const startReached = Promise.withResolvers<void>()
    const stopReached = Promise.withResolvers<void>()
    const inspectorState: FakeInspectorState = {
      sessionCount: 0,
      sessionIds: new WeakMap(),
      connectedSessions: new Set(),
      startedSessions: new Set(),
      blockOn: (sessionId, method) => {
        if (sessionId !== 2) return
        if (method === 'Profiler.start') {
          startReached.resolve()
          return start.promise
        }
        if (method === 'Profiler.stop') {
          stopReached.resolve()
          return stop.promise
        }
        return undefined
      }
    }
    installStatefulInspectorFake(Session, inspectorState)

    const lifecycleEvents: string[] = []
    @Injectable('ShutdownObservationService')
    class ShutdownObservationService extends BaseService {
      protected override onStop() {
        lifecycleEvents.push('onStop')
      }
      protected override onDestroy() {
        lifecycleEvents.push('onDestroy')
      }
    }
    application.register(ShutdownObservationService)

    const profilePath = join(logsDir, 'post-boot.cpuprofile')
    const captureExit = vi.fn((code?: number) => ({
      code,
      profile: existsSync(profilePath) ? (JSON.parse(readFileSync(profilePath, 'utf8')) as CpuProfileData) : null,
      connectedSessions: inspectorState.connectedSessions.size,
      lifecycleEvents: [...lifecycleEvents],
      timers: vi.getTimerCount()
    }))
    vi.mocked(app.exit).mockImplementation(captureExit)

    const emitQuit = (eventName: 'before-quit' | 'will-quit') => {
      const listener = appOn.mock.calls.find(([event]) => event === eventName)?.[1]
      expect(listener).toBeTypeOf('function')
      const preventDefault = vi.fn()
      listener?.({ preventDefault })
      if (eventName === 'will-quit') expect(preventDefault).toHaveBeenCalled()
    }

    const bootstrapPromise = application.bootstrap()
    await startReached.promise
    return {
      bootstrapPromise,
      budget: SERVICE_STOP_TIMEOUT_MS,
      captureExit,
      emitQuit,
      inspectorState,
      lifecycleEvents,
      logger,
      profilePath,
      start,
      stop,
      stopReached
    }
  }

  it.each([
    { label: '1A: will-quit during start', quitDuringStart: true },
    { label: '1B: will-quit during before-quit cleanup', quitDuringStart: false }
  ])(
    'joins pending post-boot capture startup and cleanup before will-quit exits ($label)',
    async ({ quitDuringStart }) => {
      const { bootstrapPromise, captureExit, emitQuit, lifecycleEvents, start, stop, stopReached } =
        await startCaptureWithDeferredInspector()

      if (quitDuringStart) {
        emitQuit('will-quit')
        await vi.advanceTimersByTimeAsync(0)
        expect(captureExit).not.toHaveBeenCalled()
      } else {
        emitQuit('before-quit')
      }

      start.resolve()
      await stopReached.promise
      if (!quitDuringStart) emitQuit('will-quit')
      await vi.advanceTimersByTimeAsync(0)
      expect(captureExit).not.toHaveBeenCalled()
      expect(lifecycleEvents).toEqual([])

      stop.resolve()
      await bootstrapPromise
      await vi.advanceTimersByTimeAsync(0)
      expect(captureExit.mock.results[0]?.value).toEqual({
        code: 0,
        profile: SAMPLE_PROFILE,
        connectedSessions: 0,
        lifecycleEvents: ['onStop', 'onDestroy'],
        timers: 0
      })
    }
  )

  it.each([
    { label: 'startup stays pending', startDelay: null },
    { label: 'startup spends part of the budget before stop hangs', startDelay: 2_000 }
  ])(
    'bounds waiting on a stuck post-boot diagnostics startup so will-quit still runs teardown and exits cleanly ($label)',
    async ({ startDelay }) => {
      const {
        bootstrapPromise,
        budget,
        captureExit,
        emitQuit,
        inspectorState,
        logger,
        profilePath,
        start,
        stop,
        stopReached
      } = await startCaptureWithDeferredInspector()
      const forceExit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
      emitQuit('will-quit')

      if (startDelay !== null) {
        await vi.advanceTimersByTimeAsync(startDelay)
        start.resolve()
        await stopReached.promise
      }
      await vi.advanceTimersByTimeAsync(budget - (startDelay ?? 0) - 1)
      expect(captureExit).not.toHaveBeenCalled()
      expect(forceExit).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(logMessages(logger.warn)).toContainEqual(expect.stringMatching(/\[Diagnostics\/post-boot\].*timed out/i))
      expect(captureExit.mock.results[0]?.value).toEqual({
        code: 0,
        profile: null,
        connectedSessions: 1,
        lifecycleEvents: ['onStop', 'onDestroy'],
        timers: 0
      })
      expect(forceExit).not.toHaveBeenCalled()

      start.resolve()
      await stopReached.promise
      stop.resolve()
      await bootstrapPromise
      await vi.advanceTimersByTimeAsync(0)
      expect(JSON.parse(readFileSync(profilePath, 'utf8'))).toEqual(SAMPLE_PROFILE)
      expect(inspectorState.startedSessions.size).toBe(0)
      expect(inspectorState.connectedSessions.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    }
  )
})
