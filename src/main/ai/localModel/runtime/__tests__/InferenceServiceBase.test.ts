import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  app: { on: vi.fn(), off: vi.fn(), getPath: vi.fn(() => '/mock/path'), isPackaged: false, setAppLogsPath: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  utilityProcess: { fork: vi.fn() },
  MessageChannelMain: vi.fn()
}))
vi.mock('electron', () => electronMock)

const utilityProcessManager = vi.hoisted(() => ({ current: null as unknown }))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'UtilityProcessManager') return utilityProcessManager.current
    return originalGet(name)
  })
  return result
})

// Pin to a supported platform so this suite is deterministic regardless of the machine it
// runs on (see InferenceServiceBase.darwinX64.test.ts for the gate itself).
vi.mock('@main/core/platform', () => ({ isDarwinX64: false }))

import { BaseService } from '@main/core/lifecycle'
import { getDependencies } from '@main/core/lifecycle/decorators'
import {
  createRecordingLogger,
  type EchoChildState,
  type EchoContract,
  echoDefinition,
  echoServeOptions,
  rejectionOf
} from '@main/core/utilityProcess/__tests__/hostTestUtils'
import {
  createMemoryProcessAdapter,
  flushMicrotasks,
  waitUntil
} from '@main/core/utilityProcess/__tests__/memoryProcessAdapter'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import { SERVICE_NAME_PREFIX } from '@main/core/utilityProcess/protocol/constants'
import type { UtilityProcessHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'
import type { UtilityProcessStreamMethod, UtilityProcessStreamFrame } from '@main/core/utilityProcess/types'
import { UtilityProcessManager } from '@main/core/utilityProcess/UtilityProcessManager'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { asrInferenceProcess } from '../../capabilities/asr/AsrInferenceService'
import { embeddingInferenceProcess, type InferenceProcessDefinition, ocrInferenceProcess } from '../inferenceProcess'
import { InferenceServiceBase } from '../InferenceServiceBase'

/**
 * The base owns three things after the process machinery moved into `core/utilityProcess`:
 * one-at-a-time dispatch, relaunching when the hardware profile the live process was
 * launched with no longer applies, and keeping the caller's error the
 * child's error. Everything else — generations, idle release, the stop barrier — is
 * ProcessHost's, and is tested there.
 *
 * A stand-in contract keeps this about the base: the real embedding/OCR entries would drag
 * transformers and onnxruntime in for no added coverage.
 */

const HARDWARE_KEY = 'feature.local_model.hardware_acceleration.enabled'

const initDataSeen: unknown[] = []
let childStates: EchoChildState[]
let definition: InferenceProcessDefinition<EchoContract>

class TestInferenceService extends InferenceServiceBase<EchoContract> {
  constructor() {
    super(definition, 'embedding')
  }

  ping(signal?: AbortSignal, modelId: LocalModelBundleId = 'qwen3-embedding-0.6b') {
    return this.run(modelId, 'ping', () => undefined, { signal })
  }

  block(signal?: AbortSignal) {
    return this.run('qwen3-embedding-0.6b', 'wait', () => undefined, { signal })
  }

  boom() {
    return this.run('qwen3-embedding-0.6b', 'fail', () => undefined)
  }

  nothing() {
    return this.run('qwen3-embedding-0.6b', 'noop', () => undefined)
  }
}

async function createService(handlers: Partial<UtilityProcessHandlers<EchoContract>> = {}): Promise<{
  service: TestInferenceService
  adapter: ReturnType<typeof createMemoryProcessAdapter>
}> {
  childStates = []
  const adapter = createMemoryProcessAdapter((child, _index, { serviceName }) => {
    const { options, state } = echoServeOptions((error) => child.triggerFatal(error), {
      id: serviceName.slice(SERVICE_NAME_PREFIX.length),
      initialize: (initData) => {
        initDataSeen.push(initData)
      }
    })
    childStates.push(state)
    child.serve<EchoContract, unknown>({ ...options, handlers: { ...options.handlers, ...handlers } })
  })
  const manager = new UtilityProcessManager({
    adapter,
    logger: createRecordingLogger(),
    resolveEntry: (entry) => `/out/${entry}.js`,
    getTempDir: () => '/tmp/cherry-test'
  })
  await manager._doInit()
  utilityProcessManager.current = manager
  const service = new TestInferenceService()
  await service._doInit()
  return { service, adapter }
}

beforeEach(() => {
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, false)
  initDataSeen.length = 0
  definition = {
    ...echoDefinition({ createInitData: () => ({ appPath: '/app' }) }),
    resolveRuntimeProfile: embeddingInferenceProcess.resolveRuntimeProfile
  } as InferenceProcessDefinition<EchoContract>
})

