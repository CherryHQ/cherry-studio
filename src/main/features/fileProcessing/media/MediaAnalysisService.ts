import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { application } from '@application'
import { generateText as aiCoreGenerateText, type TranscriptionResult } from '@cherrystudio/ai-core'
import { loggerService } from '@logger'
import { createAiUsagePlugin } from '@main/ai/hooks/billingHook'
import type { MediaAnalysisGaps } from '@main/ai/messages/mediaAnalysisRequestError'
import type { AppProviderSettingsMap } from '@main/ai/types'
import { startTranscription } from '@main/ai/voice/execution'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { resolveFileProcessingFileInfo } from '@main/features/fileProcessing/tasks/jobExecution'
import { TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'
import type { FileHandle } from '@shared/data/types/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import {
  FRAME_SIMILARITY_MAD_THRESHOLD,
  planAnalysisFrameTimestamps,
  SCENE_SAMPLE_FPS,
  SCENE_SCAN_EDGE_PX,
  SCENE_SCORE_THRESHOLD,
  sceneCandidateLimit,
  selectDistinctFrameIndexes
} from './frameSelection'
import { readFrameSignature } from './frameSignature'
import { formatMediaAnalysisCompact, formatMediaAnalysisFull, isMediaAnalysis } from './mediaAnalysisFormat'
import {
  hashMediaExecutionConfig,
  resolveMediaExecutionConfig,
  type MediaAnalysisOptions,
  type MediaExecutionConfig,
  type MediaVisionExecutionConfig,
  type MediaVisionServing
} from './mediaExecutionConfig'
import type { MediaFfmpegService } from './MediaFfmpegService'
import type { ClassifiedMediaProbe } from './probeClassification'
import {
  MEDIA_ANALYSIS_VERSION,
  type MediaAnalysis,
  type MediaAnalysisWarningCode,
  type MediaAudioSegment,
  type MediaVisualFrame
} from './types'

const logger = loggerService.withContext('MediaAnalysisService')
const CACHE_TTL_MS = 30 * 60 * 1000
const MAX_AUDIO_CHUNK_BYTES = 25_000_000
const VISION_BATCH_SIZE = 6
const RECOVERABLE_ANALYSIS_WARNINGS = new Set<MediaAnalysisWarningCode>([
  'audio_transcription_failed',
  'ocr_failed',
  'vision_failed',
  'visual_analysis_failed'
])

export class MediaAnalysisError extends Error {
  constructor(
    readonly code: 'unusable_media_analysis',
    readonly gaps?: MediaAnalysisGaps
  ) {
    super(code)
    this.name = 'MediaAnalysisError'
  }
}

