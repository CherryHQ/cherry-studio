import { expect, it } from 'vitest'

import type { BackendLease } from '../../src/backends/types.js'
import { deferred } from '../../src/host/deferred.js'
import { createInstance } from '../../src/host/instance.js'
import type { SandboxError } from '../../src/host/SandboxError.js'
import { spec } from '../fixtures.js'

it('retains the initial failed completion while retrying cleanup without restarting', async () => {
  const started = deferred<Awaited<BackendLease['started']>>()
  const targetExit = deferred<Awaited<BackendLease['targetExit']>>()
  const failure = deferred<SandboxError>()
  let canReap = false
  const empty = { async *[Symbol.asyncIterator]() {} }
  const lease: BackendLease = {
    started: started.promise,
    targetExit: targetExit.promise,
    failure: failure.promise,
    channel: null,
    stdin: { write: async () => undefined, end: async () => undefined },
    stdout: empty,
    stderr: empty,
    terminate: async () => (canReap ? 'gone' : 'unknown'),
    cleanup: async () => ({ status: canReap ? 'complete' : 'incomplete', issues: [] })
  }
  const instance = createInstance('instance', spec(), lease, 'test-backend')
  started.reject(new Error('Trusted launcher disconnected'))
  targetExit.resolve({ status: 'unknown' })
  await expect(instance.ready).rejects.toThrow('Trusted launcher disconnected')
  const first = await instance.completion
  expect(first).toMatchObject({ tree: 'unknown', cleanup: 'incomplete' })
  expect(instance.snapshot().state).toBe('failed')
  canReap = true
  const retry = await instance.stop()
  expect(retry).toMatchObject({ tree: 'gone', cleanup: 'complete' })
  expect(instance.snapshot()).toEqual({ state: 'stopped', lastCompletion: retry })
  expect(await instance.completion).toBe(first)
  expect(await instance.stop()).toBe(retry)
  await expect(instance.ready).rejects.toThrow('Trusted launcher disconnected')
})

it('bounds a blocked onBeforeTerminate hook so lease.terminate still runs within stopTimeoutMs', async () => {
  const started = deferred<Awaited<BackendLease['started']>>()
  const targetExit = deferred<Awaited<BackendLease['targetExit']>>()
  const failure = deferred<SandboxError>()
  const terminateCalls: Array<{ timeoutMs: number; graceMs?: number }> = []
  const empty = { async *[Symbol.asyncIterator]() {} }
  const lease: BackendLease = {
    started: started.promise,
    targetExit: targetExit.promise,
    failure: failure.promise,
    channel: null,
    stdin: { write: async () => undefined, end: async () => undefined },
    stdout: empty,
    stderr: empty,
    terminate: async ({ timeoutMs, graceMs }) => {
      terminateCalls.push({ timeoutMs, graceMs })
      targetExit.resolve({ status: 'exited', exitCode: 143 })
      return 'gone'
    },
    cleanup: async () => ({ status: 'complete', issues: [] })
  }
  const testSpec = {
    ...spec(),
    limits: { ...spec().limits, stopGraceMs: 40, stopTimeoutMs: 120 }
  }
  const instance = createInstance('blocked-stop', testSpec, lease, 'test-backend', undefined, {
    onBeforeTerminate: () => new Promise<boolean>(() => {})
  })
  started.resolve({
    effectivePolicy: {
      runtimeProfile: { id: 'mxc-command-v1', version: '1' },
      filesystem: testSpec.filesystem,
      mounts: [],
      network: testSpec.network,
      channel: testSpec.channel,
      limits: testSpec.limits,
      runtimeAccess: [],
      limitations: []
    }
  })
  await instance.ready

  const startedAt = Date.now()
  const report = await instance.stop()
  const elapsed = Date.now() - startedAt

  expect(terminateCalls).toHaveLength(1)
  expect(terminateCalls[0].graceMs).toBe(0)
  expect(terminateCalls[0].timeoutMs).toBeGreaterThanOrEqual(1)
  expect(terminateCalls[0].timeoutMs).toBeLessThanOrEqual(120)
  expect(elapsed).toBeLessThan(1000)
  expect(report).toMatchObject({ reason: 'stopped', tree: 'gone', cleanup: 'complete' })
})