afterEach(() => {
  utilityProcessManager.current = null
})

describe('InferenceServiceBase lifecycle', () => {
  it('declares UtilityProcessManager as a dependency so onInit registers against an initialized manager', () => {
    expect(getDependencies(TestInferenceService)).toContain('UtilityProcessManager')
  })

  it('disposes a resident model on shutdown with idle unloading disabled', async () => {
    definition = { ...definition, idleTimeoutMs: undefined }
    const { service, adapter } = await createService()
    await service.ping()

    await service._doStop()

    expect(childStates[0].disposeCalls).toBe(1)
    expect(adapter.spawns[0].child.exited).toBe(true)
  })

  it('stops active inference and prevents queued and new requests from reloading during shutdown', async () => {
    const { service, adapter } = await createService()
    const active = rejectionOf(service.block())
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    const queued = rejectionOf(service.ping())

    await service._doStop()

    expect(await active).toMatchObject({ code: 'PROCESS_EXITED', intentional: true })
    expect(await queued).toHaveProperty('code', 'PROCESS_BLOCKED')
    await expect(service.ping()).rejects.toHaveProperty('code', 'PROCESS_BLOCKED')
    expect(adapter.spawns).toHaveLength(1)
    expect(adapter.spawns[0].child.exited).toBe(true)

    await service._doInit()
    await service.ping()
    expect(adapter.spawns).toHaveLength(2)
    await service._doStop()
  })
})

describe('InferenceServiceBase stream ownership', () => {
  it('holds the queue through cancellation cleanup and never starts an aborted queued stream', async () => {
    type StreamingContract = EchoContract & {
      streams: { audio: UtilityProcessStreamMethod<void, never, UtilityProcessStreamFrame, void> }
    }
    const streamDefinition = defineUtilityProcess<StreamingContract>({
      id: 'test.streaming',
      entry: 'test-stream',
      cancellation: 'cooperative'
    })
    const cleanup = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let streams = 0
    let ordinaryRequests = 0
    const adapter = createMemoryProcessAdapter((child) => {
      const { options } = echoServeOptions((error) => child.triggerFatal(error), { id: streamDefinition.id })
      child.serve<StreamingContract>({
        ...options,
        handlers: {
          ...options.handlers,
          ping: () => {
            ordinaryRequests++
            return 'pong'
          }
        },
        streams: {
          audio: async (_, { signal }) => {
            streams++
            entered.resolve()
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
            await cleanup.promise
          }
        }
      })
    })
    const manager = new UtilityProcessManager({
      adapter,
      logger: createRecordingLogger(),
      resolveEntry: () => '/out/test.js',
      getTempDir: () => '/tmp/cherry-test'
    })
    await manager._doInit()
    utilityProcessManager.current = manager
    class StreamingService extends InferenceServiceBase<StreamingContract> {
      constructor() {
        super(streamDefinition, 'embedding')
      }
      stream(signal?: AbortSignal) {
        const limits = { maxFrameBytes: 128, maxBufferedBytes: 256, maxBufferedFrames: 2, maxPendingWrites: 1 }
        return this.openStream('qwen3-embedding-0.6b', 'audio', () => undefined, {
          signal,
          input: limits,
          output: limits
        })
      }
      ping() {
        return this.run('qwen3-embedding-0.6b', 'ping', () => undefined)
      }
    }
    const service = new StreamingService()
    await service._doInit()
    try {
      const first = await service.stream()
      await entered.promise
      expect(service.isInUse('qwen3-embedding-0.6b')).toBe(true)
      const controller = new AbortController()
      const queued = service.stream(controller.signal)
      const ordinary = service.ping()
      controller.abort(new Error('cancel queued'))
      await expect(queued).rejects.toThrow('cancel queued')
      const cancelled = first.cancel()
      await expect(first.completed).rejects.toThrow()
      await flushMicrotasks()
      expect(ordinaryRequests).toBe(0)
      cleanup.resolve()
      await cancelled
      await expect(ordinary).resolves.toBe('pong')
      expect(streams).toBe(1)
      expect(service.isInUse('qwen3-embedding-0.6b')).toBe(false)
    } finally {
      cleanup.resolve()
      await manager._doStop()
    }
  })
})