@Injectable('MediaAnalysisService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['FileManager', 'FileProcessingService', 'MediaFfmpegService'])
export class MediaAnalysisService extends BaseService {
  async probe(file: FileHandle, signal?: AbortSignal): Promise<ClassifiedMediaProbe> {
    signal?.throwIfAborted()
    const fileInfo = await resolveFileProcessingFileInfo(file)
    return this.mediaFfmpeg().probe({ filePath: fileInfo.path, fallbackExt: fileInfo.ext ?? undefined }, signal)
  }

  async analyze(file: FileHandle, signal?: AbortSignal, options?: MediaAnalysisOptions): Promise<MediaAnalysis> {
    signal?.throwIfAborted()
    const execution = await resolveMediaExecutionConfig(options, signal)
    const fileInfo = await resolveFileProcessingFileInfo(file)
    const fileIdentity =
      file.kind === 'entry'
        ? `entry:${file.entryId}`
        : `path:${createHash('sha256').update(fileInfo.path).digest('hex').slice(0, 24)}`
    const cacheKey = [
      'media-analysis',
      fileIdentity,
      fileInfo.modifiedAt,
      fileInfo.size,
      hashMediaExecutionConfig(execution)
    ].join(':')
    // Re-check after the awaits above so a cache hit cannot mask a cancellation.
    signal?.throwIfAborted()
    const cache = application.get('CacheService')
    const cached = cache.get<unknown>(cacheKey)
    if (isMediaAnalysis(cached)) return cached

    const jobDir = application.getPath('app.temp', `media-analysis-${randomUUID()}`)
    await mkdir(jobDir, { recursive: true })
    try {
      const analysis = await this.runAnalysis(
        fileInfo.path,
        fileInfo.ext,
        jobDir,
        execution,
        `${cacheKey}:vision`,
        signal
      )
      // Without an ASR model the transcription warning is a settings state the cache key already carries.
      const retryable = analysis.warnings.some(
        (warning) =>
          RECOVERABLE_ANALYSIS_WARNINGS.has(warning) && (warning !== 'audio_transcription_failed' || execution.asr)
      )
      if (!retryable) cache.set(cacheKey, analysis, CACHE_TTL_MS)
      return analysis
    } finally {
      await rm(jobDir, { recursive: true, force: true }).catch(() => {
        logger.warn('Failed to remove media analysis job directory')
      })
      signal?.throwIfAborted()
    }
  }

  async analyzeToCompactText(file: FileHandle, signal?: AbortSignal, options?: MediaAnalysisOptions): Promise<string> {
    return formatMediaAnalysisCompact(await this.analyze(file, signal, options))
  }

  async analyzeToFullText(file: FileHandle, signal?: AbortSignal, options?: MediaAnalysisOptions): Promise<string> {
    return formatMediaAnalysisFull(await this.analyze(file, signal, options))
  }

  private async runAnalysis(
    filePath: string,
    fallbackExt: string | null,
    jobDir: string,
    execution: MediaExecutionConfig,
    visionCacheKey: string,
    signal?: AbortSignal
  ): Promise<MediaAnalysis> {
    signal?.throwIfAborted()
    const ffmpeg = this.mediaFfmpeg()
    const probe = await ffmpeg.probe({ filePath, fallbackExt: fallbackExt ?? undefined }, signal)
    // Settle both so neither modality still writes under jobDir once the caller removes it.
    const [audioResult, visualResult] = await Promise.allSettled([
      this.analyzeAudio(filePath, probe, jobDir, execution, signal),
      this.analyzeVisuals(filePath, probe, jobDir, execution, visionCacheKey, signal)
    ])
    if (audioResult.status === 'rejected') throw audioResult.reason
    if (visualResult.status === 'rejected') throw visualResult.reason
    const audio = audioResult.value
    const visual = visualResult.value
    signal?.throwIfAborted()

    const warnings = [...new Set([...audio.warnings, ...visual.warnings])]
    const analysis: MediaAnalysis = {
      version: MEDIA_ANALYSIS_VERSION,
      source: {
        mime: probe.mime,
        durationMs: probe.durationMs,
        hasAudio: probe.hasAudio,
        hasVideo: probe.hasVideo
      },
      ...(audio.completed || audio.segments.length > 0 ? { audio: { segments: audio.segments } } : {}),
      ...(visual.frames.length > 0 ? { visuals: visual.frames } : {}),
      warnings
    }

    const hasSpeech = audio.segments.some((segment) => segment.text.trim())
    const hasVisualContent = visual.frames.some((frame) => frame.summary?.trim() || frame.ocrText?.trim())
    const successfulSilence = audio.completed && probe.hasAudio && !hasSpeech
    if (!hasSpeech && !hasVisualContent && !successfulSilence) {
      throw new MediaAnalysisError('unusable_media_analysis', {
        vision: probe.hasVideo && !execution.vision,
        speech: probe.hasAudio && !audio.completed
      })
    }
    return analysis
  }

  private async analyzeAudio(
    filePath: string,
    probe: ClassifiedMediaProbe,
    jobDir: string,
    execution: MediaExecutionConfig,
    signal?: AbortSignal
  ): Promise<{ completed: boolean; segments: MediaAudioSegment[]; warnings: MediaAnalysisWarningCode[] }> {
    if (!probe.hasAudio) return { completed: false, segments: [], warnings: [] }
    if (!execution.asr) return { completed: false, segments: [], warnings: ['audio_transcription_failed'] }

    const segments: MediaAudioSegment[] = []
    try {
      const outputDir = join(jobDir, 'audio')
      await mkdir(outputDir, { recursive: true })
      const extracted = await this.mediaFfmpeg().extractAudio(
        { filePath, outputDir, maxChunkBytes: MAX_AUDIO_CHUNK_BYTES },
        signal
      )
      // Extraction re-probes the streams, so its own offset matches the track it actually mapped.
      const audioStartMs = extracted.audioStartMs ?? probe.audioStartMs

      for (const chunk of extracted.chunks) {
        signal?.throwIfAborted()
        const bytes = new Uint8Array(await readFile(chunk.path))
        const transcription = startTranscription(
          {
            modelId: execution.asr.modelId,
            input: { kind: TranscriptionInputKind.Audio, audio: bytes },
            output: TranscriptionOutputKind.Final,
            options: { ...(execution.asr.language && { language: execution.asr.language }) }
          },
          signal
        )
        let result: TranscriptionResult | undefined
        try {
          result = await transcription.completed
        } catch (error) {
          signal?.throwIfAborted()
          if (!(error instanceof VoiceRuntimeError && error.reason === 'no_speech')) throw error
        } finally {
          await transcription.closed
        }
        if (!result) continue
        if (result.segments.length > 0) {
          for (const segment of result.segments) {
            const text = segment.text.trim()
            if (!text) continue
            segments.push({
              startMs: sourceAudioMs(audioStartMs, chunk.startMs, segment.startSecond),
              endMs: sourceAudioMs(audioStartMs, chunk.startMs, segment.endSecond),
              text
            })
          }
        } else if (result.text.trim()) {
          segments.push({
            startMs: sourceAudioMs(audioStartMs, chunk.startMs),
            endMs: sourceAudioMs(audioStartMs, chunk.endMs),
            text: result.text.trim()
          })
        }
      }

      return { completed: true, segments, warnings: segments.length === 0 ? ['no_speech'] : [] }
    } catch {
      signal?.throwIfAborted()
      logger.warn('Audio analysis failed')
      return { completed: false, segments, warnings: ['audio_transcription_failed'] }
    }
  }

  private async analyzeVisuals(
    filePath: string,
    probe: ClassifiedMediaProbe,
    jobDir: string,
    execution: MediaExecutionConfig,
    visionCacheKey: string,
    signal?: AbortSignal
  ): Promise<{ frames: MediaVisualFrame[]; warnings: MediaAnalysisWarningCode[] }> {
    if (!probe.hasVideo) return { frames: [], warnings: [] }

    try {
      const outputDir = join(jobDir, 'frames')
      await mkdir(outputDir, { recursive: true })
      let sceneChanges: Array<{ timestampMs: number; score: number }> = []
      if (probe.durationMs > 0) {
        try {
          const detected = await this.mediaFfmpeg().detectSceneChanges(
            {
              filePath,
              durationMs: probe.durationMs,
              sampleFps: SCENE_SAMPLE_FPS,
              scoreThreshold: SCENE_SCORE_THRESHOLD,
              scanEdgePx: SCENE_SCAN_EDGE_PX,
              maxCandidates: sceneCandidateLimit(execution.budget.maxFrames)
            },
            signal
          )
          sceneChanges = detected.changes
        } catch {
          signal?.throwIfAborted()
          logger.warn('Scene detection failed; continuing with uniform frames')
        }
      }
      const timestampsMs = planAnalysisFrameTimestamps({
        durationMs: probe.durationMs,
        maxFrames: execution.budget.maxFrames,
        targetIntervalMs: execution.budget.targetIntervalMs,
        sceneChanges
      })
      const extracted = await this.mediaFfmpeg().extractFrames(
        {
          filePath,
          outputDir,
          timestampsMs,
          maxEdgePx: execution.budget.maxEdgePx,
          jpegQuality: execution.budget.jpegQuality
        },
        signal
      )
      const signatures = await Promise.all(extracted.frames.map((frame) => readFrameSignature(frame.path)))
      signal?.throwIfAborted()
      const distinctFrames = selectDistinctFrameIndexes(signatures, FRAME_SIMILARITY_MAD_THRESHOLD).flatMap((index) => {
        const frame = extracted.frames[index]
        return frame ? [frame] : []
      })
      const frames = new Map<number, MediaVisualFrame>(
        distinctFrames.map((frame) => [frame.timestampMs, { timestampMs: frame.timestampMs }])
      )
      const warnings = new Set<MediaAnalysisWarningCode>()

      if (execution.ocr) {
        await Promise.all(
          distinctFrames.map(async (frame) => {
            try {
              const text = (
                await application
                  .get('FileProcessingService')
                  .ocrImage(
                    { kind: 'path', path: AbsoluteFilePathSchema.parse(frame.path) },
                    signal,
                    execution.ocr!.processor
                  )
              ).trim()
              if (text) frames.set(frame.timestampMs, { ...frames.get(frame.timestampMs)!, ocrText: text })
            } catch {
              signal?.throwIfAborted()
              warnings.add('ocr_failed')
            }
          })
        )
      }

      if (execution.vision) {
        // Answered frames are already paid for; a retry caused by another modality must not resend them.
        const answered = readAnsweredFrames(visionCacheKey)
        try {
          const unanswered = distinctFrames.filter((frame) => !answered.has(frame.timestampMs))
          await summarizeFrames(execution.vision, unanswered, answered, signal)
        } finally {
          // An overlapping analysis may have stored frames it paid for since this snapshot was read;
          // a description from either run beats a frame the other run's reply skipped.
          for (const [timestampMs, summary] of readAnsweredFrames(visionCacheKey)) {
            const own = answered.get(timestampMs)
            if (!own) answered.set(timestampMs, summary ?? own ?? null)
          }
          application.get('CacheService').set(visionCacheKey, Object.fromEntries(answered), CACHE_TTL_MS)
        }
        for (const frame of distinctFrames) {
          const summary = answered.get(frame.timestampMs)
          if (summary) frames.set(frame.timestampMs, { ...frames.get(frame.timestampMs)!, summary })
        }
        if (distinctFrames.some((frame) => !answered.has(frame.timestampMs))) warnings.add('vision_failed')
        // A skipped frame is never resent, so its gap is reported without making the analysis retryable.
        else if (distinctFrames.some((frame) => !answered.get(frame.timestampMs))) warnings.add('vision_incomplete')
      } else {
        warnings.add('vision_model_unavailable')
      }

      const ordered = [...frames.values()].sort((left, right) => left.timestampMs - right.timestampMs)
      if (!ordered.some((frame) => frame.summary?.trim() || frame.ocrText?.trim())) warnings.add('no_visual_content')
      return { frames: ordered, warnings: [...warnings] }
    } catch {
      signal?.throwIfAborted()
      logger.warn('Visual analysis failed')
      return { frames: [], warnings: ['visual_analysis_failed'] }
    }
  }

  // Declared @DependsOn: this service is excluded when MediaFfmpegService is.
  private mediaFfmpeg(): MediaFfmpegService {
    return application.getOptional('MediaFfmpegService') as MediaFfmpegService
  }
}

function readAnsweredFrames(key: string): Map<number, string | null> {
  const cached = application.get('CacheService').get<unknown>(key)
  if (!cached || typeof cached !== 'object') return new Map()
  return new Map(
    Object.entries(cached).flatMap(
      ([timestampMs, summary]): Array<[number, string | null]> =>
        typeof summary === 'string' || summary === null ? [[Number(timestampMs), summary]] : []
    )
  )
}

/** Records every frame of an understood batch in `answered`; a failed or unparseable batch leaves its frames for a retry. */
async function summarizeFrames(
  vision: MediaVisionExecutionConfig,
  frames: Array<{ path: string; timestampMs: number }>,
  answered: Map<number, string | null>,
  signal?: AbortSignal
): Promise<void> {
  if (frames.length === 0) return
  let serving: MediaVisionServing
  try {
    serving = await vision.resolveServing()
  } catch {
    signal?.throwIfAborted()
    logger.warn('Failed to resolve the vision model credential')
    return
  }
  for (let index = 0; index < frames.length; index += VISION_BATCH_SIZE) {
    signal?.throwIfAborted()
    const batch = frames.slice(index, index + VISION_BATCH_SIZE)
    try {
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; image: Buffer; mediaType: 'image/jpeg' }> =
        [
          {
            type: 'text',
            text: 'Describe each video frame briefly. Reply with one line per frame as FRAME_<timestamp>: summary. Do not transcribe speech.'
          }
        ]
      for (const frame of batch) {
        content.push({ type: 'text', text: `FRAME_${frame.timestampMs}` })
        content.push({ type: 'image', image: await readFile(frame.path), mediaType: 'image/jpeg' })
      }
      const result = await aiCoreGenerateText<AppProviderSettingsMap>(
        serving.sdkConfig.providerId,
        serving.sdkConfig.providerSettings,
        {
          model: serving.sdkConfig.modelId,
          abortSignal: signal,
          messages: [{ role: 'user', content }]
        },
        [createAiUsagePlugin(serving.usage)]
      )
      assignSummaries(batch, result.text, answered)
    } catch {
      signal?.throwIfAborted()
    }
  }
}

