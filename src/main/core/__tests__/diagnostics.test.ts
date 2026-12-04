import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Session } from 'node:inspector'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { POST_BOOT_DIAGNOSTICS_DURATION_MS, startPostBootDiagnostics } from '@main/core/diagnostics'

interface FakeInspectorState {
  connectedSessions: Set<Session>
  startedSessions: Set<Session>
  samplingIntervals: number[]
  failMethod?: string
  stopBlocker?: Promise<void>
}

const SAMPLE_PROFILE = {
  nodes: [{ id: 1, callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 } }],
  startTime: 0,
  endTime: 1000,
  samples: [1],
  timeDeltas: [1000]
}

function installStatefulInspectorFake(state: FakeInspectorState): void {
  vi.spyOn(Session.prototype, 'connect').mockImplementation(function (this: Session) {
    if (state.connectedSessions.has(this)) {
      throw new Error('Inspector session is already connected')
    }
    state.connectedSessions.add(this)
  })

  vi.spyOn(Session.prototype, 'disconnect').mockImplementation(function (this: Session) {
    state.connectedSessions.delete(this)
    state.startedSessions.delete(this)
  })

  vi.spyOn(Session.prototype, 'post').mockImplementation(function (
    this: Session,
    method: string,
    paramsOrCallback?: unknown,
    maybeCallback?: unknown
  ) {
    const callback = (typeof paramsOrCallback === 'function' ? paramsOrCallback : maybeCallback) as
      | ((err: Error | null, result?: unknown) => void)
      | undefined
    const params = typeof paramsOrCallback === 'object' && paramsOrCallback !== null ? paramsOrCallback : undefined

    const finish = (err: Error | null, result?: unknown) => {
      callback?.(err, result)
    }

    if (!state.connectedSessions.has(this)) {
      finish(new Error(`Inspector session not connected for ${method}`))
      return
    }

    if (state.failMethod === method) {
      finish(new Error(`Simulated inspector failure on ${method}`))
      return
    }

    if (method === 'Profiler.setSamplingInterval') {
      if (params && 'interval' in params && typeof params.interval === 'number') {
        state.samplingIntervals.push(params.interval)
      }
      finish(null, {})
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
      const completeStop = () => {
        state.startedSessions.delete(this)
        finish(null, { profile: SAMPLE_PROFILE })
      }
      if (state.stopBlocker) {
        void state.stopBlocker.then(completeStop)
        return
      }
      completeStop()
      return
    }

    finish(null, {})
  })
}

