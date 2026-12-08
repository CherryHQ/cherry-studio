import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { SandboxSpec } from '@cherrystudio/sandbox/types'
import { BaseService } from '@main/core/lifecycle'
import { getDependencies } from '@main/core/lifecycle/decorators'
import { sandboxRequestSchemas } from '@shared/ipc/schemas/sandbox'

import { SandboxDiagnosticsService } from '../SandboxDiagnosticsService'
import { SandboxService } from '../SandboxService'

const { launch, probeMock, getHostSupportMock } = vi.hoisted(() => ({
  launch: vi.fn(),
  probeMock: vi.fn(),
  getHostSupportMock: vi.fn(() => ({
    supported: true as const,
    platform: process.platform,
    osRelease: '10.0.26100',
    limitations: [] as string[]
  }))
}))
vi.mock('@cherrystudio/sandbox', () => ({
  SandboxManager: class {
    start = launch
    probe = probeMock
    dispose = vi.fn(async () => [])
    getHostSupport = getHostSupportMock
  }
}))

function fakeWindow(destroyed = false) {
  const webContents = new EventEmitter()
  return {
    isDestroyed: () => destroyed,
    webContents
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  launch.mockReset()
  probeMock.mockReset()
  getHostSupportMock.mockReset().mockReturnValue({
    supported: true,
    platform: process.platform,
    osRelease: '10.0.26100',
    limitations: []
  })
  BaseService.resetInstances()
})