describe('InferenceServiceBase dispatch', () => {
  it('never has two requests in flight at the child at once', async () => {
    const { service, adapter } = await createService()

    const first = service.block()
    const second = service.ping()
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'first request in flight')

    // The queued ping must not reach the child while `wait` is still blocking it.
    await flushMicrotasks()
    expect(
      adapter.spawns[0].child.frames.filter((frame) => frame.kind === 'request').map((frame) => frame.method)
    ).toEqual(['wait'])

    childStates[0].release()
    await expect(first).resolves.toBe('released')
    await expect(second).resolves.toBe('pong')
  })

  it.each([embeddingInferenceProcess, ocrInferenceProcess, asrInferenceProcess])(
    '$id cancellation waits for exit before dispatching the next native operation',
    async (processDefinition) => {
      definition = { ...definition, cancellation: processDefinition.cancellation }
      const work = Promise.withResolvers<string>()
      const started: string[] = []
      const { service, adapter } = await createService({
        wait: () => {
          started.push('A')
          return work.promise
        },
        ping: () => {
          started.push('B')
          return 'pong'
        }
      })
      const controller = new AbortController()
      const reason = new Error('cancel native operation')
      let firstSettled = false
      const first = rejectionOf(service.block(controller.signal)).then((error) => {
        firstSettled = true
        return error
      })

      try {
        await waitUntil(() => started.length === 1, 'native operation A started')
        const oldChild = adapter.spawns[0].child
        oldChild.onKill(() => {})
        controller.abort(reason)
        const second = service.ping().catch((error: unknown) => error)
        await flushMicrotasks()

        expect(started).toEqual(['A'])
        expect(firstSettled).toBe(false)
        expect(oldChild.killed).toBe(true)
        expect(oldChild.exited).toBe(false)
        expect(adapter.spawns).toHaveLength(1)

        oldChild.exit(143)
        expect(await first).toBe(reason)
        await expect(second).resolves.toBe('pong')
        expect(started).toEqual(['A', 'B'])
        expect(adapter.spawns).toHaveLength(2)
      } finally {
        work.resolve('released')
        for (const { child } of adapter.spawns) child.exit(0)
        await service.terminate()
      }
    }
  )

  it.each([embeddingInferenceProcess, ocrInferenceProcess, asrInferenceProcess])(
    '$id skips a cancelled queued request without killing the active process',
    async (processDefinition) => {
      definition = { ...definition, cancellation: processDefinition.cancellation }
      const { service, adapter } = await createService()
      const controller = new AbortController()
      const reason = new Error('caller gave up')

      const blocking = service.block()
      await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'first request in flight')
      const queued = rejectionOf(service.ping(controller.signal))
      controller.abort(reason)
      await flushMicrotasks()
      expect(adapter.spawns[0].child.killed).toBe(false)
      childStates[0].release()

      await expect(blocking).resolves.toBe('released')
      expect(await queued).toBe(reason)
      expect(adapter.spawns[0].child.killed).toBe(false)
      expect(adapter.spawns).toHaveLength(1)
      expect(
        adapter.spawns[0].child.frames.filter((frame) => frame.kind === 'request').map((frame) => frame.method)
      ).toEqual(['wait'])
      await service.terminate()
    }
  )

  it('resolves a method whose output is void instead of reading it as a failure', async () => {
    const { service } = await createService()

    // `load` (the embedding download) returns void; a sentinel on the queue's own
    // `T | void` result type would reject every completed download.
    await expect(service.nothing()).resolves.toBeUndefined()
  })

  it('surfaces the error the child threw, not the transport wrapper around it', async () => {
    const { service } = await createService()

    const error = await rejectionOf(service.boom())

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('handler failed')
    expect(error).toHaveProperty('code', 'E_HANDLER')
  })
})

