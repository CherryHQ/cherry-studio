import type * as FsPromisesModule from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AiCoreModule from '@cherrystudio/ai-core'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { APPLE_ASR_MODEL_ID, QWEN3_ASR_MODEL_ID } from '@shared/ai/localVoice'
import { TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import type * as MediaExecutionConfigModule from '../mediaExecutionConfig'
import type { MediaExecutionConfig, MediaVisionExecutionConfig } from '../mediaExecutionConfig'
import { MEDIA_PIPELINE_VERSION } from '../types'

const visionExecution = (): MediaVisionExecutionConfig => ({
  uniqueModelId: 'openai::gpt-4o',
  providerId: 'openai',
  modelId: 'gpt-4o',
  endpointType: 'openai-chat-completions',
  baseUrl: 'https://api.openai.com/v1',
  resolveServing: vi.fn(async () => ({
    sdkConfig: { providerId: 'openai-chat' as const, providerSettings: { apiKey: 'secret-a' }, modelId: 'gpt-4o' },
    usage: () =>
      createAiUsageCaptureContext({
        providerId: 'openai',
        providerName: 'OpenAI',
        modelId: 'gpt-4o',
        modelName: 'GPT-4o',
        pricing: {
          input: { perMillionTokens: 2.5, currency: 'USD' },
          output: { perMillionTokens: 10, currency: 'USD' }
        },
        billing: { defaultMultiplier: 2, scheduleEnabled: false, timeZone: 'UTC', periods: [] },
        trustProviderReportedCost: true,
        reportedCostCurrency: 'USD',
        credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' }
      })
  }))
})

const runtime = vi.hoisted(() => ({
  tempRoot: '',
  cache: new Map<string, unknown>(),
  fileInfo: {
    path: '/fixture.mp4',
    ext: 'mp4',
    size: 10,
    modifiedAt: 100
  },
  config: {
    asr: { modelId: 'local-voice::apple-system-asr', language: 'en-US' },
    ocr: null,
    vision: null,
    budget: { maxFrames: 2, targetIntervalMs: 4_000, maxEdgePx: 640, jpegQuality: 70 },
    pipelineVersion: 2
  } as MediaExecutionConfig,
  probe: vi.fn(),
  extractAudio: vi.fn(),
  extractFrames: vi.fn(),
  detectSceneChanges: vi.fn(),
  transcribe: vi.fn(),
  closeTranscription: vi.fn(async () => undefined),
  ocrImage: vi.fn(),
  generateText: vi.fn(),
  onRemove: null as null | (() => void)
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>()
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      runtime.onRemove?.()
      return actual.rm(...args)
    }
  }
})