describe('SandboxDiagnosticsService', () => {
  it('depends on SandboxService and WindowManager so diagnostics drain before sandbox shutdown', () => {
    expect(getDependencies(SandboxDiagnosticsService)).toEqual(['SandboxService', 'WindowManager'])
  })

  it('executes maximum-size source from a workspace file and removes it after completion', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-diag-service-'))
    const win = fakeWindow()
    const sandbox = new SandboxService()
    const diagnostics = new SandboxDiagnosticsService()

    vi.mocked(application.getPath).mockImplementation((key) => {
      if (key === 'feature.sandbox.temp') return root
      if (key === 'app.exe_file') return process.execPath
      throw new Error(`Unexpected path: ${key}`)
    })
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'SandboxService') return sandbox
      if (name === 'WindowManager') return { getWindow: (id: string) => (id === 'win-1' ? win : undefined) }
      throw new Error(`Unexpected service: ${name}`)
    }) as typeof application.get)

    await sandbox._doInit()
    await diagnostics._doInit()

    const body = 'process.stdout.write(JSON.stringify({value:42,commonjs:typeof require}))\n//'
    const code = body + '"'.repeat(32768 - body.length)
    const input = sandboxRequestSchemas['sandbox.run'].input.parse({ code, timeoutMs: 10000 })
    let script = ''
    launch.mockImplementation((spec: SandboxSpec) => {
      expect(spec.command.args).not.toContain('-e')
      expect(spec.command.args.join(' ').length).toBeLessThan(1024)
      script = spec.command.args.at(-1)!
      expect(readFileSync(script, 'utf8')).toBe(code)
      expect(path.dirname(script)).toBe(spec.command.cwd)
      const result = promisify(execFile)(process.execPath, [...spec.command.args], {
        cwd: spec.command.cwd,
        timeout: 10000
      })
      return {
        ready: Promise.resolve(),
        completion: result.then(() => ({ tree: 'unverified', cleanup: 'complete' })),
        stdout: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from((await result).stdout)
          }
        },
        stderr: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from((await result).stderr)
          }
        }
      }
    })
    try {
      const result = await diagnostics.run(input, 'win-1')
      expect(result.stdout).toBe('{"value":42,"commonjs":"function"}')
      expect(result.stderr).toBe('')
      expect(script).not.toBe('')
      expect(existsSync(script)).toBe(false)
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('aborts an active run when its owning window is destroyed and rejects unknown senders', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-diag-abort-'))
    const win = fakeWindow()
    const sandbox = new SandboxService()
    const diagnostics = new SandboxDiagnosticsService()

    vi.mocked(application.getPath).mockImplementation((key) => {
      if (key === 'feature.sandbox.temp') return root
      if (key === 'app.exe_file') return process.execPath
      throw new Error(`Unexpected path: ${key}`)
    })
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'SandboxService') return sandbox
      if (name === 'WindowManager') return { getWindow: (id: string) => (id === 'win-1' ? win : undefined) }
      throw new Error(`Unexpected service: ${name}`)
    }) as typeof application.get)

    await sandbox._doInit()
    await diagnostics._doInit()

    const input = sandboxRequestSchemas['sandbox.run'].input.parse({ code: '1+1', timeoutMs: 5000 })
    await expect(diagnostics.run(input, null)).rejects.toThrow('Sandbox requires a managed window')
    await expect(diagnostics.run(input, 'missing')).rejects.toThrow('Sandbox requires a managed window')

    let observedAbort = false
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      launch.mockImplementation((_spec: SandboxSpec, options?: { signal?: AbortSignal }) => {
        resolve()
        options?.signal?.addEventListener(
          'abort',
          () => {
            observedAbort = true
            finish()
          },
          { once: true }
        )
        const done = new Promise<void>((res) => {
          finish = res
        })
        return {
          ready: Promise.resolve(),
          completion: done.then(() => ({ tree: 'unverified', cleanup: 'complete', reason: 'cancelled' })),
          stdout: { async *[Symbol.asyncIterator]() {} },
          stderr: { async *[Symbol.asyncIterator]() {} }
        }
      })
    })
    try {
      const running = diagnostics.run(input, 'win-1')
      await started
      // Second concurrent run from the same window is rejected.
      await expect(diagnostics.run(input, 'win-1')).rejects.toThrow('Sandbox is busy')
      win.webContents.emit('destroyed')
      await running
      expect(observedAbort).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('intercepts probe, run, diagnose and request cleanly without touching temp files on unsupported OS', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-diag-unsupported-'))
    const win = fakeWindow()
    const sandbox = new SandboxService()
    const diagnostics = new SandboxDiagnosticsService()
    const unsupportedReason = 'This adapter requires Windows 11 23H2 or newer; MXC officially supports 24H2+'

    getHostSupportMock.mockReturnValue({
      supported: false,
      platform: 'win32',
      osRelease: '10.0.19045',
      code: 'UNSUPPORTED_OS_VERSION',
      reason: unsupportedReason
    } as never)

    vi.mocked(application.getPath).mockImplementation((key) => {
      if (key === 'feature.sandbox.temp') return root
      if (key === 'app.exe_file') return process.execPath
      throw new Error(`Unexpected path: ${key}`)
    })
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'SandboxService') return sandbox
      if (name === 'WindowManager') return { getWindow: (id: string) => (id === 'win-1' ? win : undefined) }
      throw new Error(`Unexpected service: ${name}`)
    }) as typeof application.get)

    await sandbox._doInit()
    await diagnostics._doInit()

    try {
      const probeResult = await diagnostics.probe()
      expect(probeResult.status).toBe('unavailable')
      expect(probeResult.hostSupport).toBe('unsupported_os_version')
      expect(probeResult.reason).toBe(unsupportedReason)

      const runResult = await diagnostics.run({ code: 'console.log(1)', timeoutMs: 5000 }, 'win-1')
      expect(runResult.stdout).toBe('')
      expect(runResult.stderr).toBe('')
      expect(JSON.parse(runResult.report)).toMatchObject({
        reason: 'startup-error',
        target: { status: 'not-started' },
        startupError: unsupportedReason
      })

      const diagnoseResult = await diagnostics.diagnose({ group: 'files' }, 'win-1')
      expect(diagnoseResult.results).toEqual([
        { id: 'backend', status: 'unsupported', expected: 'ready', actual: unsupportedReason }
      ])

      const requestResult = await diagnostics.request({ kind: 'rpc', value: 7, allowCallback: true }, 'win-1')
      expect(requestResult.trace).toEqual([
        expect.objectContaining({
          step: 'error',
          detail: expect.stringContaining(unsupportedReason)
        })
      ])

      expect(launch).not.toHaveBeenCalled()
      expect(probeMock).not.toHaveBeenCalled()
      expect(await readdir(root)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