describe('InferenceServiceBase runtime staleness', () => {
  it('reuses the running process while the resolved profile is unchanged', async () => {
    const { service, adapter } = await createService()

    await service.ping()
    await service.ping()

    expect(adapter.spawns).toHaveLength(1)
  })

  it('relaunches when the hardware acceleration preference changes the resolved profile', async () => {
    const profiles = await import('../inferenceAcceleration')
    const hardwareProfile = profiles.resolveLocalInferenceProfile(true, { platform: 'darwin', arch: 'arm64' })
    const resolveProfile = vi
      .spyOn(profiles, 'resolveLocalInferenceProfile')
      .mockImplementation((enabled) => (enabled ? hardwareProfile : profiles.CPU_LOCAL_INFERENCE_PROFILE))
    const { service, adapter } = await createService()

    try {
      await service.ping()
      MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, true)
      await service.ping()

      expect(adapter.spawns).toHaveLength(2)
    } finally {
      resolveProfile.mockRestore()
      await service.terminate()
    }
  })

  it('returns an obsolete idle allocation before the settings page rechecks free memory', async () => {
    const profiles = await import('../inferenceAcceleration')
    let profile = profiles.CPU_LOCAL_INFERENCE_PROFILE
    definition = { ...definition, resolveRuntimeProfile: () => profile }
    const { service, adapter } = await createService()
    const id = 'qwen3-embedding-0.6b'
    await service.ping()
    await service.releaseStaleModel(id)
    profile = profiles.resolveLocalInferenceProfile(true, { platform: 'darwin', arch: 'arm64' })
    await service.releaseStaleModel('another-model')
    expect(adapter.spawns[0].child.exited).toBe(false)
    await service.releaseStaleModel(id)
    expect(adapter.spawns[0].child.exited).toBe(true)
  })

  it('uses the process definition profile policy for staleness checks', async () => {
    const profiles = await import('../inferenceAcceleration')
    const hardwareProfile = profiles.resolveLocalInferenceProfile(true, { platform: 'darwin', arch: 'arm64' })
    let profile = profiles.CPU_LOCAL_INFERENCE_PROFILE
    definition = { ...definition, resolveRuntimeProfile: () => profile }
    const { service, adapter } = await createService()

    await service.ping()
    profile = hardwareProfile
    await service.ping()

    expect(adapter.spawns).toHaveLength(2)
  })

  it('keeps a CPU-only runtime alive when the acceleration preference changes', async () => {
    const { CPU_LOCAL_INFERENCE_PROFILE } = await import('../inferenceAcceleration')
    definition = { ...definition, resolveRuntimeProfile: () => CPU_LOCAL_INFERENCE_PROFILE }
    const { service, adapter } = await createService()

    await service.ping()
    MockMainPreferenceServiceUtils.setPreferenceValue(HARDWARE_KEY, true)
    await service.ping()

    expect(adapter.spawns).toHaveLength(1)
  })
})

describe('InferenceServiceBase teardown', () => {
  it('terminate() resolves only once the process has actually exited', async () => {
    const { service, adapter } = await createService()
    await service.ping()

    await service.terminate()

    expect(adapter.spawns[0].child.exited).toBe(true)
  })

  it('terminateThen runs `after` with the process down and no request able to relaunch it', async () => {
    const { service, adapter } = await createService()
    await service.ping()

    let spawnsDuringAfter = 0
    const blocked = rejectionOf(
      service.removeModelThen('qwen3-embedding-0.6b', async () => {
        spawnsDuringAfter = adapter.spawns.filter((spawn) => !spawn.child.exited).length
        await service.ping()
      })
    )

    expect(await blocked).toHaveProperty('code', 'PROCESS_BLOCKED')
    expect(spawnsDuringAfter).toBe(0)
  })
})

