import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { SystemSpeechError } from '@cherrystudio/system-speech/contracts'
import { UtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { APPLE_ASR_MODEL_ID, APPLE_TTS_MODEL_ID } from '@shared/ai/localVoice'
import {
  SpeechInputKind,
  SpeechOutputKind,
  type SpeechPcmChunk,
  type TranscriptRevision,
  TranscriptionInputKind,
  TranscriptionOutputKind
} from '@shared/ai/voice'

import { startSpeech, startTranscription } from '../../execution'
import { describeVoiceModel, getLocalVoiceStatus } from '../../localAdapters'
import { createAppleTranscriptionModel, createAppleSpeechModel } from '../apple'
import { installAppleAsrAsset, listAppleAsrLocales } from '../apple'

const mocks = vi.hoisted(() => ({
  nativeRequest: vi.fn(),
  nativeStream: vi.fn(),
  nativeTranscribeStream: vi.fn(),
  decode: vi.fn()
}))

vi.mock('@cherrystudio/system-speech/native', () => ({
  SystemSpeechNativeClient: class {
    request = mocks.nativeRequest
    stream = mocks.nativeStream
    transcribeStream = mocks.nativeTranscribeStream
  }
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

let directory: string
let expectedTranscriptionInput: Uint8Array
const wav = Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==', 'base64')

function wavWithUInt16(offset: number, value: number): Buffer {
  const changed = Buffer.from(wav)
  changed.writeUInt16LE(value, offset)
  return changed
}

function wavWithUInt32(offset: number, value: number): Buffer {
  const changed = Buffer.from(wav)
  changed.writeUInt32LE(value, offset)
  return changed
}

function wavWithTag(offset: number, value: string): Buffer {
  const changed = Buffer.from(wav)
  changed.write(value, offset, 'ascii')
  return changed
}

function wavWithEmptyData(): Buffer {
  const changed = Buffer.from(wav.subarray(0, 44))
  changed.writeUInt32LE(changed.length - 8, 4)
  changed.writeUInt32LE(0, 40)
  return changed
}

function wavWithOddMetadataChunk(): Buffer {
  const chunk = Buffer.alloc(10)
  chunk.write('JUNK', 0, 'ascii')
  chunk.writeUInt32LE(1, 4)
  chunk[8] = 0x2a
  const changed = Buffer.concat([wav.subarray(0, 36), chunk, wav.subarray(36)])
  changed.writeUInt32LE(changed.length - 8, 4)
  return changed
}

const CANONICAL_WAV_HEADER_BYTES = 44
const CANONICAL_WAV_BYTE_RATE = 32_000

function canonicalPcmWav(dataBytes: number): Buffer {
  const audio = Buffer.alloc(CANONICAL_WAV_HEADER_BYTES + dataBytes)
  audio.write('RIFF', 0, 'ascii')
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVE', 8, 'ascii')
  audio.write('fmt ', 12, 'ascii')
  audio.writeUInt32LE(16, 16)
  audio.writeUInt16LE(1, 20)
  audio.writeUInt16LE(1, 22)
  audio.writeUInt32LE(16_000, 24)
  audio.writeUInt32LE(CANONICAL_WAV_BYTE_RATE, 28)
  audio.writeUInt16LE(2, 32)
  audio.writeUInt16LE(16, 34)
  audio.write('data', 36, 'ascii')
  audio.writeUInt32LE(dataBytes, 40)
  return audio
}
const capabilities = {
  operation: 'capabilities',
  result: {
    osVersion: '26.3',
    requestedLocale: 'en-US',
    supportedLocale: 'en_US',
    appleAssetStatus: 'installed',
    voices: [{ id: 'voice.exact', name: 'Voice', locale: 'en-US', quality: 1 }]
  }
}

beforeEach(async () => {
  mockMainLoggerService.warn.mockClear()
  directory = await mkdtemp(join(tmpdir(), 'apple-adapter-'))
  expectedTranscriptionInput = wav
  vi.stubGlobal(
    'process',
    Object.defineProperties(Object.create(process), {
      getSystemVersion: { value: () => '26.3' },
      platform: { value: 'darwin' }
    })
  )
  vi.mocked(application.getPath).mockImplementation((_key, filename) =>
    filename ? join(directory, filename) : directory
  )
  vi.mocked(application.get).mockImplementation(() => ({ client: () => ({ request: mocks.decode }) }) as never)
  mocks.decode.mockResolvedValue({ wav, durationSeconds: 1, sampleRate: 16000, channels: 1 })
  mocks.nativeRequest.mockImplementation(async (request) => {
    if (request.operation === 'capabilities') return capabilities
    if (request.operation === 'synthesize') {
      await writeFile(request.outputPath, wav)
      return {
        operation: 'synthesize',
        result: {
          voiceId: request.voiceId,
          outputPath: request.outputPath,
          sampleRate: 16000,
          channels: 1,
          frameCount: 16000
        }
      }
    }
    if (request.operation === 'transcribe') {
      const written = await readFile(request.inputPath)
      // vitest toEqual enumerates every index and cannot compare a 32 MiB buffer.
      expect(written.equals(expectedTranscriptionInput)).toBe(true)
      return { operation: 'transcribe', result: { locale: 'en_US', text: 'private transcript' } }
    }
    return { operation: 'install_asr_assets', result: { status: 'installed', locale: 'en_US' } }
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  mocks.nativeRequest.mockReset()
  mocks.nativeTranscribeStream.mockReset()
  mocks.decode.mockReset()
  await rm(directory, { force: true, recursive: true })
})

describe('local Apple adapters', () => {
  it.each(['transcription_failed', 'native_helper_failed', 'timeout'] as const)(
    'preserves native failure category %s without recording private error details',
    async (code) => {
      const failure = new SystemSpeechError(code)
      failure.message = '/private/recording.wav private transcript canary'
      mocks.nativeRequest.mockImplementation(async (request) => {
        if (request.operation === 'capabilities') return capabilities
        throw failure
      })
      await expect(
        createAppleTranscriptionModel({}).doGenerate({
          audio: new Uint8Array([1]),
          mediaType: 'audio/webm'
        })
      ).rejects.toMatchObject({ reason: code === 'timeout' ? 'timeout' : 'operation_failed' })
      expect(mockMainLoggerService.warn.mock.calls).toEqual([
        ['Apple voice operation failed', { stage: 'native', code }]
      ])
      expect(await readdir(directory)).toEqual([])
    }
  )

  it('does not report user cancellation as a native failure', async () => {
    mocks.nativeRequest.mockRejectedValue(new SystemSpeechError('cancelled'))
    await expect(listAppleAsrLocales()).rejects.toMatchObject({ reason: 'aborted' })
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
  })

  it('uses the installed offline Apple recognizer on macOS 15', async () => {
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        getSystemVersion: { value: () => '15.7' },
        platform: { value: 'darwin' }
      })
    )

    expect(await getLocalVoiceStatus(APPLE_ASR_MODEL_ID, { language: 'en-US' })).toEqual({ status: 'ready' })
    const result = await createAppleTranscriptionModel({ language: 'en-US' }).doGenerate({
      audio: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
      mediaType: 'audio/webm;codecs=opus'
    })
    expect(result.text).toBe('private transcript')
    expect(await readdir(directory)).toEqual([])
  })

  it('lists recognition locales reported by the native helper', async () => {
    mocks.nativeRequest.mockResolvedValueOnce({
      operation: 'list_asr_locales',
      result: { supported: ['en-US', 'zh-CN'], installed: ['en-US'] }
    })
    await expect(listAppleAsrLocales()).resolves.toEqual({ supported: ['en-US', 'zh-CN'], installed: ['en-US'] })
    expect(mocks.nativeRequest).toHaveBeenCalledWith({ operation: 'list_asr_locales' }, { signal: undefined })
  })

  it('does not install an Apple recognition asset on macOS 15', async () => {
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        getSystemVersion: { value: () => '15.7' },
        platform: { value: 'darwin' }
      })
    )
    await expect(installAppleAsrAsset('en-US')).rejects.toMatchObject({ reason: 'unsupported' })
    expect(mocks.nativeRequest).not.toHaveBeenCalled()
  })

  it('keeps the locale limit apart from other recognition asset installation failures', async () => {
    mocks.nativeRequest.mockRejectedValueOnce(new SystemSpeechError('locale_limit_reached'))
    await expect(installAppleAsrAsset('en-GB')).rejects.toMatchObject({ reason: 'locale_limit_reached' })

    mocks.nativeRequest.mockRejectedValueOnce(new SystemSpeechError('asset_installation_failed'))
    await expect(installAppleAsrAsset('en-GB')).rejects.toMatchObject({ reason: 'operation_failed' })
  })

  it('returns WAV bytes and releases synthesis scratch before completion', async () => {
    const model = createAppleSpeechModel({ voice: 'voice.exact' })
    const result = await model.doGenerate({ text: 'private TTS text', voice: 'voice.exact', outputFormat: 'wav' })
    expect(result.audio).toEqual(new Uint8Array(wav))
    expect(await readdir(directory)).toEqual([])
    expect(result.response.body).toBeUndefined()
  })

  it.each([
    { requestedSpeed: undefined, expectedSpeed: 1 },
    { requestedSpeed: 0.5, expectedSpeed: 0.5 },
    { requestedSpeed: 1, expectedSpeed: 1 },
    { requestedSpeed: 1.25, expectedSpeed: 1.25 },
    { requestedSpeed: 2, expectedSpeed: 2 }
  ])('passes $expectedSpeed× speed to the native helper', async ({ requestedSpeed, expectedSpeed }) => {
    await createAppleSpeechModel({ voice: 'voice.exact', speed: requestedSpeed }).doGenerate({
      text: 'private speed canary'
    })

    expect(mocks.nativeRequest.mock.calls.find(([request]) => request.operation === 'synthesize')?.[0]).toMatchObject({
      operation: 'synthesize',
      voiceId: 'voice.exact',
      speed: expectedSpeed
    })
  })

  it.each([0.49, 2.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects unsupported speech speed %s before native work',
    async (speed) => {
      await expect(
        createAppleSpeechModel({ voice: 'voice.exact', speed }).doGenerate({ text: 'private' })
      ).rejects.toMatchObject({ reason: 'invalid_request' })
      expect(mocks.nativeRequest).not.toHaveBeenCalled()
    }
  )

  it('rejects a missing exact voice without creating output', async () => {
    await expect(createAppleSpeechModel({ voice: 'missing' }).doGenerate({ text: 'private' })).rejects.toMatchObject({
      reason: 'voice_unavailable'
    })
    expect(await readdir(directory)).toEqual([])
  })

  it('accepts WebM through the private decoder and removes derived WAV', async () => {
    const result = await createAppleTranscriptionModel({ language: 'en-US' }).doGenerate({
      audio: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
      mediaType: 'audio/webm;codecs=opus'
    })
    expect(result.text).toBe('private transcript')
    expect(result.durationInSeconds).toBe(1)
    expect(await readdir(directory)).toEqual([])
  })

  it.each([
    ['canonical header', wav],
    ['odd-sized metadata chunk', wavWithOddMetadataChunk()]
  ])('accepts WAV with a %s without invoking the WebM decoder', async (_description, audio) => {
    expectedTranscriptionInput = audio
    const result = await createAppleTranscriptionModel({ language: 'en-US' }).doGenerate({
      audio,
      mediaType: 'audio/wav'
    })
    expect(result.text).toBe('private transcript')
    expect(result.durationInSeconds).toBe(1 / 16000)
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it.each([
    ['non-PCM encoding', wavWithUInt16(20, 3)],
    ['stereo channels', wavWithUInt16(22, 2)],
    ['non-16 kHz sample rate', wavWithUInt32(24, 48000)],
    ['inconsistent byte rate', wavWithUInt32(28, 64000)],
    ['inconsistent block alignment', wavWithUInt16(32, 4)],
    ['non-16-bit samples', wavWithUInt16(34, 24)],
    ['truncated header', wav.subarray(0, 30)],
    ['inconsistent RIFF size', wavWithUInt32(4, wav.length - 9)],
    ['out-of-bounds fmt chunk', wavWithUInt32(16, wav.length)],
    ['out-of-bounds data chunk', wavWithUInt32(40, 4)],
    ['missing fmt chunk', wavWithTag(12, 'JUNK')],
    ['missing data chunk', wavWithTag(36, 'JUNK')],
    ['empty data chunk', wavWithEmptyData()],
    ['data not aligned to a sample', wavWithUInt32(40, 1)]
  ])('rejects canonical WAV with %s', async (_description, audio) => {
    await expect(createAppleTranscriptionModel({}).doGenerate({ audio, mediaType: 'audio/wav' })).rejects.toMatchObject(
      { reason: 'invalid_audio' }
    )
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(mocks.nativeRequest).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('rejects a canonical WAV above 32 MiB before scratch or native transcription', async () => {
    const audio = canonicalPcmWav(32 * 1024 * 1024 + 2 - CANONICAL_WAV_HEADER_BYTES)
    await expect(createAppleTranscriptionModel({}).doGenerate({ audio, mediaType: 'audio/wav' })).rejects.toMatchObject(
      { reason: 'invalid_audio' }
    )
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(mocks.nativeRequest).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('transcribes a canonical WAV of exactly 32 MiB', async () => {
    const audio = canonicalPcmWav(32 * 1024 * 1024 - CANONICAL_WAV_HEADER_BYTES)
    expect(audio.length).toBe(32 * 1024 * 1024)
    expectedTranscriptionInput = audio
    const result = await createAppleTranscriptionModel({ language: 'en-US' }).doGenerate({
      audio,
      mediaType: 'audio/wav'
    })
    expect(result.durationInSeconds).toBeGreaterThan(300)
    expect(result.durationInSeconds).toBe((32 * 1024 * 1024 - CANONICAL_WAV_HEADER_BYTES) / CANONICAL_WAV_BYTE_RATE)
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('aborts native WAV transcription and removes the scratch input', async () => {
    const controller = new AbortController()
    mocks.nativeRequest.mockImplementation(async (request, options) => {
      if (request.operation === 'capabilities') return capabilities
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason))
      })
    })
    const outcome = Promise.resolve(
      createAppleTranscriptionModel({}).doGenerate({
        audio: wav,
        mediaType: 'audio/wav',
        abortSignal: controller.signal
      })
    ).catch((error: unknown) => error)
    await vi.waitFor(() =>
      expect(mocks.nativeRequest.mock.calls.some(([request]) => request.operation === 'transcribe')).toBe(true)
    )
    controller.abort()
    expect(await outcome).toMatchObject({ reason: 'aborted' })
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('sanitizes native WAV failures and removes the scratch input', async () => {
    const failure = new SystemSpeechError('transcription_failed')
    failure.message = '/private/recording.wav private transcript canary'
    mocks.nativeRequest.mockImplementation(async (request) => {
      if (request.operation === 'capabilities') return capabilities
      throw failure
    })
    const error = await Promise.resolve(
      createAppleTranscriptionModel({}).doGenerate({ audio: wav, mediaType: 'audio/wav' })
    ).catch((error: unknown) => error)
    expect(error).toMatchObject({ reason: 'operation_failed', message: 'operation_failed' })
    expect((error as Error).cause).toBeUndefined()
    expect(mockMainLoggerService.warn.mock.calls).toEqual([
      ['Apple voice operation failed', { stage: 'native', code: 'transcription_failed' }]
    ])
    expect(mocks.decode).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it('maps malformed WebM to invalid_audio without retaining derived files', async () => {
    mocks.decode.mockRejectedValue(
      new UtilityProcessError('PROCESS_REMOTE_ERROR', 'invalid audio', {
        processId: 'voice.audio',
        remote: { name: 'Error', message: 'invalid audio', code: 'VOICE_AUDIO_INVALID' }
      })
    )
    await expect(
      createAppleTranscriptionModel({}).doGenerate({
        audio: new Uint8Array([1]),
        mediaType: 'audio/webm'
      })
    ).rejects.toMatchObject({ reason: 'invalid_audio' })
    expect(mockMainLoggerService.warn.mock.calls).toEqual([
      ['Apple voice operation failed', { stage: 'decode', code: 'VOICE_AUDIO_INVALID' }]
    ])
    expect(await readdir(directory)).toEqual([])
  })

  it('bounds isolated decoder work and cleans scratch after timeout termination', async () => {
    const timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    mocks.decode.mockImplementation(
      (_method, _input, { signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    )
    const outcome = Promise.resolve(
      createAppleTranscriptionModel({}).doGenerate({
        audio: new Uint8Array([1]),
        mediaType: 'audio/webm'
      })
    ).catch((error: unknown) => error)
    await vi.waitFor(() => expect(mocks.decode.mock.calls.length).toBe(1))
    timeout.abort(new DOMException('Decoder timeout', 'TimeoutError'))
    expect(await outcome).toMatchObject({ reason: 'timeout' })
    expect(await readdir(directory)).toEqual([])
  })

  it('reports asset_required without implicit installation or fallback', async () => {
    mocks.nativeRequest.mockResolvedValue({
      ...capabilities,
      result: { ...capabilities.result, appleAssetStatus: 'supported' }
    })
    expect(await getLocalVoiceStatus(APPLE_ASR_MODEL_ID, { language: 'en-US' })).toEqual({
      status: 'not_installed',
      reason: 'asset_required'
    })
    await expect(
      createAppleTranscriptionModel({}).doGenerate({
        audio: new Uint8Array([1]),
        mediaType: 'audio/webm;codecs=opus'
      })
    ).rejects.toMatchObject({ reason: 'asset_required' })
    expect(mocks.nativeRequest.mock.calls.every(([request]) => request.operation === 'capabilities')).toBe(true)
  })

  it('rejects an unknown model instead of treating it as Apple TTS', async () => {
    await expect(getLocalVoiceStatus('unknown' as typeof APPLE_ASR_MODEL_ID)).rejects.toMatchObject({
      reason: 'unsupported'
    })
  })

  it('exposes installation only through its explicit operation', async () => {
    expect(await installAppleAsrAsset('en-US')).toEqual({ status: 'installed', locale: 'en_US' })
    expect(mocks.nativeRequest.mock.calls[0]?.[0]).toEqual({
      operation: 'install_asr_assets',
      locale: 'en-US',
      confirmDownload: true
    })
  })

  it('cleans partially written output and sanitizes an engine failure', async () => {
    mocks.nativeRequest.mockImplementation(async (request) => {
      if (request.operation === 'capabilities') return capabilities
      await writeFile(request.outputPath, wav)
      throw new Error('/private/path private TTS text')
    })
    const error = await Promise.resolve(
      createAppleSpeechModel({ voice: 'voice.exact' }).doGenerate({ text: 'private TTS text' })
    ).catch((error: unknown) => error)
    expect(error).toMatchObject({ reason: 'operation_failed', message: 'operation_failed' })
    expect((error as Error).cause).toBeUndefined()
    expect(await readdir(directory)).toEqual([])
  })
})

describe('Apple PCM execution', () => {
  it('exposes early source PCM while producer completion and native cleanup remain pending', async () => {
    const done = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    mocks.nativeStream.mockResolvedValue({
      output: Promise.resolve({
        format: { sampleRate: 22050, channels: 1 },
        chunks: {
          async *[Symbol.asyncIterator]() {
            yield { startFrame: 0, samples: new Float32Array([0.25, -0.5]) }
          }
        }
      }),
      completed: done.promise,
      closed: closed.promise
    })
    const execution = startSpeech({
      modelId: APPLE_TTS_MODEL_ID,
      input: { kind: SpeechInputKind.Text, text: 'hello' },
      output: SpeechOutputKind.PcmStream,
      options: { voice: 'voice.exact' }
    })
    const source = await execution.output
    if (source.kind !== SpeechOutputKind.PcmStream) throw new Error('Missing PCM capability')
    const received: number[] = []
    for await (const chunk of source.chunks) received.push(...chunk.samples)
    expect(received).toEqual([0.25, -0.5])
    let settled = false
    void execution.completed.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    done.resolve()
    await execution.completed
    let released = false
    void execution.closed.then(() => {
      released = true
    })
    await Promise.resolve()
    expect(released).toBe(false)
    closed.resolve()
    await execution.closed
    expect(await readdir(directory)).toEqual([])
  })

  it('joins native termination on cancel and preserves a stable public failure', async () => {
    const done = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    mocks.nativeStream.mockImplementation(async (_request, { signal }) => {
      signal.addEventListener(
        'abort',
        () => {
          done.reject(new SystemSpeechError('cancelled'))
        },
        { once: true }
      )
      return {
        output: Promise.resolve({
          format: { sampleRate: 22050, channels: 1 },
          chunks: { async *[Symbol.asyncIterator]() {} }
        }),
        completed: done.promise,
        closed: closed.promise,
        cancel: async () => {
          await closed.promise
        }
      }
    })
    const execution = startSpeech({
      modelId: APPLE_TTS_MODEL_ID,
      input: { kind: SpeechInputKind.Text, text: 'hello' },
      output: SpeechOutputKind.PcmStream,
      options: { voice: 'voice.exact' }
    })
    await execution.output
    let cancelled = false
    const cancelling = execution.cancel().then(() => {
      cancelled = true
    })
    await Promise.resolve()
    expect(cancelled).toBe(false)
    closed.resolve()
    await cancelling
    await expect(execution.completed).rejects.toMatchObject({ reason: 'aborted' })
    await execution.cancel()
  })
})

describe('Apple live transcription', () => {
  const streaming = { input: TranscriptionInputKind.PcmStream, output: TranscriptionOutputKind.Revisions }
  const revisions = [
    { revision: 1, text: '你好', provisionalStart: 0, final: false },
    { revision: 2, text: '你好世界', provisionalStart: 2, final: true }
  ]

  /** Stands in for the native stream: it accepts audio after `ready` and answers once the input is finished. */
  function nativeTranscription(text = '你好世界') {
    const ready = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<{ locale: string; text: string }>()
    const closed = Promise.withResolvers<void>()
    const written: { startFrame: number; samples: number[] }[] = []
    void completed.promise.catch(() => undefined)
    const stream = {
      ready: ready.promise,
      revisions: {
        async *[Symbol.asyncIterator]() {
          yield* revisions
          await completed.promise
        }
      },
      completed: completed.promise,
      closed: closed.promise,
      write: vi.fn(async (chunk: SpeechPcmChunk) => {
        written.push({ startFrame: chunk.startFrame, samples: [...chunk.samples] })
      }),
      finish: vi.fn(async () => {
        completed.resolve({ locale: 'zh_CN', text })
        closed.resolve()
      }),
      cancel: vi.fn(async () => undefined)
    }
    return { stream, ready, completed, closed, written }
  }

  async function* audio(): AsyncGenerator<SpeechPcmChunk> {
    yield { startFrame: 0, samples: new Float32Array([0.25, -0.5]) }
    yield { startFrame: 2, samples: new Float32Array([0.75]) }
  }

  function start(language?: string, sampleRate = 16000, signal?: AbortSignal) {
    return startTranscription(
      {
        modelId: APPLE_ASR_MODEL_ID,
        input: { kind: TranscriptionInputKind.PcmStream, format: { sampleRate, channels: 1 }, chunks: audio() },
        output: TranscriptionOutputKind.Revisions,
        options: { language }
      },
      signal
    )
  }

  it('offers live revisions from macOS 26 and only a finished recording before that', () => {
    const operations = (majorVersion: number) =>
      describeVoiceModel(APPLE_ASR_MODEL_ID, { platform: 'darwin', majorVersion }).model?.voiceCapabilities
        .transcription
    expect(operations(26)).toContainEqual(streaming)
    expect(operations(15)).toEqual([{ input: TranscriptionInputKind.Audio, output: TranscriptionOutputKind.Final }])

    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        getSystemVersion: { value: () => '15.7' },
        platform: { value: 'darwin' }
      })
    )
    expect(() => start()).toThrowError(expect.objectContaining({ reason: 'unsupported' }))
    expect(mocks.nativeTranscribeStream).not.toHaveBeenCalled()
  })

  it('forwards audio after the helper is ready and relays every revision before the final text', async () => {
    const native = nativeTranscription()
    mocks.nativeTranscribeStream.mockResolvedValue(native.stream)
    const execution = start('zh-CN')
    const updates = (async () => {
      const received: TranscriptRevision[] = []
      for await (const update of execution.updates) received.push(update)
      return received
    })()

    await vi.waitFor(() => expect(mocks.nativeTranscribeStream).toHaveBeenCalled())
    expect(native.stream.write).not.toHaveBeenCalled()
    native.ready.resolve()
    await execution.ready

    await expect(execution.completed).resolves.toEqual({ text: '你好世界', segments: [] })
    expect(await updates).toEqual(revisions)
    expect(native.written).toEqual([
      { startFrame: 0, samples: [0.25, -0.5] },
      { startFrame: 2, samples: [0.75] }
    ])
    expect(mocks.nativeTranscribeStream).toHaveBeenCalledWith(
      { operation: 'transcribe_stream', locale: 'zh-CN', sampleRate: 16000 },
      { signal: expect.any(AbortSignal) }
    )
    // Starting must not spend a second helper launch on a status check.
    expect(mocks.nativeRequest).not.toHaveBeenCalled()
    await execution.closed
  })

  it('reports a missing language asset without installing it or sending audio', async () => {
    const native = nativeTranscription()
    const failure = new SystemSpeechError('asset_required')
    mocks.nativeTranscribeStream.mockResolvedValue(native.stream)
    native.ready.reject(failure)
    native.completed.reject(failure)
    native.closed.resolve()
    const execution = start('ja-JP')

    await expect(execution.ready).rejects.toMatchObject({ reason: 'asset_required' })
    await expect(execution.completed).rejects.toMatchObject({ reason: 'asset_required' })
    expect(native.stream.write).not.toHaveBeenCalled()
    expect(mocks.nativeRequest).not.toHaveBeenCalled()
  })

  it('keeps the helper failure when its audio pipe breaks mid-recording', async () => {
    const native = nativeTranscription()
    const failure = new SystemSpeechError('transcription_failed')
    native.stream.write.mockRejectedValue(failure)
    mocks.nativeTranscribeStream.mockResolvedValue(native.stream)
    native.ready.resolve()
    const execution = start('zh-CN')
    native.closed.resolve()

    await expect(execution.completed).rejects.toMatchObject({ reason: 'operation_failed' })
    expect(native.stream.finish).not.toHaveBeenCalled()
  })

  it('treats an empty transcript as no speech', async () => {
    const native = nativeTranscription('  ')
    mocks.nativeTranscribeStream.mockResolvedValue(native.stream)
    native.ready.resolve()

    await expect(start('zh-CN').completed).rejects.toMatchObject({ reason: 'no_speech' })
  })

  it('rejects audio that is not 16 kHz mono before launching the helper', async () => {
    const execution = start('zh-CN', 48000)

    await expect(execution.ready).rejects.toMatchObject({ reason: 'invalid_request' })
    await expect(execution.completed).rejects.toMatchObject({ reason: 'invalid_request' })
    expect(mocks.nativeTranscribeStream).not.toHaveBeenCalled()
  })

  it('joins native termination on cancel and reports an aborted transcription', async () => {
    const native = nativeTranscription()
    mocks.nativeTranscribeStream.mockImplementation(async (_request, { signal }) => {
      signal.addEventListener('abort', () => native.completed.reject(new SystemSpeechError('cancelled')), {
        once: true
      })
      return native.stream
    })
    const execution = start('zh-CN')
    await vi.waitFor(() => expect(mocks.nativeTranscribeStream).toHaveBeenCalled())

    let cancelled = false
    const cancelling = execution.cancel().then(() => {
      cancelled = true
    })
    await Promise.resolve()
    expect(cancelled).toBe(false)
    native.closed.resolve()
    await cancelling
    await expect(execution.completed).rejects.toMatchObject({ reason: 'aborted' })
    expect(native.stream.finish).not.toHaveBeenCalled()
  })
})
