import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { TranscriptionModelV3 } from '@ai-sdk/provider'

import { application } from '@application'
import type { TranscriptionOptions } from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { resolveDownloadSourcePreference } from '@main/ai/localModel'
import { UtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { regionService } from '@main/services/RegionService'
import { FUNASR_SUPPORTED_PLATFORM_KEYS } from '@shared/ai/localVoice'
import { LOCAL_VOICE_MODELS, VoiceModelSupport, VoiceResourceOperation } from '@shared/ai/localVoice'
import { FUNASR_MODEL_ID, FUNASR_BUNDLE_ID } from '@shared/ai/localVoice'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import type { TranscriptionModelDefinition } from '../voiceModelTypes'
import type { LocalVoiceStatus } from '../voiceModelTypes'
import type { VoiceEnvironment } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { inspectCanonicalWav } from './inspectCanonicalWav'
import { decodeVoiceRecording } from './recordingDecoder'
import { withScratch } from './scratch'
import { completeTranscriptionOperation } from './sdkOperations'

const ASR_INFERENCE_TIMEOUT_MS = 120_000
// Deadline ceiling for recordings longer than the fixed floor: twice the audio
// duration, so a slow machine still finishes instead of failing with a retry
// that can never succeed.
const ASR_INFERENCE_REALTIME_FACTOR = 2
const logger = loggerService.withContext('FunAsrAdapter')

function normalizeFailure(error: unknown, signal?: AbortSignal): VoiceRuntimeError {
  if (signal?.aborted) return new VoiceRuntimeError('aborted')
  if (error instanceof VoiceRuntimeError) return error
  if (error instanceof UtilityProcessError && error.code === 'PROCESS_BLOCKED') return new VoiceRuntimeError('busy')
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ASR_MODEL_LOAD_FAILED')
    return new VoiceRuntimeError('model_load_failed')
  if (
    error instanceof UtilityProcessError &&
    typeof error.remote?.code === 'string' &&
    ['VOICE_AUDIO_INVALID', 'VOICE_AUDIO_UNSUPPORTED', 'VOICE_AUDIO_LIMIT'].includes(error.remote.code)
  )
    return new VoiceRuntimeError('invalid_audio')
  if (error instanceof UtilityProcessError && error.remote?.code === 'ASR_MODEL_LOAD_FAILED')
    return new VoiceRuntimeError('model_load_failed')
  if (
    error instanceof UtilityProcessError &&
    ['PROCESS_START_FAILED', 'PROCESS_EXITED', 'PROCESS_PROTOCOL_ERROR', 'PROCESS_CIRCUIT_OPEN'].includes(error.code)
  )
    return new VoiceRuntimeError('worker_crashed')
  return new VoiceRuntimeError('operation_failed')
}

export function getFunAsrStatus(signal?: AbortSignal): LocalVoiceStatus {
  checkAbort(signal)
  const { status } = application.get('LocalModelService').refreshStatus(FUNASR_BUNDLE_ID)
  switch (status) {
    case 'not_downloaded':
      return { status: 'not_installed', reason: 'model_required' }
    case 'downloading':
      return {
        status: 'installing',
        reason: 'model_required',
        percent:
          application.get('CacheService').getShared(LOCAL_MODEL_STATUS_CACHE_KEY)?.[FUNASR_BUNDLE_ID]?.percent ?? 0
      }
    case 'ready':
      return { status: 'ready' }
    case 'error':
      return { status: 'failed', reason: 'download_failed' }
    case 'unsupported':
      return { status: 'unsupported', reason: 'unsupported' }
  }
}

async function requireReady(signal?: AbortSignal): Promise<void> {
  const status = getFunAsrStatus(signal)
  if (status.status !== 'ready') throw new VoiceRuntimeError(status.reason ?? 'operation_failed')
}

function wavForFunAsr(audio: Uint8Array, metadata: ReturnType<typeof inspectCanonicalWav>): Uint8Array {
  if (!metadata.hasOddChunkBeforeData) return audio

  // Sherpa's WAV reader does not skip the padding byte after an odd-sized metadata chunk.
  const { formatOffset, formatBytes, dataOffset, dataBytes } = metadata
  const wav = Buffer.concat([
    audio.subarray(0, 12),
    audio.subarray(formatOffset - 8, formatOffset + formatBytes),
    audio.subarray(dataOffset - 8, dataOffset + dataBytes)
  ])
  wav.writeUInt32LE(wav.byteLength - 8, 4)
  return wav
}

export function createFunAsrTranscriptionModel(options: TranscriptionOptions): TranscriptionModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'local-voice',
    modelId: FUNASR_MODEL_ID,
    async doGenerate(input) {
      if (options.language) throw new VoiceRuntimeError('invalid_request')
      if (!(input.audio instanceof Uint8Array)) throw new VoiceRuntimeError('invalid_audio')
      const audio = input.audio
      const isWebm = ['audio/webm', 'audio/webm;codecs=opus'].includes(input.mediaType)
      const wavMetadata = input.mediaType === 'audio/wav' ? inspectCanonicalWav(audio) : undefined
      if (!isWebm && !wavMetadata) throw new VoiceRuntimeError('invalid_audio')
      if (wavMetadata) {
        // FunASR accepts a narrower PCM fmt contract than the shared RIFF validator.
        const { formatOffset, formatBytes } = wavMetadata
        const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
        if (
          (formatBytes !== 16 && formatBytes !== 18) ||
          (formatBytes === 18 && view.getUint16(formatOffset + 16, true) !== 0)
        ) {
          throw new VoiceRuntimeError('invalid_audio')
        }
      }
      await requireReady(input.abortSignal)
      return withScratch(
        async (directory) => {
          let wavBytes: Uint8Array
          let durationSeconds: number
          if (wavMetadata) {
            wavBytes = wavForFunAsr(audio, wavMetadata)
            durationSeconds = wavMetadata.durationSeconds
          } else {
            const decoded = await decodeVoiceRecording(audio, input.abortSignal)
            wavBytes = decoded.wav
            durationSeconds = decoded.durationSeconds
          }
          checkAbort(input.abortSignal)
          const inputPath = join(directory, 'input.wav')
          await writeFile(inputPath, wavBytes, { mode: 0o600 })
          // Inference is chunked CPU work whose cost scales with the recording;
          // the fixed floor only covers short clips, so longer recordings get
          // realtime-factor headroom instead of a deadline they cannot meet.
          // AbortSignal.timeout rejects fractional milliseconds.
          const inferenceTimeout = AbortSignal.timeout(
            Math.max(ASR_INFERENCE_TIMEOUT_MS, Math.ceil(durationSeconds * 1_000 * ASR_INFERENCE_REALTIME_FACTOR))
          )
          const inferenceSignal = input.abortSignal
            ? AbortSignal.any([input.abortSignal, inferenceTimeout])
            : inferenceTimeout
          const transcript = await application
            .get('AsrInferenceService')
            .transcribe(FUNASR_BUNDLE_ID, { kind: 'wav', filePath: inputPath }, inferenceSignal)
            .catch((error: unknown) => {
              if (inferenceTimeout.aborted && !input.abortSignal?.aborted) throw new VoiceRuntimeError('timeout')
              throw error
            })
          checkAbort(input.abortSignal)
          logger.debug('Local transcription completed', {
            modelId: FUNASR_MODEL_ID,
            status: 'completed',
            durationSeconds,
            segmentCount: transcript.segments.length,
            transcriptNonEmpty: transcript.text.length > 0
          })
          return {
            text: transcript.text,
            segments: transcript.segments.map((segment) => ({
              text: segment.text,
              startSecond: segment.start,
              endSecond: segment.end
            })),
            language: undefined,
            durationInSeconds: durationSeconds,
            warnings: [],
            response: { timestamp: new Date(), modelId: FUNASR_MODEL_ID }
          }
        },
        input.abortSignal,
        normalizeFailure
      )
    }
  }
}