describe('model replacement', () => {
  it('drains old requests and confirms worker exit before publishing the replacement', async () => {
    const { service, adapter } = await createService()
    const active = service.block()
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    const commit = vi.fn(async () => {
      expect(adapter.spawns[0].child.exited).toBe(true)
      expect(adapter.spawns).toHaveLength(1)
    })
    const replacement = service.replaceModelThen('qwen3-embedding-0.6b', new AbortController().signal, commit)
    const next = service.ping()
    expect(commit).not.toHaveBeenCalled()
    childStates[0].release()
    await expect(active).resolves.toBe('released')
    await replacement
    await next
    expect(commit).toHaveBeenCalledOnce()
    expect(adapter.spawns).toHaveLength(2)
    await service.terminate()
  })

  it('does not publish a queued replacement after removal while another model is running', async () => {
    const { service, adapter } = await createService()
    const active = service.block()
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    const id = 'pp-ocrv6-medium'
    const commit = vi.fn(async () => {})
    const offload = service.unload(id)
    const replacement = service.replaceModelThen(id, new AbortController().signal, commit)
    const next = service.ping(undefined, id)
    await service.removeModelThen(id, async () => {})
    const results = Promise.allSettled([replacement, next])
    childStates[0].release()
    await active
    await offload
    expect(await results).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'PROCESS_BLOCKED' }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'PROCESS_BLOCKED' }) })
    ])
    expect(commit).not.toHaveBeenCalled()
    await service.ping()
    expect(adapter.spawns).toHaveLength(1)
    await service.terminate()
  })

  it('holds the queue until an in-progress commit completes even if the caller cancels', async () => {
    const { service, adapter } = await createService()
    await service.ping()
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const replacing = service.replaceModelThen('qwen3-embedding-0.6b', controller.signal, async () => {
      started.resolve()
      await finish.promise
    })
    await started.promise
    controller.abort()
    const next = service.ping()
    expect(adapter.spawns).toHaveLength(1)
    finish.resolve()
    await replacing
    await next
    expect(adapter.spawns).toHaveLength(2)
    await service.terminate()
  })

  it('cancels a queued replacement without stopping the old worker or committing later', async () => {
    const { service, adapter } = await createService()
    const active = service.block()
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    const controller = new AbortController()
    const commit = vi.fn(async () => {})
    const replacement = service.replaceModelThen('qwen3-embedding-0.6b', controller.signal, commit)
    controller.abort(new Error('cancel upgrade'))
    await expect(replacement).rejects.toThrow('cancel upgrade')
    childStates[0].release()
    await active
    await service.ping()
    expect(commit).not.toHaveBeenCalled()
    expect(adapter.spawns).toHaveLength(1)
    await service.terminate()
  })
})

describe('model-scoped removal', () => {
  it('grants a removal guard only when no work with the model is running or waiting', async () => {
    const { service } = await createService()
    const [running, waiting] = ['qwen3-embedding-0.6b', 'pp-ocrv6-medium'] as const
    const active = service.block()
    const queued = service.ping(undefined, waiting)
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    expect(service.acquireRemovalGuard(running)).toBeUndefined()
    expect(service.acquireRemovalGuard(waiting)).toBeUndefined()

    childStates[0].release()
    await Promise.all([active, queued])
    // The model is still loaded, but nobody uses it.
    expect(service.acquireRemovalGuard(running)).toBeTypeOf('function')
    expect(service.acquireRemovalGuard(waiting)).toBeTypeOf('function')
    await service.terminate()
  })

  it('counts a model as free again after its work failed', async () => {
    const { service } = await createService()
    await service.boom().catch(() => {})
    expect(service.isInUse('qwen3-embedding-0.6b')).toBe(false)
    await service.terminate()
  })

  it('turns new work away while a guard is held, lets its holder remove, and admits work afterwards', async () => {
    const { service, adapter } = await createService()
    const id = 'qwen3-embedding-0.6b'
    const release = service.acquireRemovalGuard(id)!
    await expect(service.ping()).rejects.toHaveProperty('code', 'PROCESS_BLOCKED')
    await expect(service.ping(undefined, 'pp-ocrv6-medium')).resolves.toBe('pong')
    await expect(service.removeModelThen(id, async () => 'removed')).resolves.toBe('removed')
    await expect(service.ping()).rejects.toHaveProperty('code', 'PROCESS_BLOCKED')
    release()
    await expect(service.ping()).resolves.toBe('pong')
    expect(adapter.spawns).not.toHaveLength(0)
    await service.terminate()
  })

  it('removes an unused model without interrupting another model using the same process', async () => {
    const { service, adapter } = await createService()
    const active = service.block()
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    let removed = false
    await service.removeModelThen('pp-ocrv6-medium', async () => {
      removed = true
    })
    expect(removed).toBe(true)
    expect(adapter.spawns[0].child.exited).toBe(false)
    childStates[0].release()
    await expect(active).resolves.toBe('released')
    await service.terminate()
  })

  it('does not relaunch a removed resident after a blocked call and queued offload', async () => {
    const { service, adapter } = await createService()
    const id = 'qwen3-embedding-0.6b'
    const active = rejectionOf(service.block())
    await waitUntil(() => childStates[0]?.waitSignals.length === 1, 'active inference')
    const offload = service.unload(id)
    const queued = rejectionOf(service.ping())
    await service.removeModelThen(id, async () => {
      expect(adapter.spawns[0].child.exited).toBe(true)
    })
    await active
    await offload
    expect(await queued).toHaveProperty('code', 'PROCESS_BLOCKED')
    expect(adapter.spawns).toHaveLength(1)
    await service.terminate()
  })
})
