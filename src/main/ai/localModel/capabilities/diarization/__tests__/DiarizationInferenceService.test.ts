import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { on: vi.fn(), off: vi.fn(), getPath: vi.fn(() => '/mock/path'), isPackaged: false, setAppLogsPath: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  utilityProcess: { fork: vi.fn() },
  MessageChannelMain: vi.fn()
}))

const machine = vi.hoisted(() => ({ processes: null as unknown, installed: true }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) =>
    name === 'UtilityProcessManager' ? machine.processes : originalGet(name)
  )
  return result
})
vi.mock('@main/core/platform', () => ({ isDarwinX64: false }))
vi.mock('../../../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    resolveInstalledDir: ({ id }: { id: string }) => (machine.installed ? `/models/${id}` : null),
    bundleFilePath: (_: unknown, file: { relPath: string }, dir: string) => `${dir}/${file.relPath}`
  }
}))

import { BaseService } from '@main/core/lifecycle'
import { createRecordingLogger } from '@main/core/utilityProcess/__tests__/hostTestUtils'
import { createMemoryProcessAdapter, waitUntil } from '@main/core/utilityProcess/__tests__/memoryProcessAdapter'
import type { UtilityProcessStreamHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'
import { UtilityProcessManager } from '@main/core/utilityProcess/UtilityProcessManager'

import { DiarizationInferenceService, type VoiceActivityStream } from '../DiarizationInferenceService'
import type { DiarizationInferenceContract } from '../protocol'

const MODEL = 'nemotron-3-diarization-q4'
type Diarize = UtilityProcessStreamHandlers<DiarizationInferenceContract>['diarize']

let manager: UtilityProcessManager | undefined

async function createService(diarize: Diarize) {
  const adapter = createMemoryProcessAdapter((child) => {
    child.serve<DiarizationInferenceContract, unknown>({
      id: 'inference.diarization',
      initialize: () => {},
      handlers: {},
      streams: { diarize },
      dispose: () => {}
    })
  })
  manager = new UtilityProcessManager({
    adapter,
    logger: createRecordingLogger(),
    resolveEntry: () => '/out/test.js',
    getTempDir: () => '/tmp/cherry-test'
  })
  await manager._doInit()
  machine.processes = manager
  const service = new DiarizationInferenceService()
  await service._doInit()
  return { service, running: () => adapter.spawns.filter(({ child }) => !child.exited).length, adapter }
}

/** Answers each piece with its number of samples, and a flush with 255. */
const counting: Diarize = async (_, { input, write }) => {
  await write({ metadata: { type: 'ready' } })
  for await (const { metadata, payload } of input) {
    const answer = metadata.type === 'flush' ? 255 : payload!.byteLength / 4 / 160
    await write({ metadata: { type: 'activity' }, payload: Uint8Array.of(answer) })
    if (metadata.type === 'flush') await write({ metadata: { type: 'flushed' } })
  }
  return null
}

/** Collects the answers until the stream ends. */
function listen(stream: VoiceActivityStream) {
  const heard: number[] = []
  const ended = (async () => {
    for await (const activity of stream.activity) heard.push(...activity)
  })()
  void ended.catch(() => undefined)
  return { heard, ended }
}

beforeEach(() => {
  BaseService.resetInstances()
  machine.installed = true
})
afterEach(async () => {
  await manager?._doStop()
  manager = undefined
})

describe('telling voices apart', () => {
  it('passes sound on in pieces, and a flush resolves after its answer was read', async () => {
    const paths: unknown[] = []
    const { service } = await createService((request, context) => {
      paths.push(request.modelPaths)
      return counting(request, context)
    })

    const stream = await service.openVoiceStream(MODEL, new AbortController().signal)
    const { heard } = listen(stream)
    await stream.write(new Float32Array(4000))
    await stream.flush()

    expect(heard).toEqual([10, 10, 5, 255])
    expect(paths).toEqual([{ model: `/models/${MODEL}/model_q4.onnx` }])
    await stream.close()
  })

  it('ends the process with the stream, so that nothing about a voice reaches the next one', async () => {
    const { service, running, adapter } = await createService(counting)
    const first = await service.openVoiceStream(MODEL, new AbortController().signal)
    void listen(first)
    const second = service.openVoiceStream(MODEL, new AbortController().signal)
    let opened = false
    void second.then(() => (opened = true))
    await first.write(new Float32Array(1600))
    expect(opened).toBe(false)
    expect(adapter.spawns).toHaveLength(1)

    await first.close()
    const next = await second
    expect(adapter.spawns).toHaveLength(2)
    expect(adapter.spawns[0].child.exited).toBe(true)
    await next.close()
    await waitUntil(() => running() === 0)
  })

  it('ends the process when the caller aborts', async () => {
    const { service, running } = await createService(counting)
    const controller = new AbortController()
    const { ended } = listen(await service.openVoiceStream(MODEL, controller.signal))

    controller.abort()
    await expect(ended).rejects.toThrow()
    await waitUntil(() => running() === 0)
  })

  it('reports a failure to the reader, leaves no flush waiting and ends the process', async () => {
    const { service, running } = await createService(async (_, { input, write }) => {
      await write({ metadata: { type: 'ready' } })
      for await (const { metadata } of input) if (metadata.type === 'flush') throw new Error('device lost')
      return null
    })
    const stream = await service.openVoiceStream(MODEL, new AbortController().signal)
    const { ended } = listen(stream)

    await expect(stream.flush()).rejects.toThrow('device lost')
    await expect(ended).rejects.toThrow('device lost')
    await waitUntil(() => running() === 0)
  })

  it('does not open without the model, or when it cannot be loaded, and can be tried again', async () => {
    let broken = true
    const { service } = await createService((request, context) => {
      if (broken) throw new Error('bad file')
      return counting(request, context)
    })
    machine.installed = false
    await expect(service.openVoiceStream(MODEL, new AbortController().signal)).rejects.toThrow('not installed')
    machine.installed = true
    await expect(service.openVoiceStream(MODEL, new AbortController().signal)).rejects.toThrow('bad file')

    broken = false
    const stream = await service.openVoiceStream(MODEL, new AbortController().signal)
    await stream.close()
  })

  it('protects the model from being deleted while it listens', async () => {
    const { service } = await createService(counting)
    const stream = await service.openVoiceStream(MODEL, new AbortController().signal)
    expect(service.acquireRemovalGuard(MODEL)).toBeUndefined()

    await stream.close()
    await vi.waitFor(() => {
      const release = service.acquireRemovalGuard(MODEL)
      expect(release).toBeDefined()
      release!()
    })
  })
})