describe('startPostBootDiagnostics', () => {
  let tempDir: string
  let inspectorState: FakeInspectorState

  const logMessages = (level: 'info' | 'warn'): string[] =>
    mockMainLoggerService[level].mock.calls.map((call) => String(call[0]))

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cherry-diagnostics-'))
    inspectorState = {
      connectedSessions: new Set(),
      startedSessions: new Set(),
      samplingIntervals: []
    }
    installStatefulInspectorFake(inspectorState)
    mockMainLoggerService.info.mockClear()
    mockMainLoggerService.warn.mockClear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('stays active at 299,999 ms, stops and writes once at 300,000 ms, and disconnects', async () => {
    const profilePath = join(tempDir, 'post-boot.cpuprofile')
    const handle = await startPostBootDiagnostics(profilePath)

    expect(inspectorState.samplingIntervals).toEqual([1000])
    expect(inspectorState.connectedSessions.size).toBe(1)
    expect(logMessages('info')).toContainEqual(expect.stringMatching(/\[Diagnostics\/post-boot\].*300000ms/))
    expect(logMessages('info')).toContainEqual(expect.stringContaining(profilePath))

    await vi.advanceTimersByTimeAsync(POST_BOOT_DIAGNOSTICS_DURATION_MS - 1)
    expect(existsSync(profilePath)).toBe(false)
    expect(inspectorState.connectedSessions.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(existsSync(profilePath)).toBe(true)
    const parsed = JSON.parse(readFileSync(profilePath, 'utf8')) as { nodes: unknown[] }
    expect(Array.isArray(parsed.nodes)).toBe(true)
    expect(parsed.nodes.length).toBeGreaterThan(0)
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(
      logMessages('info').some(
        (msg) => msg.includes('[Diagnostics/post-boot]') && msg.includes(profilePath) && msg.includes('300000.0ms')
      )
    ).toBe(true)

    // Subsequent stop after expiry must be a no-op and must not rewrite the profile.
    rmSync(profilePath)
    await handle.stop()
    expect(existsSync(profilePath)).toBe(false)
  })

  it('joins concurrent and repeated stop calls into one write and clears the timer', async () => {
    const stopDeferred = Promise.withResolvers<void>()
    inspectorState.stopBlocker = stopDeferred.promise

    const profilePath = join(tempDir, 'post-boot.cpuprofile')
    const handle = await startPostBootDiagnostics(profilePath)

    await vi.advanceTimersByTimeAsync(12_345)

    const first = handle.stop()
    const second = handle.stop()
    expect(first).toBe(second)
    expect(vi.getTimerCount()).toBe(0)

    stopDeferred.resolve()
    await Promise.all([first, second])

    expect(existsSync(profilePath)).toBe(true)
    const parsed = JSON.parse(readFileSync(profilePath, 'utf8')) as { nodes: unknown[] }
    expect(Array.isArray(parsed.nodes)).toBe(true)
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(logMessages('info')).toContainEqual(expect.stringMatching(/\[Diagnostics\/post-boot\].*12345\.0ms/))
    expect(logMessages('info')).toContainEqual(expect.stringContaining(profilePath))

    rmSync(profilePath)
    await handle.stop()
    expect(existsSync(profilePath)).toBe(false)
  })

  it('releases an acquired inspector session and skips timer creation if startup fails', async () => {
    inspectorState.failMethod = 'Profiler.start'
    const profilePath = join(tempDir, 'post-boot.cpuprofile')

    const handle = await startPostBootDiagnostics(profilePath)

    expect(inspectorState.samplingIntervals).toEqual([1000])
    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(existsSync(profilePath)).toBe(false)
    expect(logMessages('warn')).toContainEqual(expect.stringContaining('[Diagnostics/post-boot]'))
    expect(logMessages('warn')).toContainEqual(expect.stringContaining(profilePath))

    await expect(handle.stop()).resolves.toBeUndefined()
    expect(existsSync(profilePath)).toBe(false)
  })

  it('logs file-write failures, releases the inspector session, and never rejects on stop or expiry', async () => {
    const dirTarget = join(tempDir, 'dir-as-file')
    mkdirSync(dirTarget)

    const earlyHandle = await startPostBootDiagnostics(dirTarget)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(earlyHandle.stop()).resolves.toBeUndefined()

    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(logMessages('warn')).toContainEqual(expect.stringMatching(/\[Diagnostics\/post-boot\].*5000\.0ms/))
    expect(logMessages('warn')).toContainEqual(expect.stringContaining(dirTarget))

    mockMainLoggerService.warn.mockClear()

    const expiredHandle = await startPostBootDiagnostics(dirTarget)
    await vi.advanceTimersByTimeAsync(POST_BOOT_DIAGNOSTICS_DURATION_MS)

    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(logMessages('warn')).toContainEqual(expect.stringMatching(/\[Diagnostics\/post-boot\].*300000\.0ms/))
    expect(logMessages('warn')).toContainEqual(expect.stringContaining(dirTarget))

    await expect(expiredHandle.stop()).resolves.toBeUndefined()
  })

  it('logs inspector stop failures, releases the session, and resolves cleanly', async () => {
    inspectorState.failMethod = 'Profiler.stop'
    const profilePath = join(tempDir, 'post-boot.cpuprofile')

    const handle = await startPostBootDiagnostics(profilePath)
    await expect(handle.stop()).resolves.toBeUndefined()

    expect(inspectorState.connectedSessions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(existsSync(profilePath)).toBe(false)
    expect(logMessages('warn')).toContainEqual(expect.stringContaining('[Diagnostics/post-boot]'))
    expect(logMessages('warn')).toContainEqual(expect.stringContaining(profilePath))
  })

  it('rotates an existing profile to .prev at capture start so an unwritten capture leaves the canonical path absent', async () => {
    const filename = 'post-boot.cpuprofile'
    const profilePath = join(tempDir, filename)
    const previousPath = `${profilePath}.prev`
    const launch1 = Buffer.from(JSON.stringify({ nodes: [{ id: 1, callFrame: { functionName: 'launch1' } }] }))
    writeFileSync(profilePath, launch1)

    const secondCapture = await startPostBootDiagnostics(profilePath)
    expect(existsSync(profilePath)).toBe(false)
    expect(readFileSync(previousPath)).toEqual(launch1)

    await secondCapture.stop()
    expect(JSON.parse(readFileSync(profilePath, 'utf8'))).toEqual(SAMPLE_PROFILE)
    expect(readFileSync(previousPath)).toEqual(launch1)

    const thirdCapture = await startPostBootDiagnostics(profilePath)
    expect(existsSync(profilePath)).toBe(false)
    expect(JSON.parse(readFileSync(previousPath, 'utf8'))).toEqual(SAMPLE_PROFILE)
    expect(readdirSync(tempDir)).toEqual([`${filename}.prev`])
    await thirdCapture.stop()
  })
})
