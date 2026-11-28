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
import { hashWithSize } from '@main/utils/file'
import type { MediaAnalysisProgress } from '@shared/ai/mediaAnalysisProgress'
import { TranscriptionInputKind, TranscriptionOutputKind } from '@shared/ai/voice'
import type { FileHandle } from '@shared/data/types/file'
import type { FileInfo } from '@shared/types/file'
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

  /** In-flight `prepare` passes by file, so a send waits for one instead of repeating its local work. */
  private readonly localPasses = new Map<string, InFlightPass<void>>()
  /** In-flight sends by full-analysis key, so concurrent sends (one per model of a turn) pay for vision once. */
  private readonly sharedAnalyses = new Map<string, SharedAnalysis>()

  async analyze(file: FileHandle, signal?: AbortSignal, options: MediaAnalysisOptions = {}): Promise<MediaAnalysis> {
    signal?.throwIfAborted()
    const fileInfo = await resolveFileProcessingFileInfo(file)
    const contentKey = await contentKeyOf(file, fileInfo, signal)
    const pending = this.localPasses.get(contentKey)
    // The waiting send shows the running pass's progress instead of a silent wait.
    if (pending) await follow(pending, signal, options.onProgress)
    return this.analyzeFile(file, fileInfo, contentKey, signal, options, false)
  }

  /**
   * Runs the on-device stages (transcription, frame selection, builtin OCR) ahead of a send, so the
   * send only adds vision and any remote OCR. Failures are left for the send to report.
   */
  async prepare(file: FileHandle, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const fileInfo = await resolveFileProcessingFileInfo(file)
    const contentKey = await contentKeyOf(file, fileInfo, signal)
    const running = this.localPasses.get(contentKey)
    if (running) return running.done
    const listeners = new Set<(progress: MediaAnalysisProgress) => void>()
    const onProgress = (progress: MediaAnalysisProgress) => {
      pass.last = progress
      for (const listener of listeners) listener(progress)
    }
    const pass: InFlightPass<void> = {
      listeners,
      done: this.analyzeFile(file, fileInfo, contentKey, signal, { onProgress }, true).then(
        () => undefined,
        (error: unknown) => {
          if (signal?.aborted) return
          logger.debug('Media pre-analysis ended without a usable result', { error })
        }
      )
    }
    this.localPasses.set(contentKey, pass)
    try {
      await pass.done
    } finally {
      this.localPasses.delete(contentKey)
    }
  }

  private async analyzeFile(
    file: FileHandle,
    fileInfo: FileInfo,
    contentKey: string,
    signal: AbortSignal | undefined,
    options: MediaAnalysisOptions,
    localOnly: boolean
  ): Promise<MediaAnalysis> {
    const resolved = await resolveMediaExecutionConfig(options, signal)
    // A pre-analysis never leaves the device: no vision, and OCR only on a builtin processor.
    const execution = localOnly
      ? { ...resolved, vision: null, ocr: resolved.ocr?.processor.type === 'builtin' ? resolved.ocr : null }
      : resolved
    // A picked file can be replaced with the same size and mtime, so its result follows its bytes.
    const fileKey = file.kind === 'path' ? `${fileKeyOf(file, fileInfo)}:${contentKey}` : fileKeyOf(file, fileInfo)
    const cacheKey = ['media-analysis', fileKey, hashMediaExecutionConfig(execution)].join(':')
    // Re-check after the awaits above so a cache hit cannot mask a cancellation.
    signal?.throwIfAborted()
    const cache = application.get('CacheService')
    const cached = cache.get<unknown>(cacheKey)
    if (isMediaAnalysis(cached)) return cached

    const run = (runSignal: AbortSignal | undefined, onProgress?: (progress: MediaAnalysisProgress) => void) =>
      this.analyzeUncached(file, fileInfo, contentKey, execution, cacheKey, localOnly, runSignal, onProgress)
    if (localOnly) return run(signal, options.onProgress)
    return this.shareAnalysis(cacheKey, run, signal, options.onProgress)
  }

  /** Runs `run` once for every concurrent caller of `cacheKey`; the work is cancelled only when all have aborted. */
  private async shareAnalysis(
    cacheKey: string,
    run: (signal: AbortSignal, onProgress: (progress: MediaAnalysisProgress) => void) => Promise<MediaAnalysis>,
    signal: AbortSignal | undefined,
    onProgress: ((progress: MediaAnalysisProgress) => void) | undefined
  ): Promise<MediaAnalysis> {
    let shared = this.sharedAnalyses.get(cacheKey)
    if (!shared || shared.controller.signal.aborted) {
      const controller = new AbortController()
      const listeners = new Set<(progress: MediaAnalysisProgress) => void>()
      const entry: SharedAnalysis = {
        controller,
        listeners,
        callers: 0,
        done: run(controller.signal, (progress) => {
          entry.last = progress
          for (const listener of listeners) listener(progress)
        }).finally(() => {
          if (this.sharedAnalyses.get(cacheKey) === entry) this.sharedAnalyses.delete(cacheKey)
        })
      }
      this.sharedAnalyses.set(cacheKey, entry)
      shared = entry
    }
    shared.callers += 1
    try {
      return await follow(shared, signal, onProgress)
    } finally {
      // The last caller to give up cancels the work and waits for its cleanup, as an unshared run would.
      if (--shared.callers === 0 && signal?.aborted) {
        shared.controller.abort(signal.reason)
        await shared.done.catch(() => undefined)
      }
    }
  }

  private async analyzeUncached(
    file: FileHandle,
    fileInfo: FileInfo,
    contentKey: string,
    execution: MediaExecutionConfig,
    cacheKey: string,
    localOnly: boolean,
    signal: AbortSignal | undefined,
    onProgress: ((progress: MediaAnalysisProgress) => void) | undefined
  ): Promise<MediaAnalysis> {
    const cache = application.get('CacheService')
    // Stages key by content: a pre-analysis runs on the picked file, the send on its stored copy.
    const stageKey = (stage: string, identity: unknown) =>
      `media-analysis:${stage}:${contentKey}:${hashIdentity({ identity, pipelineVersion: execution.pipelineVersion })}`
    const keys: StageCacheKeys = {
      vision: `${cacheKey}:vision`,
      transcript: stageKey('asr', execution.asr),
      framePlan: stageKey('frames', execution.budget),
      frameText: stageKey('ocr', { ocr: execution.ocr?.identity ?? null, budget: execution.budget })
    }
    const startedAt = Date.now()
    const jobDir = application.getPath('app.temp', `media-analysis-${randomUUID()}`)
    await mkdir(jobDir, { recursive: true })
    try {
      const analysis = await this.runAnalysis(fileInfo.path, fileInfo.ext, jobDir, execution, keys, signal, onProgress)
      logger.info('Media analysis finished', {
        localOnly,
        durationMs: Date.now() - startedAt,
        frames: analysis.visuals?.length ?? 0,
        warnings: analysis.warnings
      })
      // Without an ASR model the transcription warning is a settings state the cache key already carries.
      const retryable = analysis.warnings.some(
        (warning) =>
          RECOVERABLE_ANALYSIS_WARNINGS.has(warning) && (warning !== 'audio_transcription_failed' || execution.asr)
      )
      if (!retryable) cache.set(cacheKey, analysis, CACHE_TTL_MS)
      return analysis
    } finally {
      // A picked file can change during the pass; its results must not stay under the content it had before.
      if (file.kind === 'path') await dropStagesIfContentChanged(fileInfo, contentKey, keys)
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
    keys: StageCacheKeys,
    signal?: AbortSignal,
    onProgress?: (progress: MediaAnalysisProgress) => void
  ): Promise<MediaAnalysis> {
    signal?.throwIfAborted()
    const ffmpeg = this.mediaFfmpeg()
    const probe = await ffmpeg.probe({ filePath, fallbackExt: fallbackExt ?? undefined }, signal)
    // Settle both so neither modality still writes under jobDir once the caller removes it.
    const [audioResult, visualResult] = await Promise.allSettled([
      this.analyzeAudio(filePath, probe, jobDir, execution, keys.transcript, signal, onProgress),
      this.analyzeVisuals(filePath, probe, jobDir, execution, keys, signal, onProgress)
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
    transcriptKey: string,
    signal?: AbortSignal,
    onProgress?: (progress: MediaAnalysisProgress) => void
  ): Promise<{ completed: boolean; segments: MediaAudioSegment[]; warnings: MediaAnalysisWarningCode[] }> {
    if (!probe.hasAudio) return { completed: false, segments: [], warnings: [] }
    if (!execution.asr) return { completed: false, segments: [], warnings: ['audio_transcription_failed'] }

    const cache = application.get('CacheService')
    const transcript = readTranscript(cache.get<unknown>(transcriptKey))
    if (transcript) return { completed: true, ...transcript }

    onProgress?.({ stage: 'transcribing' })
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

      const warnings: MediaAnalysisWarningCode[] = segments.length === 0 ? ['no_speech'] : []
      cache.set(transcriptKey, { segments, warnings }, CACHE_TTL_MS)
      return { completed: true, segments, warnings }
    } catch (error) {
      signal?.throwIfAborted()
      logger.warn('Audio analysis failed', { error: errorMessage(error) })
      return { completed: false, segments, warnings: ['audio_transcription_failed'] }
    }
  }

  private async analyzeVisuals(
    filePath: string,
    probe: ClassifiedMediaProbe,
    jobDir: string,
    execution: MediaExecutionConfig,
    keys: StageCacheKeys,
    signal?: AbortSignal,
    onProgress?: (progress: MediaAnalysisProgress) => void
  ): Promise<{ frames: MediaVisualFrame[]; warnings: MediaAnalysisWarningCode[] }> {
    if (!probe.hasVideo) return { frames: [], warnings: [] }

    try {
      const outputDir = join(jobDir, 'frames')
      await mkdir(outputDir, { recursive: true })
      const cache = application.get('CacheService')
      const plannedMs = cache.get<unknown>(keys.framePlan)
      let timestampsMs: number[]
      if (Array.isArray(plannedMs) && plannedMs.every((value) => typeof value === 'number')) {
        timestampsMs = plannedMs
      } else {
        timestampsMs = await this.planFrames(filePath, probe, execution, signal)
        cache.set(keys.framePlan, timestampsMs, CACHE_TTL_MS)
      }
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
        const ocr = execution.ocr
        // Read text is kept per frame, so a later run never loses it to a flaky system OCR call.
        const read = readFrameText(cache.get<unknown>(keys.frameText))
        const unread = distinctFrames.filter((frame) => !read.has(frame.timestampMs))
        let done = distinctFrames.length - unread.length
        if (unread.length) onProgress?.({ stage: 'reading_frames', done, total: distinctFrames.length })
        await Promise.all(
          unread.map(async (frame) => {
            const text = await ocrFrameWithRetry(frame, ocr, signal)
            if (text !== null) read.set(frame.timestampMs, text)
            onProgress?.({ stage: 'reading_frames', done: ++done, total: distinctFrames.length })
          })
        )
        cache.set(keys.frameText, Object.fromEntries(read), CACHE_TTL_MS)
        for (const frame of distinctFrames) {
          const text = read.get(frame.timestampMs)
          if (text) frames.set(frame.timestampMs, { ...frames.get(frame.timestampMs)!, ocrText: text })
          if (text === undefined) warnings.add('ocr_failed')
        }
      }

      if (execution.vision) {
        // Answered frames are already paid for; a retry caused by another modality must not resend them.
        const answered = readAnsweredFrames(keys.vision)
        try {
          const unanswered = distinctFrames.filter((frame) => !answered.has(frame.timestampMs))
          await summarizeFrames(execution.vision, unanswered, answered, signal, (done) =>
            onProgress?.({
              stage: 'describing_frames',
              done: distinctFrames.length - unanswered.length + done,
              total: distinctFrames.length
            })
          )
        } finally {
          // An overlapping analysis may have stored frames it paid for since this snapshot was read;
          // a description from either run beats a frame the other run's reply skipped.
          for (const [timestampMs, summary] of readAnsweredFrames(keys.vision)) {
            const own = answered.get(timestampMs)
            if (!own) answered.set(timestampMs, summary ?? own ?? null)
          }
          cache.set(keys.vision, Object.fromEntries(answered), CACHE_TTL_MS)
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
    } catch (error) {
      signal?.throwIfAborted()
      logger.warn('Visual analysis failed', { error: errorMessage(error) })
      return { frames: [], warnings: ['visual_analysis_failed'] }
    }
  }

  private async planFrames(
    filePath: string,
    probe: ClassifiedMediaProbe,
    execution: MediaExecutionConfig,
    signal?: AbortSignal
  ): Promise<number[]> {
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
    return planAnalysisFrameTimestamps({
      durationMs: probe.durationMs,
      maxFrames: execution.budget.maxFrames,
      targetIntervalMs: execution.budget.targetIntervalMs,
      sceneChanges
    })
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
  signal?: AbortSignal,
  onBatchStart?: (done: number) => void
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
    onBatchStart?.(index)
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

interface InFlightPass<T> {
  done: Promise<T>
  listeners: Set<(progress: MediaAnalysisProgress) => void>
  last?: MediaAnalysisProgress
}

interface SharedAnalysis extends InFlightPass<MediaAnalysis> {
  controller: AbortController
  callers: number
}

interface StageCacheKeys {
  vision: string
  transcript: string
  framePlan: string
  frameText: string
}

function fileKeyOf(file: FileHandle, fileInfo: FileInfo): string {
  const identity =
    file.kind === 'entry'
      ? `entry:${file.entryId}`
      : `path:${createHash('sha256').update(fileInfo.path).digest('hex').slice(0, 24)}`
  return `${identity}:${fileInfo.modifiedAt}:${fileInfo.size}`
}

/**
 * Full-content digest, so a file and its stored copy share stage results but two files that differ
 * anywhere never do. Cached per file version, so a video in the history is read once, not every turn.
 */
async function contentKeyOf(file: FileHandle, fileInfo: FileInfo, signal?: AbortSignal): Promise<string> {
  const fileKey = fileKeyOf(file, fileInfo)
  const cache = application.get('CacheService')
  // A stored entry is never rewritten, so its digest is reused; a picked file can be replaced in place
  // with the same size and mtime, so it is hashed on every pass.
  const digestKey = file.kind === 'entry' ? `media-analysis:content:${fileKey}` : undefined
  const known = digestKey ? cache.get<unknown>(digestKey) : undefined
  if (typeof known === 'string') return known
  try {
    const { contentHash, size } = await hashWithSize(fileInfo.path, signal)
    // A file rewritten while it was read keeps a per-file key instead of sharing results.
    if (size !== fileInfo.size) return fileKey
    const contentKey = `content:${contentHash}:${size}`
    if (digestKey) cache.set(digestKey, contentKey, CACHE_TTL_MS)
    return contentKey
  } catch {
    signal?.throwIfAborted()
    return fileKey
  }
}

/** Drops the stage results a pass stored under `contentKey` when the picked file no longer has that content. */
async function dropStagesIfContentChanged(fileInfo: FileInfo, contentKey: string, keys: StageCacheKeys): Promise<void> {
  if (!contentKey.startsWith('content:')) return
  const current = await hashWithSize(fileInfo.path).then(
    ({ contentHash, size }) => `content:${contentHash}:${size}`,
    () => null
  )
  if (current === contentKey) return
  const cache = application.get('CacheService')
  for (const key of [keys.transcript, keys.framePlan, keys.frameText]) cache.delete(key)
}

function hashIdentity(identity: unknown): string {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24)
}

/** Waits for an in-flight pass, replaying its latest stage and forwarding later ones to `onProgress`. */
async function follow<T>(
  pass: InFlightPass<T>,
  signal: AbortSignal | undefined,
  onProgress: ((progress: MediaAnalysisProgress) => void) | undefined
): Promise<T> {
  if (onProgress) {
    if (pass.last) onProgress(pass.last)
    pass.listeners.add(onProgress)
  }
  try {
    return await settledUnlessAborted(pass.done, signal)
  } finally {
    if (onProgress) pass.listeners.delete(onProgress)
  }
}

async function settledUnlessAborted<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function readTranscript(
  cached: unknown
): { segments: MediaAudioSegment[]; warnings: MediaAnalysisWarningCode[] } | undefined {
  if (!cached || typeof cached !== 'object') return undefined
  const { segments, warnings } = cached as { segments?: unknown; warnings?: unknown }
  return Array.isArray(segments) && Array.isArray(warnings)
    ? { segments: segments as MediaAudioSegment[], warnings: warnings as MediaAnalysisWarningCode[] }
    : undefined
}

function readFrameText(cached: unknown): Map<number, string> {
  if (!cached || typeof cached !== 'object') return new Map()
  return new Map(
    Object.entries(cached).flatMap(
      ([timestampMs, text]): Array<[number, string]> => (typeof text === 'string' ? [[Number(timestampMs), text]] : [])
    )
  )
}

/** One retry absorbs a transient system OCR error; `null` leaves the frame for the next run. */
async function ocrFrameWithRetry(
  frame: { path: string; timestampMs: number },
  ocr: NonNullable<MediaExecutionConfig['ocr']>,
  signal?: AbortSignal
): Promise<string | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const text = await application
        .get('FileProcessingService')
        .ocrImage({ kind: 'path', path: AbsoluteFilePathSchema.parse(frame.path) }, signal, ocr.processor)
      return text.trim()
    } catch (error) {
      signal?.throwIfAborted()
      logger.warn('Frame OCR failed', { timestampMs: frame.timestampMs, attempt, error: errorMessage(error) })
    }
  }
  return null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
