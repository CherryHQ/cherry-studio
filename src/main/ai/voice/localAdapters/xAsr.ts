import type { TranscriptionModelV3 } from '@ai-sdk/provider'

import { application } from '@application'
import type { TranscriptionOptions } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import {
  type LiveRecognition,
  type RecognitionSegment,
  resolveDownloadSourcePreference,
  speechSeparator
} from '@main/ai/localModel'
import { regionService } from '@main/services/RegionService'
import {
  LOCAL_VOICE_MODELS,
  SHERPA_VOICE_SUPPORTED_PLATFORM_KEYS,
  VoiceModelSupport,
  VoiceResourceOperation,
  X_ASR_BUNDLE_ID,
  X_ASR_MODEL_ID
} from '@shared/ai/localVoice'
import { type SpeechPcmChunk, TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'

import type { TranscriptRevision, TranscriptionOperation } from '../executionTypes'
import type { TranscriptionModelDefinition } from '../voiceModelTypes'
import type { VoiceEnvironment } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { getLocalAsrStatus, normalizeAsrFailure, recordingReader, requireLocalAsr } from './localAsr'
import { completeTranscriptionOperation } from './sdkOperations'

const LOAD_TIMEOUT_MS = 120_000
/** A slow computer may need longer than the recording lasts. */
const REALTIME_FACTOR = 2
const logger = loggerService.withContext('XAsrAdapter')

/** Turns segments into revisions of the whole text, which is what dictation shows. */
function createTranscript() {
  let settled = ''
  let revision = 0
  let latest: TranscriptRevision | undefined
  const publish = (text: string, provisionalStart: number, final: boolean): TranscriptRevision =>
    (latest = { revision: ++revision, text, provisionalStart, final })
  return {
    add({ text, words, final }: RecognitionSegment) {
      const before = settled + speechSeparator(settled, text)
      const whole = text ? before + text : settled
      if (final) settled = whole
      // Only the last word can still grow.
      return publish(whole, whole.length - (final ? 0 : (words.at(-1)?.text.length ?? 0)), false)
    },
    finish: () => (latest ? publish(settled, settled.length, true) : undefined),
    get text() {
      return settled
    }
  }
}

async function writeAll(live: LiveRecognition, chunks: AsyncIterable<SpeechPcmChunk> | Iterable<SpeechPcmChunk>) {
  for await (const chunk of chunks) await live.write(chunk)
  await live.finish()
}

export function createXAsrTranscriptionModel(options: TranscriptionOptions): TranscriptionModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'local-voice',
    modelId: X_ASR_MODEL_ID,
    async doGenerate(input) {
      if (options.language) throw new VoiceRuntimeError('invalid_request')
      const readRecording = recordingReader(input.audio, input.mediaType)
      await requireLocalAsr(X_ASR_BUNDLE_ID, input.abortSignal)
      const controller = new AbortController()
      try {
        const { samples, durationSeconds } = await readRecording(input.abortSignal)
        const timeout = AbortSignal.timeout(LOAD_TIMEOUT_MS + Math.ceil(durationSeconds * 1000 * REALTIME_FACTOR))
        const signal = AbortSignal.any([controller.signal, timeout, ...(input.abortSignal ? [input.abortSignal] : [])])
        const transcript = createTranscript()
        const segments: RecognitionSegment[] = []
        try {
          const live = await application.get('AsrInferenceService').recognize(X_ASR_BUNDLE_ID, signal)
          const collect = async () => {
            for await (const segment of live.segments) {
              transcript.add(segment)
              if (segment.final && segment.text) segments.push(segment)
            }
          }
          await Promise.all([writeAll(live, [{ startFrame: 0, samples }]), collect(), live.completed])
        } catch (error) {
          if (timeout.aborted && !input.abortSignal?.aborted) throw new VoiceRuntimeError('timeout')
          throw error
        }
        checkAbort(input.abortSignal)
        logger.debug('Local transcription completed', {
          modelId: X_ASR_MODEL_ID,
          durationSeconds,
          transcriptNonEmpty: transcript.text.length > 0
        })
        return {
          text: transcript.text,
          segments: segments.map(({ text, start, end }) => ({ text, startSecond: start, endSecond: end })),
          language: undefined,
          durationInSeconds: durationSeconds,
          warnings: [],
          response: { timestamp: new Date(), modelId: X_ASR_MODEL_ID }
        }
      } catch (error) {
        const failure = normalizeAsrFailure(error, input.abortSignal)
        controller.abort(failure)
        throw failure
      }
    }
  }
}