vi.mock('@cherrystudio/ai-core', async (importOriginal) => {
  const actual = await importOriginal<typeof AiCoreModule>()
  return { ...actual, generateText: runtime.generateText }
})
vi.mock('@main/features/fileProcessing/tasks/jobExecution', () => ({
  resolveFileProcessingFileInfo: vi.fn(async () => runtime.fileInfo)
}))
vi.mock('../mediaExecutionConfig', async (importOriginal) => {
  const actual = await importOriginal<typeof MediaExecutionConfigModule>()
  return {
    ...actual,
    resolveMediaExecutionConfig: vi.fn(async () => runtime.config)
  }
})
vi.mock('@main/ai/voice/execution', () => ({
  startTranscription: (request: unknown, signal?: AbortSignal) => {
    const closed = runtime.closeTranscription()
    void closed.catch(() => undefined)
    return {
      completed: runtime.transcribe(request, signal),
      closed
    }
  }
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const mocked = mockApplicationFactory({
    CacheService: {
      get: (key: string) => runtime.cache.get(key),
      set: (key: string, value: unknown) => runtime.cache.set(key, value),
      delete: (key: string) => runtime.cache.delete(key)
    }
  })
  const delegated = mocked.application.get.getMockImplementation()
  mocked.application.get.mockImplementation((name: string) => {
    if (name === 'FileProcessingService') return { ocrImage: runtime.ocrImage }
    return delegated?.call(mocked.application, name)
  })
  const delegatedOptional = mocked.application.getOptional.getMockImplementation()
  mocked.application.getOptional.mockImplementation(((name: string) => {
    if (name === 'MediaFfmpegService') {
      return {
        probe: runtime.probe,
        extractAudio: runtime.extractAudio,
        extractFrames: runtime.extractFrames,
        detectSceneChanges: runtime.detectSceneChanges
      }
    }
    return delegatedOptional?.call(mocked.application, name)
  }) as (name: string) => undefined)
  mocked.application.getPath.mockImplementation((_key: string, filename?: string) =>
    filename ? join(runtime.tempRoot, filename) : runtime.tempRoot
  )
  return mocked
})

import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { VoiceCleanupError, VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService } from '@main/core/lifecycle'
import { resolveFileProcessingFileInfo } from '@main/features/fileProcessing/tasks/jobExecution'

import { MediaAnalysisService } from '../MediaAnalysisService'
import { resolveMediaExecutionConfig } from '../mediaExecutionConfig'
import { planFrameTimestamps } from '../probeClassification'

const file = { kind: 'path' as const, path: AbsoluteFilePathSchema.parse('/fixture.mp4') }
/** Full analysis results in the cache; per-stage entries (transcript, frame text) are not counted. */
const cachedAnalyses = () =>
  [...runtime.cache.values()].filter((value) => typeof value === 'object' && value !== null && 'source' in value).length
let service: MediaAnalysisService

beforeEach(async () => {
  BaseService.resetInstances()
  runtime.tempRoot = await mkdtemp(join(tmpdir(), 'media-analysis-test-'))
  runtime.cache.clear()
  runtime.fileInfo.size = 10
  runtime.fileInfo.modifiedAt = 100
  runtime.config = {
    asr: { modelId: APPLE_ASR_MODEL_ID, language: 'en-US' },
    ocr: null,
    vision: null,
    budget: { maxFrames: 2, targetIntervalMs: 4_000, maxEdgePx: 640, jpegQuality: 70 },
    pipelineVersion: MEDIA_PIPELINE_VERSION
  }
  vi.mocked(resolveFileProcessingFileInfo)
    .mockReset()
    .mockImplementation(async () => runtime.fileInfo as never)
  runtime.probe.mockReset().mockResolvedValue({
    durationMs: 10_000,
    hasAudio: true,
    hasVideo: false,
    mime: 'audio/mp4',
    kind: 'audio'
  })
  runtime.extractAudio.mockReset().mockImplementation(async ({ outputDir }) => {
    const path = join(outputDir, 'chunk.wav')
    await writeFile(path, Buffer.from('RIFF-test'))
    return { chunks: [{ path, startMs: 5_000, endMs: 10_000, byteLength: 9 }], sampleRateHz: 16000, channels: 1 }
  })
  runtime.extractFrames.mockReset().mockResolvedValue({ frames: [] })
  runtime.detectSceneChanges.mockReset().mockResolvedValue({ changes: [] })
  runtime.transcribe.mockReset().mockResolvedValue({
    text: 'hello',
    segments: [{ text: 'hello', startSecond: 1, endSecond: 2 }]
  })
  runtime.closeTranscription.mockReset().mockResolvedValue(undefined)
  runtime.ocrImage.mockReset()
  runtime.generateText.mockReset()
  runtime.onRemove = null
  service = new MediaAnalysisService()
})

afterEach(async () => {
  await rm(runtime.tempRoot, { recursive: true, force: true })
  BaseService.resetInstances()
})

describe('MediaAnalysisService', () => {
  it('passes canonical WAV bytes through the selected ASR and offsets segment timestamps', async () => {
    const analysis = await service.analyze(file)
    expect(analysis.audio?.segments).toEqual([{ startMs: 6_000, endMs: 7_000, text: 'hello' }])
    expect(runtime.transcribe).toHaveBeenCalledWith(
      {
        modelId: APPLE_ASR_MODEL_ID,
        input: { kind: TranscriptionInputKind.Audio, audio: expect.any(Uint8Array) },
        output: TranscriptionOutputKind.Final,
        options: { language: 'en-US' }
      },
      expect.any(AbortSignal)
    )
    expect(await readdir(runtime.tempRoot)).toEqual([])
  })

  it('shifts WAV-relative speech onto the source timeline when audio starts later than the container', async () => {
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video',
      audioStartMs: 2_000
    })
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'chunk.wav')
      await writeFile(path, Buffer.from('RIFF-test'))
      return { chunks: [{ path, startMs: 0, endMs: 8_000, byteLength: 9 }], sampleRateHz: 16000, channels: 1 }
    })
    runtime.transcribe.mockResolvedValue({
      text: 'hello',
      segments: [{ text: 'hello', startSecond: 0.25, endSecond: 0.75 }]
    })

    const analysis = await service.analyze(file)
    expect(analysis.audio?.segments).toEqual([{ startMs: 2_250, endMs: 2_750, text: 'hello' }])
  })

  it('times speech by the track extraction mapped when it differs from the classified one', async () => {
    // Classification fell back to an empty default track at 0 ms; extraction mapped the populated one at 7 s.
    runtime.probe.mockResolvedValue({
      durationMs: 20_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video',
      audioStartMs: 0
    })
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'chunk.wav')
      await writeFile(path, Buffer.from('RIFF-test'))
      return {
        chunks: [{ path, startMs: 0, endMs: 8_000, byteLength: 9 }],
        sampleRateHz: 16000,
        channels: 1,
        audioStartMs: 7_000
      }
    })
    runtime.transcribe.mockResolvedValue({
      text: 'hello',
      segments: [{ text: 'hello', startSecond: 0.25, endSecond: 0.75 }]
    })

    const analysis = await service.analyze(file)
    expect(analysis.audio?.segments).toEqual([{ startMs: 7_250, endMs: 7_750, text: 'hello' }])
  })

  it('keeps successful OCR when audio transcription fails', async () => {
    runtime.config = {
      ...runtime.config,
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.transcribe.mockRejectedValue(new Error('private ASR failure'))
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: [{ path, timestampMs: 4_000 }] }
    })
    runtime.ocrImage.mockResolvedValue('Agenda')

    const analysis = await service.analyze(file)
    expect(analysis.audio).toBeUndefined()
    expect(analysis.visuals).toEqual([{ timestampMs: 4_000, ocrText: 'Agenda' }])
    expect(analysis.warnings).toEqual(
      expect.arrayContaining(['audio_transcription_failed', 'vision_model_unavailable'])
    )
  })

  it('retains completed speech when a later audio chunk fails and retries the analysis', async () => {
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const firstPath = join(outputDir, 'first.wav')
      const secondPath = join(outputDir, 'second.wav')
      await writeFile(firstPath, Buffer.from('RIFF-first'))
      await writeFile(secondPath, Buffer.from('RIFF-second'))
      return {
        chunks: [
          { path: firstPath, startMs: 0, endMs: 5_000, byteLength: 10 },
          { path: secondPath, startMs: 5_000, endMs: 10_000, byteLength: 11 }
        ],
        sampleRateHz: 16000,
        channels: 1
      }
    })
    runtime.transcribe
      .mockResolvedValueOnce({
        text: 'first phrase',
        segments: [{ text: 'first phrase', startSecond: 1, endSecond: 2 }]
      })
      .mockRejectedValueOnce(new Error('second chunk failed'))

    const analysis = await service.analyze(file)
    expect(analysis.audio?.segments).toEqual([{ startMs: 1_000, endMs: 2_000, text: 'first phrase' }])
    expect(analysis.warnings).toContain('audio_transcription_failed')
    expect(cachedAnalyses()).toBe(0)

    await service.analyze(file)
    expect(runtime.extractAudio).toHaveBeenCalledTimes(2)
  })

  it('retains completed speech when a later chunk cannot be read', async () => {
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const firstPath = join(outputDir, 'first.wav')
      await writeFile(firstPath, Buffer.from('RIFF-first'))
      return {
        chunks: [
          { path: firstPath, startMs: 0, endMs: 5_000, byteLength: 10 },
          { path: join(outputDir, 'missing.wav'), startMs: 5_000, endMs: 10_000, byteLength: 10 }
        ],
        sampleRateHz: 16000,
        channels: 1
      }
    })

    const analysis = await service.analyze(file)
    expect(analysis.audio?.segments).toEqual([{ startMs: 1_000, endMs: 2_000, text: 'hello' }])
    expect(analysis.warnings).toContain('audio_transcription_failed')
    expect(cachedAnalyses()).toBe(0)
  })

  it('keeps useful video OCR when no ASR model is configured', async () => {
    runtime.config = {
      ...runtime.config,
      asr: null,
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: [{ path, timestampMs: 4_000 }] }
    })
    runtime.ocrImage.mockResolvedValue('Agenda')

    const analysis = await service.analyze(file)
    expect(analysis.audio).toBeUndefined()
    expect(analysis.visuals).toEqual([{ timestampMs: 4_000, ocrText: 'Agenda' }])
    expect(analysis.warnings).toContain('audio_transcription_failed')

    // No ASR model is a settings state, not a retryable failure: a second read reuses the result.
    await expect(service.analyze(file)).resolves.toEqual(analysis)
    expect(runtime.extractFrames).toHaveBeenCalledTimes(1)
  })

  it('rejects audio-only media when no ASR model is configured', async () => {
    runtime.config = { ...runtime.config, asr: null }
    await expect(service.analyze(file)).rejects.toMatchObject({
      code: 'unusable_media_analysis',
      gaps: { vision: false, speech: true }
    })
  })

  it('reports a missing vision model for a silent video whose frames have no text', async () => {
    runtime.probe.mockResolvedValue({
      durationMs: 6_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: [{ path, timestampMs: 0 }] }
    })

    await expect(service.analyze(file)).rejects.toMatchObject({
      code: 'unusable_media_analysis',
      gaps: { vision: true, speech: false }
    })
  })

  it('treats no_speech as a successful empty transcription', async () => {
    runtime.transcribe.mockRejectedValue(new VoiceRuntimeError('no_speech'))
    const analysis = await service.analyze(file)
    expect(analysis.audio).toEqual({ segments: [] })
    expect(analysis.warnings).toContain('no_speech')
    await service.analyze(file)
    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
  })

  it('treats a resolved empty transcript as successful silence', async () => {
    runtime.transcribe.mockResolvedValue({ text: '   ', segments: [] })

    const analysis = await service.analyze(file)

    expect(analysis.audio).toEqual({ segments: [] })
    expect(analysis.warnings).toContain('no_speech')
    await service.analyze(file)
    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
  })

  it('maps Qwen3 text without segment times onto the source chunk window', async () => {
    runtime.config = { ...runtime.config, asr: { modelId: QWEN3_ASR_MODEL_ID } }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: false,
      mime: 'audio/mp4',
      kind: 'audio',
      audioStartMs: 2_000
    })
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'chunk.wav')
      await writeFile(path, Buffer.from('RIFF-test'))
      return { chunks: [{ path, startMs: 1_000, endMs: 4_000, byteLength: 9 }], sampleRateHz: 16000, channels: 1 }
    })
    runtime.transcribe.mockResolvedValue({ text: '明天开会', segments: [] })

    const analysis = await service.analyze(file)

    expect(analysis.audio?.segments).toEqual([{ startMs: 3_000, endMs: 6_000, text: '明天开会' }])
    expect(analysis.warnings).not.toContain('no_speech')
  })

  it('does not report no speech when a silent chunk resolves beside spoken audio', async () => {
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const silentPath = join(outputDir, 'silent.wav')
      const spokenPath = join(outputDir, 'spoken.wav')
      await writeFile(silentPath, Buffer.from('RIFF-silent'))
      await writeFile(spokenPath, Buffer.from('RIFF-spoken'))
      return {
        chunks: [
          { path: silentPath, startMs: 0, endMs: 4_000, byteLength: 11 },
          { path: spokenPath, startMs: 4_000, endMs: 8_000, byteLength: 11 }
        ],
        sampleRateHz: 16000,
        channels: 1
      }
    })
    runtime.transcribe.mockResolvedValueOnce({ text: '   ', segments: [] }).mockResolvedValueOnce({
      text: 'hello',
      segments: [{ text: 'hello', startSecond: 0.5, endSecond: 1.5 }]
    })

    const analysis = await service.analyze(file)

    expect(analysis.audio?.segments).toEqual([{ startMs: 4_500, endMs: 5_500, text: 'hello' }])
    expect(analysis.warnings).not.toContain('no_speech')
  })

  it('keeps later speech without a no-speech warning when an earlier chunk throws no_speech', async () => {
    runtime.extractAudio.mockImplementation(async ({ outputDir }) => {
      const silentPath = join(outputDir, 'silent.wav')
      const spokenPath = join(outputDir, 'spoken.wav')
      await writeFile(silentPath, Buffer.from('RIFF-silent'))
      await writeFile(spokenPath, Buffer.from('RIFF-spoken'))
      return {
        chunks: [
          { path: silentPath, startMs: 0, endMs: 4_000, byteLength: 11 },
          { path: spokenPath, startMs: 4_000, endMs: 8_000, byteLength: 11 }
        ],
        sampleRateHz: 16000,
        channels: 1
      }
    })
    runtime.transcribe.mockRejectedValueOnce(new VoiceRuntimeError('no_speech')).mockResolvedValueOnce({
      text: 'hello',
      segments: [{ text: 'hello', startSecond: 0.5, endSecond: 1.5 }]
    })

    const analysis = await service.analyze(file)

    expect(analysis.audio?.segments).toEqual([{ startMs: 4_500, endMs: 5_500, text: 'hello' }])
    expect(analysis.warnings).not.toContain('no_speech')
  })

  it('propagates cancellation from an in-flight transcription and removes its job directory', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    runtime.transcribe.mockImplementation(
      (_request: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          if (!signal) {
            reject(new Error('transcription received no signal'))
            return
          }
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )

    const pending = service.analyze(file, controller.signal)
    await vi.waitFor(() => expect(runtime.transcribe).toHaveBeenCalledOnce())
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(await readdir(runtime.tempRoot)).toEqual([])
  })

  it('rejects a cancellation during config resolution even when the analysis is cached', async () => {
    await service.analyze(file)
    const controller = new AbortController()
    const reason = new Error('cancelled')
    vi.mocked(resolveMediaExecutionConfig).mockImplementationOnce(async () => {
      controller.abort(reason)
      return runtime.config
    })

    await expect(service.analyze(file, controller.signal)).rejects.toBe(reason)
  })

  it('does not publish a transcript when transcription cleanup fails', async () => {
    runtime.transcribe.mockResolvedValue({
      text: 'hello',
      segments: [{ text: 'hello', startSecond: 1, endSecond: 2 }]
    })
    runtime.closeTranscription.mockRejectedValue(new VoiceCleanupError())

    await expect(service.analyze(file)).rejects.toMatchObject({ code: 'unusable_media_analysis' })
    expect(cachedAnalyses()).toBe(0)
  })

  it('reuses the cache until the file version changes', async () => {
    await service.analyze(file)
    await service.analyze(file)
    expect(runtime.extractAudio).toHaveBeenCalledTimes(1)

    runtime.fileInfo.modifiedAt += 1
    await service.analyze(file)
    expect(runtime.extractAudio).toHaveBeenCalledTimes(2)
  })

  it('propagates abort and removes only its job directory', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    runtime.extractAudio.mockImplementation(
      async (_input, signal: AbortSignal) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const pending = service.analyze(file, controller.signal)
    await vi.waitFor(() => expect(runtime.extractAudio).toHaveBeenCalledOnce())
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(await readdir(runtime.tempRoot)).toEqual([])
  })

  it('rejects a cancellation that arrives while the job directory is being removed', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled during cleanup')
    runtime.onRemove = () => controller.abort(reason)

    await expect(service.analyze(file, controller.signal)).rejects.toBe(reason)
  })

  it('removes the job directory only after a sibling modality stops writing into it', async () => {
    runtime.probe.mockResolvedValue({
      durationMs: 20_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    const controller = new AbortController()
    const reason = new Error('cancelled')
    let audioWritten: Promise<void> = Promise.resolve()
    // FFmpeg recreates its output directory, so a late audio extraction can outlive a cancelled visual scan.
    runtime.extractAudio.mockImplementation(async ({ outputDir }, signal: AbortSignal) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      audioWritten = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        await mkdir(outputDir, { recursive: true })
        await writeFile(join(outputDir, 'chunk.wav'), Buffer.from('RIFF-late'))
      })()
      await audioWritten
      return { chunks: [], sampleRateHz: 16000, channels: 1 }
    })
    runtime.detectSceneChanges.mockImplementation(
      async (_input: unknown, signal: AbortSignal) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )

    const pending = service.analyze(file, controller.signal)
    await vi.waitFor(() => {
      expect(runtime.extractAudio).toHaveBeenCalledOnce()
      expect(runtime.detectSceneChanges).toHaveBeenCalledOnce()
    })
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    await audioWritten
    expect(await readdir(runtime.tempRoot)).toEqual([])
  })

  it('asks for a short cut between uniform samples without exceeding the frame budget', async () => {
    runtime.config = {
      ...runtime.config,
      budget: { maxFrames: 6, targetIntervalMs: 4_000, maxEdgePx: 640, jpegQuality: 70 },
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 16_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.detectSceneChanges.mockResolvedValue({
      changes: [
        { timestampMs: 5_200, score: 0.91 },
        { timestampMs: 10_000, score: 0.8 }
      ]
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: timestampsMs.map((timestampMs: number) => ({ path, timestampMs })) }
    })
    runtime.ocrImage.mockResolvedValue('Cut')

    await service.analyze(file)
    const timestamps = runtime.extractFrames.mock.calls[0]?.[0].timestampsMs as number[]
    expect(timestamps.length).toBeLessThanOrEqual(6)
    expect(timestamps[0]).toBe(0)
    expect(timestamps.at(-1)).toBeGreaterThan(15_000)
    expect(timestamps).toEqual(expect.arrayContaining([5_200, 10_000]))
    expect(runtime.ocrImage).toHaveBeenCalledTimes(timestamps.length)
  })

  it('keeps uniform coverage when scene detection fails', async () => {
    runtime.config = {
      ...runtime.config,
      budget: { maxFrames: 4, targetIntervalMs: 4_000, maxEdgePx: 640, jpegQuality: 70 },
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 60_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.detectSceneChanges.mockRejectedValue(new Error('scene filter unavailable'))
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: [{ path, timestampMs: timestampsMs[0] }] }
    })
    runtime.ocrImage.mockResolvedValue('Slide')

    const analysis = await service.analyze(file)
    expect(runtime.extractFrames.mock.calls[0]?.[0].timestampsMs).toEqual(planFrameTimestamps(60_000, 4, 4_000))
    expect(analysis.visuals).toEqual([{ timestampMs: 0, ocrText: 'Slide' }])
    expect(analysis.warnings).not.toContain('visual_analysis_failed')
  })

  it('does not send near-duplicate frames to OCR', async () => {
    const sharp = (await import('sharp')).default
    const jpeg = (background: string) =>
      sharp({ create: { width: 32, height: 32, channels: 3, background } })
        .jpeg({ quality: 80 })
        .toBuffer()
    runtime.config = {
      ...runtime.config,
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 12_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const red = join(outputDir, 'red.jpg')
      const redAgain = join(outputDir, 'red-again.jpg')
      const blue = join(outputDir, 'blue.jpg')
      await writeFile(red, await jpeg('red'))
      await writeFile(redAgain, await jpeg('red'))
      await writeFile(blue, await jpeg('blue'))
      return {
        frames: [
          { path: red, timestampMs: 0 },
          { path: redAgain, timestampMs: 4_000 },
          { path: blue, timestampMs: 8_000 }
        ]
      }
    })
    runtime.ocrImage.mockImplementation(async (image: { path: string }) =>
      image.path.endsWith('blue.jpg') ? 'Blue' : 'Red'
    )

    const analysis = await service.analyze(file)
    expect(runtime.ocrImage).toHaveBeenCalledTimes(2)
    expect(analysis.visuals?.map((frame) => frame.timestampMs)).toEqual([0, 8_000])
    expect(analysis.visuals?.map((frame) => frame.ocrText)).toEqual(['Red', 'Blue'])
  })

  it('aborts scene detection and removes the job directory', async () => {
    runtime.probe.mockResolvedValue({
      durationMs: 20_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    const controller = new AbortController()
    const reason = new Error('cancel scenes')
    runtime.detectSceneChanges.mockImplementation(
      async (_input: unknown, signal: AbortSignal) =>
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const pending = service.analyze(file, controller.signal)
    await vi.waitFor(() => expect(runtime.detectSceneChanges).toHaveBeenCalledOnce())
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(runtime.extractFrames).not.toHaveBeenCalled()
    expect(await readdir(runtime.tempRoot)).toEqual([])
  })

  it('keeps completed vision summaries when a later batch fails', async () => {
    runtime.config = {
      ...runtime.config,
      asr: null,
      vision: visionExecution(),
      budget: { maxFrames: 7, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 60_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => ({
      frames: await Promise.all(
        timestampsMs.map(async (timestampMs: number) => {
          const path = join(outputDir, `frame-${timestampMs}.jpg`)
          await writeFile(path, Buffer.from('jpeg'))
          return { path, timestampMs }
        })
      )
    }))
    runtime.generateText
      .mockImplementationOnce(
        async (
          _providerId: string,
          _settings: unknown,
          request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }
        ) => {
          const lines = request.messages[0]?.content.flatMap((part) =>
            part.type === 'text' && part.text?.startsWith('FRAME_') ? [`${part.text}: kept`] : []
          )
          return { text: lines?.join('\n') ?? '' }
        }
      )
      .mockRejectedValueOnce(new Error('vision provider rejected the batch'))

    const analysis = await service.analyze(file)
    const timestamps = runtime.extractFrames.mock.calls[0]?.[0].timestampsMs as number[]

    expect(timestamps).toHaveLength(7)
    expect(runtime.generateText).toHaveBeenCalledTimes(2)
    expect(analysis.audio).toBeUndefined()
    expect(analysis.visuals?.flatMap((frame) => (frame.summary ? [frame.timestampMs] : []))).toEqual(
      timestamps.slice(0, 6)
    )
    expect(analysis.visuals?.filter((frame) => frame.summary).every((frame) => frame.summary === 'kept')).toBe(true)
    expect(analysis.warnings).toContain('vision_failed')
    expect(analysis.warnings).not.toContain('visual_analysis_failed')
  })

  it('propagates cancellation from a later vision batch', async () => {
    runtime.config = {
      ...runtime.config,
      asr: null,
      vision: visionExecution(),
      budget: { maxFrames: 7, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 60_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => ({
      frames: await Promise.all(
        timestampsMs.map(async (timestampMs: number) => {
          const path = join(outputDir, `frame-${timestampMs}.jpg`)
          await writeFile(path, Buffer.from('jpeg'))
          return { path, timestampMs }
        })
      )
    }))
    const controller = new AbortController()
    const reason = new Error('cancel vision')
    runtime.generateText.mockResolvedValueOnce({ text: 'FRAME_0: first' }).mockImplementationOnce(async () => {
      controller.abort(reason)
      throw reason
    })

    await expect(service.analyze(file, controller.signal)).rejects.toBe(reason)
    expect(runtime.generateText).toHaveBeenCalledTimes(2)
  })

  it('records each vision batch through the application usage-capture plugin', async () => {
    runtime.config = {
      ...runtime.config,
      asr: null,
      vision: visionExecution(),
      budget: { maxFrames: 1, targetIntervalMs: 4_000, maxEdgePx: 640, jpegQuality: 70 }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: false,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => ({
      frames: await Promise.all(
        timestampsMs.map(async (timestampMs: number) => {
          const path = join(outputDir, `frame-${timestampMs}.jpg`)
          await writeFile(path, Buffer.from('jpeg'))
          return { path, timestampMs }
        })
      )
    }))
    runtime.generateText.mockResolvedValue({ text: 'FRAME_0: kept' })

    await service.analyze(file)

    const plugins = runtime.generateText.mock.calls[0]?.[3] as Array<{
      name: string
      configureContext?: (context: {
        middlewares?: Array<{ wrapGenerate: (args: unknown) => Promise<unknown> }>
      }) => void
    }>
    expect(plugins?.map((plugin) => plugin.name)).toEqual(['ai-usage-capture'])
    const requestContext: {
      middlewares?: Array<{ wrapGenerate: (args: unknown) => Promise<unknown> }>
    } = {}
    plugins[0]?.configureContext?.(requestContext)
    const record = vi.spyOn(aiUsageRecordService, 'recordInvocation').mockImplementation(() => undefined)
    await requestContext.middlewares?.[0]?.wrapGenerate({
      doGenerate: async () => ({ usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } })
    })
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        modality: 'language',
        usage: expect.objectContaining({ inputTokens: 4, outputTokens: 6 }),
        context: expect.objectContaining({
          providerId: 'openai',
          providerName: 'OpenAI',
          modelId: 'gpt-4o',
          modelName: 'GPT-4o',
          trustProviderReportedCost: true,
          reportedCostCurrency: 'USD',
          credentialReceipt: { attribution: 'explicit', id: 'key-a', masked: 'sk-a****aaaa' },
          pricingSnapshot: expect.objectContaining({
            inputPerMillionTokens: 5,
            outputPerMillionTokens: 20,
            billing: expect.objectContaining({ mode: 'multiplier', multiplier: 2 })
          })
        })
      })
    )
  })

  it('retries ASR after a recoverable transcription failure instead of caching it', async () => {
    runtime.config = {
      ...runtime.config,
      ocr: {
        processor: {
          id: 'system',
          type: 'builtin',
          capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
        },
        identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
      }
    }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const path = join(outputDir, 'frame.jpg')
      await writeFile(path, Buffer.from('jpeg'))
      return { frames: [{ path, timestampMs: 4_000 }] }
    })
    runtime.ocrImage.mockResolvedValue('Agenda')
    runtime.transcribe
      .mockRejectedValueOnce(new Error('asr assets unavailable'))
      .mockResolvedValue({ text: 'hello', segments: [{ text: 'hello', startSecond: 1, endSecond: 2 }] })

    const failed = await service.analyze(file)
    expect(failed.audio).toBeUndefined()
    expect(failed.visuals).toEqual([{ timestampMs: 4_000, ocrText: 'Agenda' }])
    expect(failed.warnings).toContain('audio_transcription_failed')
    expect(cachedAnalyses()).toBe(0)

    const recovered = await service.analyze(file)
    expect(recovered.audio?.segments).toEqual([{ startMs: 6_000, endMs: 7_000, text: 'hello' }])
    expect(recovered.visuals).toEqual([{ timestampMs: 4_000, ocrText: 'Agenda' }])
    expect(recovered.warnings).not.toContain('audio_transcription_failed')
    expect(runtime.transcribe).toHaveBeenCalledTimes(2)
    expect(cachedAnalyses()).toBe(1)

    await service.analyze(file)
    expect(runtime.transcribe).toHaveBeenCalledTimes(2)
  })

  describe('paid vision calls across retries', () => {
    const systemOcr: MediaExecutionConfig['ocr'] = {
      processor: {
        id: 'system',
        type: 'builtin',
        capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
      },
      identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
    }

    beforeEach(() => {
      runtime.config = { ...runtime.config, asr: null, vision: visionExecution() }
      runtime.probe.mockResolvedValue({
        durationMs: 60_000,
        hasAudio: false,
        hasVideo: true,
        mime: 'video/mp4',
        kind: 'video'
      })
      runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => ({
        frames: await Promise.all(
          timestampsMs.map(async (timestampMs: number) => {
            const path = join(outputDir, `frame-${timestampMs}.jpg`)
            await writeFile(path, Buffer.from(`jpeg-${timestampMs}`))
            return { path, timestampMs }
          })
        )
      }))
    })

    const requestedFrames = (call: number): string[] => {
      const request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> } =
        runtime.generateText.mock.calls[call][2]
      return request.messages[0].content.flatMap((part) =>
        part.type === 'text' && part.text?.startsWith('FRAME_') ? [part.text] : []
      )
    }

    it('does not pay for described frames again while OCR keeps failing', async () => {
      runtime.config = { ...runtime.config, ocr: systemOcr }
      runtime.ocrImage.mockRejectedValue(new Error('OCR processor is misconfigured'))
      runtime.generateText.mockImplementation(async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: slide`)
          .join('\n')
      }))

      const first = await service.analyze(file)
      const second = await service.analyze(file)

      expect(first.warnings).toContain('ocr_failed')
      expect(runtime.generateText).toHaveBeenCalledTimes(1)
      expect(second.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
    })

    it('keeps a paid reply that skips a frame instead of asking again', async () => {
      runtime.generateText.mockImplementation(async () => ({
        text: `${requestedFrames(0)[0]}: only the first frame`
      }))

      const first = await service.analyze(file)
      const second = await service.analyze(file)

      expect(first.warnings).toContain('vision_incomplete')
      expect(first.warnings).not.toContain('vision_failed')
      expect(second).toEqual(first)
      expect(runtime.extractFrames).toHaveBeenCalledTimes(1)
      expect(runtime.generateText).toHaveBeenCalledTimes(1)
    })

    it('resends only the frames whose batch failed', async () => {
      runtime.config = {
        ...runtime.config,
        budget: { maxFrames: 7, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
      }
      const answer = async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: kept`)
          .join('\n')
      })
      runtime.generateText
        .mockImplementationOnce(answer)
        .mockRejectedValueOnce(new Error('vision provider rejected the batch'))
        .mockImplementation(answer)

      const failed = await service.analyze(file)
      const recovered = await service.analyze(file)

      expect(failed.warnings).toContain('vision_failed')
      expect(runtime.generateText).toHaveBeenCalledTimes(3)
      expect(requestedFrames(2)).toEqual(requestedFrames(1))
      expect(recovered.warnings).not.toContain('vision_failed')
      expect(recovered.visuals?.every((frame) => frame.summary === 'kept')).toBe(true)
    })

    it('reads frame summaries from markdown-formatted reply lines', async () => {
      runtime.config = {
        ...runtime.config,
        budget: { maxFrames: 3, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
      }
      const formats = [
        (frame: string) => `**${frame}:** slide`,
        (frame: string) => `- ${frame}: slide`,
        (frame: string) => `**${frame}**: slide`
      ]
      runtime.generateText.mockImplementation(async () => ({
        text: requestedFrames(0)
          .map((frame, index) => formats[index % formats.length](frame))
          .join('\n')
      }))

      const analysis = await service.analyze(file)

      expect(analysis.visuals).toHaveLength(3)
      expect(analysis.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
      expect(analysis.warnings).not.toContain('vision_failed')
    })

    it('keeps markup characters that belong to a frame description', async () => {
      runtime.config = {
        ...runtime.config,
        budget: { maxFrames: 2, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
      }
      runtime.generateText.mockImplementation(async () => ({
        text: requestedFrames(0)
          .map((frame) => `${frame}: The displayed glob is build_*`)
          .join('\n')
      }))

      const analysis = await service.analyze(file)

      expect(analysis.visuals?.map((frame) => frame.summary)).toEqual([
        'The displayed glob is build_*',
        'The displayed glob is build_*'
      ])
    })

    it('asks again when a reply names none of its frames', async () => {
      const answer = async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: slide`)
          .join('\n')
      })
      runtime.generateText.mockResolvedValueOnce({ text: 'Here are the frames you sent.' }).mockImplementation(answer)

      await expect(service.analyze(file)).rejects.toMatchObject({ code: 'unusable_media_analysis' })
      const recovered = await service.analyze(file)

      expect(runtime.generateText).toHaveBeenCalledTimes(2)
      expect(recovered.visuals?.length).toBeGreaterThan(0)
      expect(recovered.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
      expect(recovered.warnings).not.toContain('vision_failed')
    })

    it('asks again when a reply carries only bold frame labels', async () => {
      const labelsOnly = async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `**${frame}:**`)
          .join('\n')
      })
      const answer = async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: slide`)
          .join('\n')
      })
      runtime.generateText.mockImplementationOnce(labelsOnly).mockImplementation(answer)

      await expect(service.analyze(file)).rejects.toMatchObject({ code: 'unusable_media_analysis' })
      const recovered = await service.analyze(file)

      expect(runtime.generateText).toHaveBeenCalledTimes(2)
      expect(recovered.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
    })

    it('does not resolve a vision credential when every frame is already answered', async () => {
      runtime.config = { ...runtime.config, ocr: systemOcr }
      runtime.ocrImage.mockRejectedValue(new Error('OCR processor is misconfigured'))
      runtime.generateText.mockImplementation(async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: slide`)
          .join('\n')
      }))

      await service.analyze(file)
      expect(runtime.config.vision!.resolveServing).toHaveBeenCalledTimes(1)
      // OCR keeps failing, so the analysis reruns while every vision frame comes from the cache.
      await service.analyze(file)

      expect(runtime.config.vision!.resolveServing).toHaveBeenCalledTimes(1)
    })

    it('does not resolve a vision credential for a cached analysis', async () => {
      runtime.generateText.mockImplementation(async () => ({
        text: requestedFrames(runtime.generateText.mock.calls.length - 1)
          .map((frame) => `${frame}: slide`)
          .join('\n')
      }))

      await service.analyze(file)
      await service.analyze(file)

      expect(runtime.config.vision!.resolveServing).toHaveBeenCalledTimes(1)
    })

    it('keeps the frames each overlapping analysis paid for', async () => {
      runtime.config = {
        ...runtime.config,
        budget: { maxFrames: 7, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
      }
      let extractCalls = 0
      runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => {
        const run = extractCalls++
        return {
          frames: await Promise.all(
            timestampsMs.map(async (timestampMs: number) => {
              const path = join(outputDir, `frame-${timestampMs}.jpg`)
              await writeFile(path, Buffer.from(`run-${run}`))
              return { path, timestampMs }
            })
          )
        }
      })
      // Both runs hold their vision call until the other has sent one, so both start from the same snapshot.
      const waiting: Array<() => void> = []
      runtime.generateText.mockImplementation(async (_provider, _settings, request) => {
        const call = runtime.generateText.mock.calls.length - 1
        await new Promise<void>((resolve) => {
          waiting.push(resolve)
          if (waiting.length === 2) waiting.splice(0).forEach((release) => release())
        })
        const parts: Array<{ type: string; image?: Buffer }> = request.messages[0].content
        const run = parts.find((part) => part.type === 'image')?.image?.toString()
        const frames = requestedFrames(call)
        // Run 0 answers only the first batch and run 1 only the second, so neither alone covers every frame.
        if ((run === 'run-0') !== frames.length > 1) throw new Error('vision provider rejected the batch')
        return { text: frames.map((frame) => `${frame}: kept`).join('\n') }
      })

      // One service shares concurrent sends, so a second instance is what still overlaps on the cache.
      BaseService.resetInstances()
      const otherService = new MediaAnalysisService()
      await Promise.all([service.analyze(file), otherService.analyze(file)])
      expect(runtime.generateText).toHaveBeenCalledTimes(4)

      runtime.generateText.mockImplementation(async () => ({ text: '' }))
      const third = await service.analyze(file)

      expect(runtime.generateText).toHaveBeenCalledTimes(4)
      expect(third.warnings).not.toContain('vision_failed')
      expect(third.visuals?.every((frame) => frame.summary === 'kept')).toBe(true)
    })

    it('keeps a frame another overlapping analysis described when this run skipped it', async () => {
      runtime.config = {
        ...runtime.config,
        budget: { maxFrames: 7, targetIntervalMs: 1_000, maxEdgePx: 640, jpegQuality: 70 }
      }
      let extractCalls = 0
      runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => {
        const run = extractCalls++
        return {
          frames: await Promise.all(
            timestampsMs.map(async (timestampMs: number) => {
              const path = join(outputDir, `frame-${timestampMs}.jpg`)
              await writeFile(path, Buffer.from(`run-${run}`))
              return { path, timestampMs }
            })
          )
        }
      })
      const storedDescriptions = () =>
        [...runtime.cache.values()].flatMap((value) =>
          value && typeof value === 'object' && !Array.isArray(value) && !('version' in value)
            ? Object.values(value).filter((summary) => summary === 'kept')
            : []
        )
      const started = new Set<string>()
      let releaseBoth!: () => void
      const bothStarted = new Promise<void>((resolve) => (releaseBoth = resolve))
      runtime.generateText.mockImplementation(async (_provider, _settings, request) => {
        const call = runtime.generateText.mock.calls.length - 1
        const parts: Array<{ type: string; image?: Buffer }> = request.messages[0].content
        const run = parts.find((part) => part.type === 'image')?.image?.toString() ?? ''
        // Both runs read the answered-frame cache before either stores a reply.
        started.add(run)
        if (started.size === 2) releaseBoth()
        await bothStarted
        const frames = requestedFrames(call)
        if (run !== 'run-1') return { text: frames.map((frame) => `${frame}: kept`).join('\n') }
        // Run 1 replies after run 0 stored every description, and its reply skips the first frame.
        await vi.waitFor(() => expect(storedDescriptions()).toHaveLength(7))
        return {
          text: frames
            .slice(1)
            .map((frame) => `${frame}: kept`)
            .join('\n')
        }
      })

      // One service shares concurrent sends, so a second instance is what still overlaps on the cache.
      BaseService.resetInstances()
      const otherService = new MediaAnalysisService()
      await Promise.all([service.analyze(file), otherService.analyze(file)])
      runtime.generateText.mockImplementation(async () => ({ text: '' }))
      const third = await service.analyze(file)

      expect(runtime.generateText).toHaveBeenCalledTimes(4)
      expect(third.visuals).toHaveLength(7)
      expect(third.visuals?.every((frame) => frame.summary === 'kept')).toBe(true)
    })
  })

  describe('concurrent sends of one attachment', () => {
    let answerVision!: () => void

    beforeEach(() => {
      runtime.config = { ...runtime.config, asr: null, vision: visionExecution() }
      runtime.probe.mockResolvedValue({
        durationMs: 60_000,
        hasAudio: false,
        hasVideo: true,
        mime: 'video/mp4',
        kind: 'video'
      })
      runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => ({
        frames: await Promise.all(
          timestampsMs.map(async (timestampMs: number) => {
            const path = join(outputDir, `frame-${timestampMs}.jpg`)
            await writeFile(path, Buffer.from(`jpeg-${timestampMs}`))
            return { path, timestampMs }
          })
        )
      }))
      const answered = new Promise<void>((resolve) => (answerVision = resolve))
      runtime.generateText.mockImplementation(
        async (
          _providerId: string,
          _settings: unknown,
          request: { abortSignal?: AbortSignal; messages: Array<{ content: Array<{ type: string; text?: string }> }> }
        ) => {
          await new Promise<void>((resolve, reject) => {
            void answered.then(resolve)
            request.abortSignal?.addEventListener('abort', () => reject(request.abortSignal?.reason), { once: true })
          })
          const lines = request.messages[0].content.flatMap((part) =>
            part.type === 'text' && part.text?.startsWith('FRAME_') ? [`${part.text}: slide`] : []
          )
          return { text: lines.join('\n') }
        }
      )
    })

    it('sends the frames to the vision model once for every model of a multi-model turn', async () => {
      const stages: string[][] = [[], []]
      const first = service.analyze(file, undefined, { onProgress: (progress) => stages[0].push(progress.stage) })
      const second = service.analyze(file, undefined, { onProgress: (progress) => stages[1].push(progress.stage) })
      await vi.waitFor(() => expect(runtime.generateText).toHaveBeenCalledTimes(1))
      answerVision()

      const analyses = await Promise.all([first, second])

      expect(runtime.generateText).toHaveBeenCalledTimes(1)
      for (const analysis of analyses) {
        expect(analysis.visuals?.length).toBeGreaterThan(0)
        expect(analysis.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
      }
      expect(stages[0]).toContain('describing_frames')
      expect(stages[1]).toContain('describing_frames')
    })

    it('keeps the shared analysis running for the other model when one send is cancelled', async () => {
      const controller = new AbortController()
      const cancelled = service.analyze(file, controller.signal)
      const kept = service.analyze(file)
      await vi.waitFor(() => expect(runtime.generateText).toHaveBeenCalledTimes(1))

      controller.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      answerVision()
      const analysis = await kept

      expect(runtime.generateText).toHaveBeenCalledTimes(1)
      expect(analysis.visuals?.length).toBeGreaterThan(0)
      expect(analysis.visuals?.every((frame) => frame.summary === 'slide')).toBe(true)
    })
  })

  it('retries frame extraction after a recoverable visual failure instead of caching it', async () => {
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockRejectedValueOnce(new Error('frame extraction unavailable'))
    runtime.extractFrames.mockImplementation(async ({ outputDir }) => {
      const framePath = join(outputDir, 'frame.jpg')
      await writeFile(framePath, Buffer.from('jpeg'))
      return { frames: [{ path: framePath, timestampMs: 0 }] }
    })

    const failed = await service.analyze(file)
    expect(failed.audio?.segments).toEqual([{ startMs: 6_000, endMs: 7_000, text: 'hello' }])
    expect(failed.visuals).toBeUndefined()
    expect(failed.warnings).toContain('visual_analysis_failed')
    expect(cachedAnalyses()).toBe(0)

    const recovered = await service.analyze(file)
    expect(recovered.audio?.segments).toEqual([{ startMs: 6_000, endMs: 7_000, text: 'hello' }])
    expect(recovered.visuals).toEqual([{ timestampMs: 0 }])
    expect(recovered.warnings).not.toContain('visual_analysis_failed')
    expect(recovered.warnings).toContain('vision_model_unavailable')
    expect(runtime.extractFrames).toHaveBeenCalledTimes(2)
    expect(cachedAnalyses()).toBe(1)

    await service.analyze(file)
    expect(runtime.extractFrames).toHaveBeenCalledTimes(2)
  })
})

describe('MediaAnalysisService local stages', () => {
  const ocrConfig = {
    processor: {
      id: 'system',
      type: 'builtin',
      capabilities: [{ feature: 'image_to_text', inputs: ['image'], output: 'text' }]
    },
    identity: { processorId: 'system', modelId: '', apiHost: '', optionsJson: '{}' }
  } as MediaExecutionConfig['ocr']

  beforeEach(() => {
    runtime.config = { ...runtime.config, ocr: ocrConfig, vision: visionExecution() }
    runtime.probe.mockResolvedValue({
      durationMs: 10_000,
      hasAudio: true,
      hasVideo: true,
      mime: 'video/mp4',
      kind: 'video'
    })
    runtime.extractFrames.mockImplementation(async ({ outputDir, timestampsMs }) => {
      const frames = await Promise.all(
        (timestampsMs as number[]).map(async (timestampMs) => {
          const path = join(outputDir, `frame-${timestampMs}.jpg`)
          await writeFile(path, Buffer.from(`jpeg-${timestampMs}`))
          return { path, timestampMs }
        })
      )
      return { frames }
    })
    runtime.ocrImage.mockResolvedValue('Agenda')
    runtime.generateText.mockImplementation(async (_provider, _settings, { messages }) => ({
      text: messages[0].content
        .filter((part: { type: string; text?: string }) => part.type === 'text' && part.text?.startsWith('FRAME_'))
        .map((part: { text: string }) => `${part.text}: a slide`)
        .join('\n')
    }))
  })

  it('reuses the transcript and frame text of a pre-analysis when the message is sent', async () => {
    await service.prepare(file)
    expect(runtime.generateText).not.toHaveBeenCalled()

    const analysis = await service.analyze(file)

    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
    expect(runtime.detectSceneChanges).toHaveBeenCalledTimes(1)
    expect(runtime.ocrImage).toHaveBeenCalledTimes(analysis.visuals!.length)
    expect(analysis.audio?.segments.map((segment) => segment.text)).toEqual(['hello'])
    expect(analysis.visuals?.every((frame) => frame.ocrText === 'Agenda' && frame.summary === 'a slide')).toBe(true)
  })

  it('reuses a pre-analysis of the picked file when the sent copy has another path', async () => {
    const picked = join(runtime.tempRoot, 'picked.mp4')
    const stored = join(runtime.tempRoot, 'stored.mp4')
    const bytes = Buffer.from('same video bytes')
    await writeFile(picked, bytes)
    await writeFile(stored, bytes)
    vi.mocked(resolveFileProcessingFileInfo)
      .mockResolvedValueOnce({ ...runtime.fileInfo, path: picked, size: bytes.length, modifiedAt: 1 } as never)
      .mockResolvedValue({ ...runtime.fileInfo, path: stored, size: bytes.length, modifiedAt: 2 } as never)

    await service.prepare(file)
    await service.analyze({ kind: 'entry', entryId: 'entry-1' })

    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
    expect(runtime.detectSceneChanges).toHaveBeenCalledTimes(1)
  })

  it('does not reuse a pre-analysis for a same-size copy edited in the middle', async () => {
    // Over 2 MiB, so the first and last MiB of both files are identical.
    const original = Buffer.alloc(3 * 1024 * 1024, 1)
    const redacted = Buffer.from(original)
    redacted[original.length / 2] = 2
    const picked = join(runtime.tempRoot, 'original.wav')
    const stored = join(runtime.tempRoot, 'redacted.wav')
    await writeFile(picked, original)
    await writeFile(stored, redacted)
    vi.mocked(resolveFileProcessingFileInfo)
      .mockResolvedValueOnce({ ...runtime.fileInfo, path: picked, size: original.length, modifiedAt: 1 } as never)
      .mockResolvedValue({ ...runtime.fileInfo, path: stored, size: redacted.length, modifiedAt: 2 } as never)

    await service.prepare(file)
    await service.analyze({ kind: 'entry', entryId: 'entry-1' })

    expect(runtime.transcribe).toHaveBeenCalledTimes(2)
  })

  describe('a picked file replaced in place with the same size and mtime', () => {
    const speech = {
      text: 'replacement speech',
      segments: [{ text: 'replacement speech', startSecond: 0, endSecond: 1 }]
    }
    const silence = { text: '   ', segments: [] }
    let picked: string

    beforeEach(async () => {
      picked = join(runtime.tempRoot, 'memo.wav')
      const copy = join(runtime.tempRoot, 'memo-copy.wav')
      await writeFile(picked, Buffer.alloc(1024, 1))
      // A separate stored copy of the original (redacted) recording.
      await writeFile(copy, Buffer.alloc(1024, 1))
      const pickedInfo = { ...runtime.fileInfo, path: picked, size: 1024, modifiedAt: 5 }
      vi.mocked(resolveFileProcessingFileInfo).mockImplementation(
        async (handle) => (handle.kind === 'entry' ? { ...pickedInfo, path: copy, modifiedAt: 9 } : pickedInfo) as never
      )
    })

    const copyTranscript = async () =>
      (await service.analyze({ kind: 'entry', entryId: 'copy' })).audio?.segments.map((segment) => segment.text) ?? []

    it('keeps the replacement speech out of the original copy after a failed pre-analysis', async () => {
      runtime.transcribe
        .mockRejectedValueOnce(new Error('ASR busy'))
        .mockResolvedValueOnce(speech)
        .mockResolvedValueOnce(silence)

      await service.prepare(file)
      await writeFile(picked, Buffer.alloc(1024, 2))
      await service.prepare(file)

      expect(await copyTranscript()).not.toContain('replacement speech')
    })

    it('analyzes the replacement instead of returning the previous file analysis', async () => {
      const original = {
        text: 'original speech',
        segments: [{ text: 'original speech', startSecond: 0, endSecond: 1 }]
      }
      runtime.transcribe.mockResolvedValueOnce(original).mockResolvedValueOnce(speech)

      const first = await service.analyze(file)
      await writeFile(picked, Buffer.alloc(1024, 2))
      const second = await service.analyze(file)

      expect(first.audio?.segments.map((segment) => segment.text)).toEqual(['original speech'])
      expect(second.audio?.segments.map((segment) => segment.text)).toEqual(['replacement speech'])
    })

    it('drops a pass whose file is replaced while it runs', async () => {
      runtime.transcribe
        .mockImplementationOnce(async () => {
          await writeFile(picked, Buffer.alloc(1024, 2))
          return speech
        })
        .mockResolvedValueOnce(silence)

      await service.prepare(file)

      expect(await copyTranscript()).not.toContain('replacement speech')
    })
  })

  it('leaves remote OCR for the send instead of uploading frames on attach', async () => {
    const remoteOcr = {
      ...ocrConfig!,
      processor: { ...ocrConfig!.processor, id: 'mistral', type: 'api' }
    } as MediaExecutionConfig['ocr']
    runtime.config = { ...runtime.config, ocr: remoteOcr }

    await service.prepare(file)
    expect(runtime.ocrImage).not.toHaveBeenCalled()

    await service.analyze(file)
    expect(runtime.ocrImage).toHaveBeenCalled()
  })

  /** Holds the next probe so a test can act while a pre-analysis is running, before it reports any stage. */
  function holdNextProbe() {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const probe = { durationMs: 10_000, hasAudio: true, hasVideo: true, mime: 'video/mp4', kind: 'video' }
    runtime.probe.mockImplementationOnce(async () => {
      await held
      return probe
    })
    return release
  }

  const sendsWaitingForProgress = () =>
    [...(service as unknown as { localPasses: Map<string, { listeners: Set<unknown> }> }).localPasses.values()].reduce(
      (count, pass) => count + pass.listeners.size,
      0
    )

  it('waits for a running pre-analysis instead of transcribing the file twice', async () => {
    const release = holdNextProbe()
    const preparing = service.prepare(file)
    await vi.waitFor(() => expect(runtime.probe).toHaveBeenCalledTimes(1))
    const analyzing = service.analyze(file)
    release()
    const analysis = await analyzing
    await preparing

    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
    expect(analysis.audio?.segments.map((segment) => segment.text)).toEqual(['hello'])
  })

  it('shows the running pre-analysis stages to a send that waits for it', async () => {
    const stages: string[] = []
    const release = holdNextProbe()
    const preparing = service.prepare(file)
    await vi.waitFor(() => expect(runtime.probe).toHaveBeenCalledTimes(1))
    const analyzing = service.analyze(file, undefined, { onProgress: (progress) => stages.push(progress.stage) })
    await vi.waitFor(() => expect(sendsWaitingForProgress()).toBe(1))
    release()
    await analyzing
    await preparing

    expect(runtime.transcribe).toHaveBeenCalledTimes(1)
    expect(stages).toContain('transcribing')
    expect(stages).toContain('reading_frames')
  })

  it('retries a frame whose OCR fails once', async () => {
    runtime.config = { ...runtime.config, budget: { ...runtime.config.budget, maxFrames: 1 } }
    runtime.ocrImage.mockRejectedValueOnce(new Error('CRImageReaderError')).mockResolvedValue('Agenda')

    const analysis = await service.analyze(file)

    expect(analysis.visuals?.[0]?.ocrText).toBe('Agenda')
    expect(analysis.warnings).not.toContain('ocr_failed')
  })

  it('keeps frame text it already read when a later run has to redo the analysis', async () => {
    runtime.generateText.mockRejectedValueOnce(new Error('vision provider down'))
    const first = await service.analyze(file)
    expect(first.warnings).toContain('vision_failed')
    runtime.ocrImage.mockReset().mockRejectedValue(new Error('CRImageReaderError'))

    const second = await service.analyze(file)

    expect(second.visuals?.every((frame) => frame.ocrText === 'Agenda')).toBe(true)
    expect(second.warnings).not.toContain('ocr_failed')
  })

  it('reports each stage while it analyzes', async () => {
    const stages: string[] = []
    await service.analyze(file, undefined, { onProgress: (progress) => stages.push(progress.stage) })

    expect(stages).toContain('transcribing')
    expect(stages).toContain('reading_frames')
    expect(stages.at(-1)).toBe('describing_frames')
  })
})
