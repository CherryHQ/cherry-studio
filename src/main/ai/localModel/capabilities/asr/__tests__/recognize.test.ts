import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { on: vi.fn(), off: vi.fn(), getPath: vi.fn(() => '/mock/path'), isPackaged: false, setAppLogsPath: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  utilityProcess: { fork: vi.fn() },
  MessageChannelMain: vi.fn()
}))

const utilityProcessManager = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) =>
    name === 'UtilityProcessManager' ? utilityProcessManager.current : originalGet(name)
  )
  return result
})
vi.mock('@main/core/platform', () => ({ isDarwinX64: false }))
vi.mock('../modelPaths', () => ({
  resolveAsrModelPaths: (id: string) =>
    id === 'x-asr-zh-en-960ms-int8'
      ? { engine: 'sherpa-streaming', modelPaths: { encoder: '/x-asr/encoder.int8.onnx' } }
      : { engine: 'sherpa', modelPaths: { encoder: '/funasr/encoder.onnx' } }
}))

import { BaseService } from '@main/core/lifecycle'
import { createRecordingLogger } from '@main/core/utilityProcess/__tests__/hostTestUtils'
import { createMemoryProcessAdapter, waitUntil } from '@main/core/utilityProcess/__tests__/memoryProcessAdapter'
import type { UtilityProcessStreamHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'
import { UtilityProcessManager } from '@main/core/utilityProcess/UtilityProcessManager'

import type { AsrInferenceContract } from '../../../runtime/inferenceProcess'
import { AsrInferenceService, type LiveRecognition } from '../AsrInferenceService'
import type { RecognitionSegment, RecognitionUpdate } from '../protocol'

const X_ASR = 'x-asr-zh-en-960ms-int8'
type Recognize = UtilityProcessStreamHandlers<AsrInferenceContract>['recognize']

let manager: UtilityProcessManager | undefined

async function createService(recognize: Recognize) {
  const adapter = createMemoryProcessAdapter((child) => {
    child.serve<AsrInferenceContract, unknown>({
      id: 'inference.asr',
      initialize: () => {},
      handlers: { transcribe: async () => ({ text: '', segments: [] }) },
      streams: { transcribe: async () => ({ text: '' }), recognize },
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
  utilityProcessManager.current = manager
  const service = new AsrInferenceService()
  await service._doInit()
  return { service, adapter }
}

const words = (...texts: string[]) =>
  new TextEncoder().encode(JSON.stringify(texts.map((text, start) => ({ text, start }))))

async function read(live: LiveRecognition) {
  const segments: RecognitionSegment[] = []
  for await (const segment of live.segments) segments.push(segment)
  return segments
}

beforeEach(() => BaseService.resetInstances())
afterEach(async () => {
  await manager?._doStop()
  manager = undefined
})

describe('live recognition', () => {
  it('passes audio on without gaps and returns segments with their words', async () => {
    const received: unknown[] = []
    const { service } = await createService(async (request, { input, write }) => {
      received.push(request.modelPaths.encoder)
      await write({ metadata: { type: 'ready' } })
      for await (const { metadata, payload } of input)
        received.push(metadata.type === 'settle' ? 'settle' : [metadata.startFrame, payload!.byteLength / 4])
      await write({
        metadata: { type: 'segment', index: 0, revision: 1, start: 0, end: 1, final: true },
        payload: words('你好', ' world')
      })
      return null
    })

    const live = await service.recognize(X_ASR, new AbortController().signal)
    const segments = read(live)
    await live.write({ startFrame: 0, samples: new Float32Array(4000) })
    await live.settle()
    await live.write({ startFrame: 4000, samples: new Float32Array(100) })
    await live.finish()

    await expect(segments).resolves.toEqual([
      {
        index: 0,
        revision: 1,
        start: 0,
        end: 1,
        final: true,
        text: '你好 world',
        words: [
          { text: '你好', start: 0 },
          { text: ' world', start: 1 }
        ]
      }
    ])
    await live.completed
    expect(received).toEqual(['/x-asr/encoder.int8.onnx', [0, 1600], [1600, 1600], [3200, 800], 'settle', [4000, 100]])
  })

  it('passes the settings for detection on and returns progress between segments', async () => {
    let detection: unknown
    const { service } = await createService(async (request, { write }) => {
      detection = request.detection
      await write({ metadata: { type: 'ready' } })
      await write({ metadata: { type: 'progress', at: 0.1, speaking: true } })
      await write({
        metadata: { type: 'segment', index: 0, revision: 1, start: 0, end: 1, final: true },
        payload: words('好')
      })
      await write({ metadata: { type: 'settled' } })
      return null
    })

    const live = await service.recognize(X_ASR, new AbortController().signal, { lookbackSeconds: 1 })
    const updates: RecognitionUpdate[] = []
    for await (const update of live.updates) updates.push(update)

    expect(detection).toEqual({ lookbackSeconds: 1 })
    expect(updates).toEqual([
      { type: 'progress', at: 0.1, speaking: true },
      { type: 'segment', segment: expect.objectContaining({ text: '好', final: true }) },
      { type: 'settled' }
    ])
  })

  it('fails to start when the model does not load, and can be tried again', async () => {
    let attempts = 0
    const { service } = await createService(async (_, { write }) => {
      if (attempts++ === 0) throw Object.assign(new Error('broken'), { code: 'ASR_MODEL_LOAD_FAILED' })
      await write({ metadata: { type: 'ready' } })
      return null
    })
    const { signal } = new AbortController()

    await expect(service.recognize(X_ASR, signal)).rejects.toMatchObject({ remote: { code: 'ASR_MODEL_LOAD_FAILED' } })
    const live = await service.recognize(X_ASR, signal)
    await expect(live.completed).resolves.toBeUndefined()
  })

  it('ends the process on cancel, so that native work cannot go on', async () => {
    const { service, adapter } = await createService(async (_, { write, signal }) => {
      await write({ metadata: { type: 'ready' } })
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return null
    })
    const controller = new AbortController()
    const live = await service.recognize(X_ASR, controller.signal)

    controller.abort(new Error('session over'))
    await expect(live.completed).rejects.toThrow('session over')
    await live.closed
    await waitUntil(() => adapter.spawns[0].child.exited, 'recognition process exit')
  })

  it('refuses a model that cannot do the requested kind of recognition', async () => {
    const { service } = await createService(async () => null)
    await expect(service.recognize('funasr-nano-int8', new AbortController().signal)).rejects.toThrow('Unsupported')
    await expect(service.transcribe(X_ASR, { kind: 'wav', filePath: '/recording.wav' })).rejects.toThrow('recognize()')
  })
})
