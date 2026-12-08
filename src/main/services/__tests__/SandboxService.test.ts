import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { getDependencies } from '@main/core/lifecycle/decorators'

import { SandboxService } from '../SandboxService'

const { startMock, probeMock, disposeMock } = vi.hoisted(() => ({
  startMock: vi.fn(),
  probeMock: vi.fn(),
  disposeMock: vi.fn(async () => [])
}))

vi.mock('@cherrystudio/sandbox', () => ({
  SandboxManager: class {
    start = startMock
    probe = probeMock
    dispose = disposeMock
  }
}))

afterEach(() => {
  vi.restoreAllMocks()
  startMock.mockReset()
  probeMock.mockReset()
  disposeMock.mockReset().mockResolvedValue([])
  BaseService.resetInstances()
})

describe('SandboxService', () => {
  it('declares no WindowManager dependency so headless services can depend on it safely', () => {
    expect(getDependencies(SandboxService)).toEqual([])
  })

  it('rejects start before init, delegates once ready, and disposes owned instances on stop', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-service-headless-'))
    vi.mocked(application.getPath).mockImplementation((key) => {
      if (key === 'feature.sandbox.temp') return root
      if (key === 'app.exe_file') return process.execPath
      throw new Error(`Unexpected path: ${key}`)
    })
    try {
      const service = new SandboxService()
      const spec = await service.createNodeSpec({
        ownerId: 'plugin-a',
        cwd: root,
        args: ['runner.mjs'],
        channel: 'stdio',
        env: { PLUGIN_ID: 'plugin-a' }
      })

      expect(spec.channel).toBe('stdio')
      expect(spec.command.env).toEqual({
        PLUGIN_ID: 'plugin-a',
        ELECTRON_RUN_AS_NODE: '1',
        TEMP: root,
        TMP: root
      })
      expect(spec.limits.lifetimeMs).toBeUndefined()
      expect(spec.limits.outputBytes).toBeUndefined()
      expect(spec.limits.stopGraceMs).toBe(2000)

      expect(() =>
        service.start(spec, {
          rpc: { configure: () => undefined, authorize: async () => false }
        })
      ).toThrow('Sandbox service is not ready')

      await service._doInit()
      const fakeInstance = { id: 'inst-1' }
      startMock.mockReturnValue(fakeInstance)
      const instance = service.start(spec, {
        rpc: { configure: () => undefined, authorize: async () => false }
      })
      expect(instance).toBe(fakeInstance)
      expect(startMock).toHaveBeenCalledWith(spec, expect.objectContaining({ rpc: expect.any(Object) }))

      await service._doStop()
      expect(disposeMock).toHaveBeenCalledTimes(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('probes with a default Electron-Node spec when none is passed', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sandbox-service-probe-'))
    vi.mocked(application.getPath).mockImplementation((key) => {
      if (key === 'feature.sandbox.temp') return root
      if (key === 'app.exe_file') return process.execPath
      throw new Error(`Unexpected path: ${key}`)
    })
    probeMock.mockResolvedValue({ status: 'ready', backend: { id: 'mxc', version: '1.2.0' } })
    try {
      const service = new SandboxService()
      await service._doInit()
      const assessment = await service.probe()
      expect(assessment.status).toBe('ready')
      expect(probeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: 'probe',
          channel: 'none',
          network: { mode: 'deny' },
          command: expect.objectContaining({
            executable: process.execPath,
            env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' })
          })
        })
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