export const funAsrTranscriptionDefinition: TranscriptionModelDefinition = {
  id: FUNASR_MODEL_ID,
  adapterId: 'funasr',
  support: (environment: VoiceEnvironment) =>
    FUNASR_SUPPORTED_PLATFORM_KEYS.some((key) => key === `${environment.platform}-${environment.arch}`)
      ? VoiceModelSupport.Supported
      : ['darwin', 'win32', 'linux'].includes(environment.platform)
        ? VoiceModelSupport.UnsupportedArchitecture
        : VoiceModelSupport.UnsupportedPlatform,
  describe: () => ({
    ...LOCAL_VOICE_MODELS.find((model) => model.id === FUNASR_MODEL_ID)!,
    localeSelection: null,
    resourceOperations: [
      VoiceResourceOperation.Download,
      VoiceResourceOperation.CancelDownload,
      VoiceResourceOperation.Remove
    ]
  }),
  status: (_options, signal) => getFunAsrStatus(signal),
  locales: async () => ({ supported: [], installed: [] }),
  transcriptionOperations: () => [completeTranscriptionOperation(createFunAsrTranscriptionModel)],
  download: () =>
    application
      .get('LocalModelService')
      .download(FUNASR_BUNDLE_ID, () => resolveDownloadSourcePreference(regionService))
      .catch(() => {
        throw new VoiceRuntimeError('download_failed')
      }),
  cancelDownload: () => application.get('LocalModelService').cancel(FUNASR_BUNDLE_ID),
  remove: () => application.get('LocalModelService').remove(FUNASR_BUNDLE_ID)
}