const liveTranscription: TranscriptionOperation = {
  input: TranscriptionInputKind.PcmStream,
  output: TranscriptionOutputKind.Revisions,
  start(input, options, signal) {
    const controller = new AbortController()
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const fail = (error: unknown): never => {
      const failure =
        lifetime.reason instanceof VoiceRuntimeError ? lifetime.reason : normalizeAsrFailure(error, lifetime)
      controller.abort(failure)
      throw failure
    }
    const loadingTimer = setTimeout(() => controller.abort(new VoiceRuntimeError('timeout')), LOAD_TIMEOUT_MS)
    loadingTimer.unref()
    const opened = Promise.resolve()
      .then(async () => {
        if (options.language || input.format.sampleRate !== 16_000 || input.format.channels !== 1)
          throw new VoiceRuntimeError('invalid_request')
        await requireLocalAsr(X_ASR_BUNDLE_ID, lifetime)
        return application.get('AsrInferenceService').recognize(X_ASR_BUNDLE_ID, lifetime)
      })
      .catch(fail)
      .finally(() => clearTimeout(loadingTimer))
    const closed = opened.then(
      (live) => live.closed,
      () => undefined
    )
    const transcript = createTranscript()
    const read = Promise.withResolvers<void>()
    const updates = {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const segment of (await opened).segments) yield transcript.add(segment)
          const last = transcript.finish()
          if (last) yield last
          read.resolve()
        } catch (error) {
          read.reject(error)
          fail(error)
        } finally {
          // A caller that stops reading early must not leave the result pending.
          read.reject(new VoiceRuntimeError('aborted'))
        }
      }
    }
    const completed = opened
      .then(async (live) => {
        await Promise.all([writeAll(live, input.chunks), live.completed, read.promise])
        if (!transcript.text.trim()) throw new VoiceRuntimeError('no_speech')
        return { text: transcript.text, segments: [] }
      })
      .catch(async (error: unknown) => {
        try {
          return fail(error)
        } finally {
          await closed
        }
      })
    const ready = opened.then(() => undefined)
    for (const promise of [ready, completed, read.promise]) void promise.catch(() => undefined)
    return {
      ready,
      updates,
      completed,
      closed,
      cancel: async () => {
        controller.abort(new VoiceRuntimeError('aborted'))
        await closed
      }
    }
  }
}

export const xAsrTranscriptionDefinition: TranscriptionModelDefinition = {
  id: X_ASR_MODEL_ID,
  adapterId: 'x-asr',
  support: ({ platform, arch }: VoiceEnvironment) =>
    SHERPA_VOICE_SUPPORTED_PLATFORM_KEYS.some((key) => key === `${platform}-${arch}`)
      ? VoiceModelSupport.Supported
      : ['darwin', 'win32', 'linux'].includes(platform)
        ? VoiceModelSupport.UnsupportedArchitecture
        : VoiceModelSupport.UnsupportedPlatform,
  describe: () => ({
    ...LOCAL_VOICE_MODELS.find((model) => model.id === X_ASR_MODEL_ID)!,
    localeSelection: null,
    resourceOperations: [
      VoiceResourceOperation.Download,
      VoiceResourceOperation.CancelDownload,
      VoiceResourceOperation.Remove
    ]
  }),
  status: (_options, signal) => getLocalAsrStatus(X_ASR_BUNDLE_ID, signal),
  locales: async () => ({ supported: [], installed: [] }),
  transcriptionOperations: () => [completeTranscriptionOperation(createXAsrTranscriptionModel), liveTranscription],
  download: () =>
    application
      .get('LocalModelService')
      .download(X_ASR_BUNDLE_ID, () => resolveDownloadSourcePreference(regionService))
      .catch(() => {
        throw new VoiceRuntimeError('download_failed')
      }),
  cancelDownload: () => application.get('LocalModelService').cancel(X_ASR_BUNDLE_ID),
  remove: () => application.get('LocalModelService').remove(X_ASR_BUNDLE_ID)
}
