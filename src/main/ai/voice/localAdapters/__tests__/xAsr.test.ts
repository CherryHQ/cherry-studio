import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { AsrInferenceService, LiveRecognition, RecognitionSegment } from '@main/ai/localModel'
import { UtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { X_ASR_BUNDLE_ID } from '@shared/ai/localVoice'
import {
  type SpeechPcmChunk,
  TranscriptionInputKind,
  TranscriptionOutputKind,
  type TranscriptRevision
} from '@shared/ai/voice'

import { createXAsrTranscriptionModel, xAsrTranscriptionDefinition } from '../xAsr'

const mocks = vi.hoisted(() => ({
  recognize: vi.fn<AsrInferenceService['recognize']>(),
  refreshStatus: vi.fn()
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

type Version = [index: number, final: boolean, ...words: string[]]

/** Stands in for the recognition process: takes all audio, then gives out the versions. */
function recognizer(versions: Version[], failure?: Error) {
  const written: SpeechPcmChunk[] = []
  const calls: string[] = []
  mocks.recognize.mockImplementation(async (id, signal) => {
    expect(id).toBe(X_ASR_BUNDLE_ID)
    const finished = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<never>()
    cancelled.promise.catch(() => undefined)
    signal.addEventListener('abort', () => cancelled.reject(signal.reason), { once: true })
    const completed = Promise.race([finished.promise, cancelled.promise]).then(() => {
      if (failure) throw failure
    })
    completed.catch(() => undefined)
    const live: LiveRecognition = {
      updates: (async function* () {})(),
      segments: {
        async *[Symbol.asyncIterator]() {
          for (const [revision, [index, final, ...texts]] of versions.entries()) {
            const words = texts.map((text, position) => ({ text, start: index * 2 + position }))
            const segment: RecognitionSegment = {
              index,
              revision: revision + 1,
              final,
              words,
              text: texts.join(''),
              start: index * 2,
              end: index * 2 + 1
            }
            yield segment
          }
          await completed
        }
      },
      completed,
      closed: completed.then(
        () => void calls.push('closed'),
        () => void calls.push('closed')
      ),
      write: async (chunk) => void written.push(chunk),
      settle: async () => {},
      finish: async () => finished.resolve()
    }
    return live
  })
  return { written, calls }
}

beforeEach(() => {
  vi.mocked(application.get).mockImplementation(((name: string) =>
    name === 'LocalModelService' ? { refreshStatus: mocks.refreshStatus } : { recognize: mocks.recognize }) as never)
  mocks.refreshStatus.mockReturnValue({ status: 'ready' })
})
afterEach(() => vi.resetAllMocks())

const VERSIONS: Version[] = [
  [0, false, '大', '家'],
  [0, true, '大', '家', '好'],
  [1, false, 'Good'],
  [1, true, 'Good', ' morning.'],
  [2, true, 'Bye.']
]

describe('X-ASR while speaking', () => {
  const operation = xAsrTranscriptionDefinition
    .transcriptionOperations({ platform: 'darwin' })
    .find(
      ({ input, output }) => input === TranscriptionInputKind.PcmStream && output === TranscriptionOutputKind.Revisions
    ) as Extract<
    ReturnType<typeof xAsrTranscriptionDefinition.transcriptionOperations>[number],
    { input: typeof TranscriptionInputKind.PcmStream }
  >

  function start(options = {}, chunks: SpeechPcmChunk[] = [{ startFrame: 0, samples: new Float32Array(1600) }]) {
    return operation.start(
      {
        kind: TranscriptionInputKind.PcmStream,
        format: { sampleRate: 16000, channels: 1 },
        chunks: (async function* () {
          yield* chunks
        })()
      },
      options
    )
  }

  async function read(execution: ReturnType<typeof start>) {
    const updates: TranscriptRevision[] = []
    for await (const update of execution.updates) updates.push(update)
    return updates
  }

  it('shows the whole text so far and marks only the last word as open', async () => {
    const { written } = recognizer(VERSIONS)
    const execution = start()

    const updates = await read(execution)
    expect(updates.map(({ text, provisionalStart, final }) => [text, provisionalStart, final])).toEqual([
      ['大家', 1, false],
      ['大家好', 3, false],
      ['大家好 Good', 4, false],
      ['大家好 Good morning.', 17, false],
      ['大家好 Good morning. Bye.', 22, false],
      ['大家好 Good morning. Bye.', 22, true]
    ])
    expect(updates.map((update) => update.revision)).toEqual([1, 2, 3, 4, 5, 6])
    await expect(execution.completed).resolves.toMatchObject({ text: '大家好 Good morning. Bye.' })
    expect(written).toHaveLength(1)
  })

  it('reports silence instead of an empty text', async () => {
    recognizer([])
    const execution = start()
    await expect(read(execution)).resolves.toEqual([])
    await expect(execution.completed).rejects.toMatchObject({ reason: 'no_speech' })
  })

  it('reports a missing model before any audio is taken', async () => {
    mocks.refreshStatus.mockReturnValue({ status: 'not_downloaded' })
    const execution = start()
    await expect(execution.ready).rejects.toMatchObject({ reason: 'model_required' })
    await expect(execution.completed).rejects.toMatchObject({ reason: 'model_required' })
    await execution.closed
    expect(mocks.recognize).not.toHaveBeenCalled()
  })

  it('ends the updates with the failure when recognition breaks', async () => {
    recognizer(VERSIONS, new UtilityProcessError('PROCESS_EXITED', 'private path', { processId: 'inference.asr' }))
    const execution = start()
    await expect(read(execution)).rejects.toMatchObject({ reason: 'worker_crashed', message: 'worker_crashed' })
    await expect(execution.completed).rejects.toMatchObject({ reason: 'worker_crashed' })
  })

  it('waits for the recogniser to stop before a cancel is done', async () => {
    const { calls } = recognizer(VERSIONS)
    const never = new Promise<never>(() => {})
    const execution = operation.start(
      {
        kind: TranscriptionInputKind.PcmStream,
        format: { sampleRate: 16000, channels: 1 },
        chunks: { [Symbol.asyncIterator]: () => ({ next: () => never }) }
      },
      {}
    )
    await execution.ready
    await execution.cancel()
    expect(calls).toEqual(['closed'])
    await expect(execution.completed).rejects.toMatchObject({ reason: 'aborted' })
  })

  it('rejects a language choice, because the model decides by itself', async () => {
    recognizer(VERSIONS)
    await expect(start({ language: 'en' }).completed).rejects.toMatchObject({ reason: 'invalid_request' })
  })
})

describe('X-ASR on a recording', () => {
  function wav(samples = 1600): Uint8Array {
    const audio = Buffer.alloc(44 + samples * 2)
    audio.write('RIFF')
    audio.writeUInt32LE(36 + samples * 2, 4)
    audio.write('WAVEfmt ', 8)
    audio.writeUInt32LE(16, 16)
    audio.writeUInt16LE(1, 20)
    audio.writeUInt16LE(1, 22)
    audio.writeUInt32LE(16000, 24)
    audio.writeUInt32LE(32000, 28)
    audio.writeUInt16LE(2, 32)
    audio.writeUInt16LE(16, 34)
    audio.write('data', 36)
    audio.writeUInt32LE(samples * 2, 40)
    audio.writeInt16LE(16384, 44)
    return new Uint8Array(audio)
  }
  const generate = (audio = wav(), abortSignal?: AbortSignal) =>
    createXAsrTranscriptionModel({}).doGenerate({ audio, mediaType: 'audio/wav', abortSignal })

  it('returns the text with one timed segment for every stretch of speech', async () => {
    const { written } = recognizer(VERSIONS)
    await expect(generate()).resolves.toMatchObject({
      text: '大家好 Good morning. Bye.',
      segments: [
        { text: '大家好', startSecond: 0, endSecond: 1 },
        { text: 'Good morning.', startSecond: 2, endSecond: 3 },
        { text: 'Bye.', startSecond: 4, endSecond: 5 }
      ],
      durationInSeconds: 0.1
    })
    expect(written).toHaveLength(1)
    expect(written[0].samples).toHaveLength(1600)
    expect(written[0].samples[0]).toBe(0.5)
  })

  it('reports a failed model load without file details', async () => {
    recognizer([])
    mocks.recognize.mockRejectedValue(
      new UtilityProcessError('PROCESS_REMOTE_ERROR', 'private', {
        processId: 'inference.asr',
        remote: { name: 'Error', message: '/private/model', code: 'ASR_MODEL_LOAD_FAILED' }
      })
    )
    await expect(generate()).rejects.toMatchObject({ reason: 'model_load_failed', message: 'model_load_failed' })
  })

  it('stops with the caller', async () => {
    const controller = new AbortController()
    recognizer(VERSIONS)
    const result = generate(wav(), controller.signal)
    controller.abort()
    await expect(result).rejects.toMatchObject({ reason: 'aborted' })
  })

  it('rejects broken audio before the model is asked', async () => {
    await expect(generate(new Uint8Array([1]))).rejects.toMatchObject({ reason: 'invalid_audio' })
    expect(mocks.recognize).not.toHaveBeenCalled()
  })
})