function sourceAudioMs(audioStartMs: number | undefined, chunkMs: number, segmentSeconds = 0): number {
  return Math.max(0, audioStartMs ?? 0) + chunkMs + Math.round(segmentSeconds * 1000)
}

function assignSummaries(
  batch: Array<{ timestampMs: number }>,
  text: string,
  answered: Map<number, string | null>
): void {
  const parsed = new Map<number, string>()
  for (const line of text.split('\n')) {
    const match = /^[\s>#-]*([*_]*)\s*FRAME_(\d+)[\s*_]*:[\s*_]*(.+?)\s*$/i.exec(line)
    if (!match) continue
    // Only label markup is dropped: emphasis opened before the label may close the line, the rest stays verbatim.
    const [, emphasis, timestampMs, text] = match
    const summary = emphasis && text.endsWith(emphasis) ? text.slice(0, -emphasis.length).trimEnd() : text
    if (/[\p{L}\p{N}]/u.test(summary)) parsed.set(Number(timestampMs), summary)
  }
  // A reply that names none of its frames was not understood; leave them for a retry.
  if (!batch.some((frame) => parsed.has(frame.timestampMs))) return
  // A paid reply that skips a frame still answers it; asking again would bill the same frame.
  for (const frame of batch) answered.set(frame.timestampMs, parsed.get(frame.timestampMs) ?? null)
}
