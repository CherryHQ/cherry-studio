import type * as os from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MxcBackend } from '../../src/backends/mxc/MxcBackend.js'
import * as policyModule from '../../src/backends/mxc/policy.js'
import { SandboxManager } from '../../src/host/SandboxManager.js'
import { spec } from '../fixtures.js'

const sdkMocks = vi.hoisted(() => ({
  getAvailableBackends: vi.fn(),
  probe: vi.fn(),
  spawn: vi.fn()
}))

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof os>()),
  release: () => '10.0.26100'
}))

vi.mock('@microsoft/mxc-sdk/v1', () => sdkMocks)

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  vi.restoreAllMocks()
  sdkMocks.getAvailableBackends.mockReset()
  sdkMocks.probe.mockReset()
  sdkMocks.spawn.mockReset()
})

describe('MxcBackend 1.2.0 contract', () => {
  it('compiles the policy once across launch and startup probe', async () => {
    const request = spec(process.execPath)
    sdkMocks.getAvailableBackends.mockReturnValue([
      { backend: 'seatbelt', capabilities: [], warnings: [] },
      { backend: 'bubblewrap', capabilities: [], warnings: [] },
      { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] }
    ])
    sdkMocks.probe.mockReturnValue({ tier: 'base-container', warnings: [], probes: {} })
    sdkMocks.spawn.mockRejectedValue(new Error('stop-after-prepare'))

    const compileSpy = vi.spyOn(policyModule, 'compilePolicy')
    const backend = new MxcBackend()
    const lease = backend.launch('single-compile', request)

    await expect(lease.started).rejects.toThrow('stop-after-prepare')
    expect(compileSpy).toHaveBeenCalledTimes(1)
    await lease.terminate({ graceMs: 10, timeoutMs: 500 })
    await lease.cleanup({ timeoutMs: 500 })
  })

  it('accepts Windows BaseContainer without host-prep requirements and surfaces probe capabilities and warnings', async () => {
    const request = spec(process.execPath)
    Object.defineProperty(process, 'platform', { value: 'win32' })
    sdkMocks.getAvailableBackends.mockReturnValue([
      {
        backend: 'processcontainer',
        tier: 'base-container',
        capabilities: ['captureDenials', 'filesystemDeniedPaths', 'unknown'],
        warnings: ['backend warning', 'shared warning']
      }
    ])
    sdkMocks.probe.mockReturnValue({
      tier: 'base-container',
      warnings: ['shared warning', 'sample warning'],
      probes: {}
    })

    const backend = new MxcBackend()
    const assessment = await backend.probe(request)

    expect(assessment.status).toBe('ready')
    expect(assessment.backend).toEqual({ id: 'mxc-processcontainer', version: '1.2.0' })
    expect(assessment.requirements).toEqual([])
    expect(assessment.checks).toEqual([
      { feature: 'mxc-processcontainer', status: 'supported' },
      { feature: 'mxc-processcontainer:captureDenials', status: 'supported' },
      { feature: 'mxc-processcontainer:filesystemDeniedPaths', status: 'supported' }
    ])
    if (assessment.status !== 'ready') throw new Error('Expected ready assessment')
    expect(assessment.policyPreview.limitations).toContain('backend warning')
    expect(assessment.policyPreview.limitations).toContain('sample warning')
    expect(assessment.policyPreview.limitations?.filter((line) => line === 'shared warning')).toHaveLength(1)
  })

  it.each([
    {
      label: 'legacy tier',
      result: { tier: 'appcontainer-dacl', warnings: ['wxc-host-prep prepare-null-device'], probes: {} }
    },
    { label: 'missing tier', result: { warnings: [], probes: {} } },
    { label: 'probe error', result: { tier: 'base-container', error: 'PSEC unavailable', warnings: [], probes: {} } }
  ])('rejects Windows $label as unavailable without setup-required', async ({ result }) => {
    const request = spec(process.execPath)
    Object.defineProperty(process, 'platform', { value: 'win32' })
    sdkMocks.getAvailableBackends.mockReturnValue([{ backend: 'processcontainer', capabilities: [], warnings: [] }])
    sdkMocks.probe.mockReturnValue(result)

    const backend = new MxcBackend()
    const assessment = await backend.probe(request)

    expect(assessment.status).toBe('unavailable')
    expect(assessment.requirements).toEqual([])
  })

  it('formats MxcError remediation without exposing details on probe failure and maps codes in launch', async () => {
    const request = spec(process.execPath)
    sdkMocks.getAvailableBackends.mockReturnValue([
      { backend: 'seatbelt', capabilities: [], warnings: [] },
      { backend: 'bubblewrap', capabilities: [], warnings: [] },
      { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] }
    ])
    sdkMocks.probe.mockReturnValue({ tier: 'base-container', warnings: [], probes: {} })

    const mxcFailure = Object.assign(new Error('Policy rejected by host'), {
      code: 'policy_validation',
      operation: 'ProcessContainer.Spawn',
      nativeCode: '0x800704EC',
      remediation: 'Remove blocked capability',
      details: { secretPath: '/Users/alice/.ssh/id_rsa' }
    })
    sdkMocks.spawn.mockRejectedValueOnce(mxcFailure)

    const backend = new MxcBackend()
    const lease = backend.launch('mapped-error', request)
    await expect(lease.started).rejects.toMatchObject({ code: 'POLICY_UNSUPPORTED' })
    const failure = await lease.failure
    expect(failure.code).toBe('POLICY_UNSUPPORTED')
    expect(failure.message).toContain('Policy rejected by host')
    expect(failure.message).toContain('policy_validation')
    expect(failure.message).toContain('0x800704EC')
    expect(failure.message).toContain('Remove blocked capability')
    expect(failure.message).not.toContain('/Users/alice/.ssh/id_rsa')
    await lease.terminate({ graceMs: 10, timeoutMs: 500 })
    await lease.cleanup({ timeoutMs: 500 })

    sdkMocks.getAvailableBackends.mockImplementationOnce(() => {
      throw Object.assign(new Error('Native discovery failed'), {
        code: 'backend_unavailable',
        remediation: 'Check native library path',
        details: { internalPath: '/secret/policy/path' }
      })
    })
    const probeFailure = await backend.probe(request)
    expect(probeFailure.status).toBe('unavailable')
    expect(probeFailure.checks[0].reason).toContain('Native discovery failed')
    expect(probeFailure.checks[0].reason).toContain('Check native library path')
    expect(probeFailure.checks[0].reason).not.toContain('/secret/policy/path')
  })

  it('disables nestedPty on macOS Seatbelt only for stdio RPC channels', () => {
    const rawRequest = spec(process.execPath)
    Object.defineProperty(process, 'platform', { value: 'darwin' })

    const rawCompiled = policyModule.compilePolicy(rawRequest)
    expect(rawCompiled.request.containment).toEqual({ type: 'seatbelt' })

    const stdioCompiled = policyModule.compilePolicy({ ...rawRequest, channel: 'stdio' })
    expect(stdioCompiled.request.containment).toEqual({ type: 'seatbelt', config: { nestedPty: false } })
  })

  it('reuses cached host discovery across manager.start calls while keeping explicit probe fresh', async () => {
    const request = spec(process.execPath)
    sdkMocks.getAvailableBackends.mockReturnValue([
      { backend: 'seatbelt', capabilities: [], warnings: [] },
      { backend: 'bubblewrap', capabilities: [], warnings: [] },
      { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] }
    ])
    sdkMocks.probe.mockReturnValue({ tier: 'base-container', warnings: [], probes: {} })
    sdkMocks.spawn.mockRejectedValue(new Error('stop-after-prepare'))

    const compileSpy = vi.spyOn(policyModule, 'compilePolicy')
    const manager = new SandboxManager()
    try {
      expect((await manager.probe(request)).status).toBe('ready')
      expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(1)
      expect(compileSpy).toHaveBeenCalledTimes(1)

      for (let i = 0; i < 2; i++) {
        const instance = manager.start(request)
        await expect(instance.ready).rejects.toThrow('stop-after-prepare')
        await instance.completion
      }
      expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(1)
      expect(compileSpy).toHaveBeenCalledTimes(3)

      expect((await manager.probe(request)).status).toBe('ready')
      expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(2)
    } finally {
      await manager.dispose()
    }
  })

  it('never caches failed host probes', async () => {
    const request = spec(process.execPath)
    sdkMocks.getAvailableBackends.mockReturnValueOnce([])
    const backend = new MxcBackend()

    expect((await backend.probe(request)).status).toBe('unavailable')
    expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(1)

    sdkMocks.getAvailableBackends.mockReturnValue([
      { backend: 'seatbelt', capabilities: [], warnings: [] },
      { backend: 'bubblewrap', capabilities: [], warnings: [] },
      { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] }
    ])
    sdkMocks.probe.mockReturnValue({ tier: 'base-container', warnings: [], probes: {} })
    sdkMocks.spawn.mockRejectedValueOnce(new Error('stop-after-prepare'))

    const lease = backend.launch('after-unavailable', request)
    await expect(lease.started).rejects.toThrow('stop-after-prepare')
    expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(2)
    await lease.terminate({ graceMs: 10, timeoutMs: 500 })
    await lease.cleanup({ timeoutMs: 500 })
  })

  it('invalidates cached host discovery when launch fails with BACKEND_UNAVAILABLE', async () => {
    const request = spec(process.execPath)
    sdkMocks.getAvailableBackends.mockReturnValue([
      { backend: 'seatbelt', capabilities: [], warnings: [] },
      { backend: 'bubblewrap', capabilities: [], warnings: [] },
      { backend: 'processcontainer', tier: 'base-container', capabilities: [], warnings: [] }
    ])
    sdkMocks.probe.mockReturnValue({ tier: 'base-container', warnings: [], probes: {} })

    const backend = new MxcBackend()
    expect((await backend.probe(request)).status).toBe('ready')
    expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(1)

    sdkMocks.spawn.mockRejectedValueOnce(Object.assign(new Error('Backend vanished'), { code: 'backend_unavailable' }))
    const firstLease = backend.launch('vanished', request)
    await expect(firstLease.started).rejects.toMatchObject({ code: 'BACKEND_UNAVAILABLE' })
    expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(1)
    await firstLease.terminate({ graceMs: 10, timeoutMs: 500 })
    await firstLease.cleanup({ timeoutMs: 500 })

    sdkMocks.spawn.mockRejectedValueOnce(new Error('stop-after-reprobe'))
    const secondLease = backend.launch('reprobed', request)
    await expect(secondLease.started).rejects.toThrow('stop-after-reprobe')
    expect(sdkMocks.getAvailableBackends).toHaveBeenCalledTimes(2)
    await secondLease.terminate({ graceMs: 10, timeoutMs: 500 })
    await secondLease.cleanup({ timeoutMs: 500 })
  })
})
