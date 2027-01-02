import type { TranscriptionModelV3 } from '@ai-sdk/provider'

import { application } from '@application'
import type { TranscriptionOptions } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import { resolveDownloadSourcePreference } from '@main/ai/localModel'
import { regionService } from '@main/services/RegionService'
import { LOCAL_VOICE_MODELS, VoiceResourceOperation } from '@shared/ai/localVoice'
import { QWEN3_ASR_MODEL_ID, QWEN3_ASR_BUNDLE_ID } from '@shared/ai/localVoice'
import { TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'

import type { TranscriptionOperation } from '../executionTypes'
import type { TranscriptionModelDefinition } from '../voiceModelTypes'
import { mlxVoiceSupport } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { getLocalAsrStatus, normalizeAsrFailure, recordingReader, requireLocalAsr } from './localAsr'
import { completeTranscriptionOperation } from './sdkOperations'

const ASR_INFERENCE_TIMEOUT_MS = 120_000
const logger = loggerService.withContext('Qwen3AsrAdapter')

export function createQwen3AsrTranscriptionModel(options: TranscriptionOptions): TranscriptionModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'local-voice',
    modelId: QWEN3_ASR_MODEL_ID,
    async doGenerate(input) {
      if (options.language) throw new VoiceRuntimeError('invalid_request')
      const readRecording = recordingReader(input.audio, input.mediaType)
      await requireLocalAsr(QWEN3_ASR_BUNDLE_ID, input.abortSignal)
      try {
        const { samples, durationSeconds } = await readRecording(input.abortSignal)
        const timeout = AbortSignal.timeout(ASR_INFERENCE_TIMEOUT_MS)
        const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, timeout]) : timeout
        const transcript = await application
          .get('AsrInferenceService')
          .transcribe(QWEN3_ASR_BUNDLE_ID, { kind: 'samples', samples, sampleRate: 16_000 }, signal)
          .catch((error: unknown) => {
            if (timeout.aborted && !input.abortSignal?.aborted) throw new VoiceRuntimeError('timeout')
            throw error
          })
        checkAbort(input.abortSignal)
        logger.debug('Local transcription completed', {
          modelId: QWEN3_ASR_MODEL_ID,
          durationSeconds,
          transcriptNonEmpty: transcript.text.length > 0
        })
        return {
          text: transcript.text,
          segments: [],
          language: undefined,
          durationInSeconds: durationSeconds,
          warnings: [],
          response: { timestamp: new Date(), modelId: QWEN3_ASR_MODEL_ID }
        }
      } catch (error) {
        throw normalizeAsrFailure(error, input.abortSignal)
      }
    }
  }
}

const streamingTranscription: TranscriptionOperation = {
  input: TranscriptionInputKind.PcmStream,
  output: TranscriptionOutputKind.Revisions,
  start(input, options, signal) {
    const controller = new AbortController()
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const loadingTimer = setTimeout(() => controller.abort(new VoiceRuntimeError('timeout')), 120_000)
    loadingTimer.unref()
    const opened = Promise.resolve().then(async () => {
      await requireLocalAsr(QWEN3_ASR_BUNDLE_ID, lifetime)
      if (options.language || input.format.sampleRate !== 16000 || input.format.channels !== 1)
        throw new VoiceRuntimeError('invalid_request')
      return application.get('AsrInferenceService').stream(QWEN3_ASR_BUNDLE_ID, input.format.sampleRate, lifetime)
    })
    void opened.then((stream) => stream.completed).catch((error: unknown) => rejectReady(error))
    const closed = opened.then(
      (stream) => stream.closed,
      () => undefined
    )
    let resolveReady!: () => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    const pump = opened.then(async (stream) => {
      await ready
      for await (const chunk of input.chunks) {
        lifetime.throwIfAborted()
        await stream.write({
          metadata: { startFrame: chunk.startFrame },
          payload: new Uint8Array(chunk.samples.buffer, chunk.samples.byteOffset, chunk.samples.byteLength)
        })
      }
      await stream.finishInput()
    })
    const completed = opened
      .then(async (stream) => {
        const [result] = await Promise.all([stream.completed, pump])
        if (!result.text.trim()) throw new VoiceRuntimeError('no_speech')
        return { text: result.text, segments: [] }
      })
      .catch(async (error: unknown) => {
        const failure =
          lifetime.reason instanceof VoiceRuntimeError ? lifetime.reason : normalizeAsrFailure(error, lifetime)
        rejectReady(failure)
        controller.abort(failure)
        await closed
        throw failure
      })
      .finally(() => clearTimeout(loadingTimer))
    void completed.catch(() => undefined)
    void pump.catch((error: unknown) => controller.abort(error))
    void ready.catch(() => undefined)
    const updates = {
      async *[Symbol.asyncIterator]() {
        try {
          const stream = await opened
          let announced = false
          for await (const frame of stream.output) {
            if (frame.metadata.type === 'ready') {
              if (announced) throw new VoiceRuntimeError('invalid_request')
              announced = true
              clearTimeout(loadingTimer)
              resolveReady()
            } else {
              if (!announced) throw new VoiceRuntimeError('invalid_request')
              yield frame.metadata
            }
          }
        } catch (error) {
          rejectReady(error)
          controller.abort(error)
          throw error
        }
      }
    }
    return {
      ready,
      updates,
      completed,
      closed,
      cancel: async () => {
        controller.abort()
        await closed
      }
    }
  }
}

export const qwen3AsrTranscriptionDefinition: TranscriptionModelDefinition = {
  id: QWEN3_ASR_MODEL_ID,
  adapterId: 'mlx',
  support: mlxVoiceSupport,
  describe: () => ({
    ...LOCAL_VOICE_MODELS.find((model) => model.id === QWEN3_ASR_MODEL_ID)!,
    localeSelection: null,
    resourceOperations: [
      VoiceResourceOperation.Download,
      VoiceResourceOperation.CancelDownload,
      VoiceResourceOperation.Remove
    ]
  }),
  status: (_options, signal) => getLocalAsrStatus(QWEN3_ASR_BUNDLE_ID, signal),
  locales: async () => ({ supported: [], installed: [] }),
  transcriptionOperations: () => [
    completeTranscriptionOperation(createQwen3AsrTranscriptionModel),
    streamingTranscription
  ],
  download: () =>
    application
      .get('LocalModelService')
      .download(QWEN3_ASR_BUNDLE_ID, () => resolveDownloadSourcePreference(regionService))
      .catch(() => {
        throw new VoiceRuntimeError('download_failed')
      }),
  cancelDownload: () => application.get('LocalModelService').cancel(QWEN3_ASR_BUNDLE_ID),
  remove: () => application.get('LocalModelService').remove(QWEN3_ASR_BUNDLE_ID)
}
