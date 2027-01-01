import type { RecognitionSegment, StreamingAsrModelPaths } from '@main/ai/localModel/capabilities/asr/protocol'
import { wordsFromTokens } from '@main/ai/localModel/capabilities/asr/recognizedText'
import type { UtilityProcessStreamHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import type { AsrInferenceContract } from '../inferenceProcess'
import { cacheResource, forgetResource, getSherpa } from './inferenceRuntime'

const SAMPLE_RATE = 16_000
const VAD_WINDOW_SIZE = 512
const MAX_CHUNK_BYTES = 6400
/** Lower than usual, because voices far from the microphone are missed otherwise. */
const VAD_THRESHOLD = 0.2
const LOOKBACK_SECONDS = 0.5
/** After this, voice detection ends the stretch at the next short pause. After twice as long it is cut anywhere. */
const MAX_STRETCH_SECONDS = 15
/** The model looks ahead and needs silence after speech to give out its last words. */
const TRAILING_SILENCE = new Float32Array(2.2 * SAMPLE_RATE)

interface Engine {
  recognizer: any
  /** Reused for every stretch: only the garbage collector frees native streams, and it cannot see their memory. */
  stream: any
  /** Seconds of audio the native stream has taken since it was created. */
  accepted: number
  /** The binding cannot free models. They go with the process. */
  dispose?: undefined
}

const loadError = (cause: unknown) =>
  Object.assign(new Error('ASR model initialization failed', { cause }), { code: 'ASR_MODEL_LOAD_FAILED' })

function loadEngine(paths: StreamingAsrModelPaths): Promise<Engine> {
  return cacheResource<Engine>(`streaming-asr|${JSON.stringify(paths)}`, async () => {
    try {
      const { OnlineRecognizer } = getSherpa()
      const recognizer = new OnlineRecognizer({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner },
          tokens: paths.tokens,
          numThreads: 2,
          provider: 'cpu',
          debug: 0
        },
        decodingMethod: 'greedy_search',
        enableEndpoint: 0
      })
      return { recognizer, stream: recognizer.createStream(), accepted: 0 }
    } catch (cause) {
      throw loadError(cause)
    }
  })
}

let detectorKey: string | undefined

/** Keeps one detector. Its threshold cannot be changed later, so another one replaces it. */
function loadDetector(model: string, threshold: number): Promise<any> {
  // The native library takes other values without an error and then hears nothing.
  if (!(threshold >= 0.01 && threshold < 1)) throw new RangeError('The threshold has to be from 0.01 to below 1')
  const key = `streaming-asr-detector|${threshold}|${model}`
  if (detectorKey && detectorKey !== key) forgetResource(detectorKey)
  detectorKey = key
  return cacheResource(key, async () => {
    try {
      const { Vad } = getSherpa()
      return new Vad(
        {
          sileroVad: {
            model,
            threshold,
            minSilenceDuration: 0.4,
            minSpeechDuration: 0.25,
            maxSpeechDuration: MAX_STRETCH_SECONDS,
            windowSize: VAD_WINDOW_SIZE
          },
          sampleRate: SAMPLE_RATE,
          numThreads: 1,
          provider: 'cpu',
          debug: 0
        },
        60
      )
    } catch (cause) {
      throw loadError(cause)
    }
  })
}

/** Turns one stream of audio into segments. Memory does not depend on how long the stream is. */
class LiveRecognition {
  /** Samples taken from the caller, and the part of them that does not fill a window yet. */
  private taken = 0
  private rest = new Float32Array(0)
  /** Samples given to voice detection. */
  private consumed = 0
  private readonly lookbackWindows: number
  private lookback: Float32Array[] = []
  private stretch?: { start: number; acceptedBefore: number }
  private index = 0
  private latest?: RecognitionSegment

  constructor(
    private readonly engine: Engine,
    private readonly detector: any,
    lookbackSeconds: number
  ) {
    this.lookbackWindows = Math.ceil((lookbackSeconds * SAMPLE_RATE) / VAD_WINDOW_SIZE)
    this.forgetSound()
  }

  /** Seconds of the stream that were listened to. */
  get now(): number {
    return this.consumed / SAMPLE_RATE
  }

  get speaking(): boolean {
    return this.stretch !== undefined
  }

  push(samples: Float32Array): RecognitionSegment[] {
    this.taken += samples.length
    const joined = new Float32Array(this.rest.length + samples.length)
    joined.set(this.rest)
    joined.set(samples, this.rest.length)
    const segments: RecognitionSegment[] = []
    let offset = 0
    for (; offset + VAD_WINDOW_SIZE <= joined.length; offset += VAD_WINDOW_SIZE) {
      const segment = this.pushWindow(joined.slice(offset, offset + VAD_WINDOW_SIZE))
      if (segment) segments.push(segment)
    }
    this.rest = joined.slice(offset)
    return segments
  }

  /** Ends the open segment. Audio that follows need not continue what came before. */
  settle(): RecognitionSegment[] {
    const { taken } = this
    const segments = this.rest.length ? this.push(new Float32Array(VAD_WINDOW_SIZE - this.rest.length)) : []
    if (this.stretch) {
      const segment = this.close()
      if (segment) segments.push(segment)
    }
    // The padding above is not part of the caller's audio and must not shift later times.
    this.taken = this.consumed = taken
    this.forgetSound()
    return segments
  }

  /** Leaves the native stream ready for the next caller, also after an error. */
  release(): void {
    if (this.stretch) this.engine.recognizer.reset(this.engine.stream)
  }

  private forgetSound(): void {
    this.detector.reset()
    this.detector.clear()
    this.lookback = []
  }

  private pushWindow(window: Float32Array): RecognitionSegment | undefined {
    const { detector } = this
    const { recognizer, stream } = this.engine
    this.consumed += window.length
    detector.acceptWaveform(window)
    while (!detector.isEmpty()) detector.pop()
    const speaking = detector.isDetected()
    if (!this.stretch) {
      if (!speaking) {
        this.lookback.push(window)
        if (this.lookback.length > this.lookbackWindows) this.lookback.shift()
        return undefined
      }
      const held = (this.lookback.length + 1) * VAD_WINDOW_SIZE
      this.stretch = { start: (this.consumed - held) / SAMPLE_RATE, acceptedBefore: this.engine.accepted }
      for (const part of this.lookback) this.accept(part)
      this.lookback = []
    }
    this.accept(window)
    if (!speaking || this.now - this.stretch.start > 2 * MAX_STRETCH_SECONDS) return this.close()
    if (!recognizer.isReady(stream)) return undefined
    return this.read(false)
  }

  private accept(samples: Float32Array): void {
    this.engine.accepted += samples.length / SAMPLE_RATE
    this.engine.stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE })
  }

  private close(): RecognitionSegment | undefined {
    this.accept(TRAILING_SILENCE)
    const segment = this.read(true)
    this.engine.recognizer.reset(this.engine.stream)
    this.stretch = undefined
    this.latest = undefined
    if (segment) this.index += 1
    return segment
  }

  private read(final: boolean): RecognitionSegment | undefined {
    const { recognizer, stream } = this.engine
    const { start, acceptedBefore } = this.stretch!
    while (recognizer.isReady(stream)) recognizer.decode(stream)
    const { tokens, timestamps, start_time: chunkStart } = recognizer.getResult(stream)
    // After a reset, times count from the last decoded chunk, which can end before this stretch begins.
    const offset = start + chunkStart - acceptedBefore
    const words = wordsFromTokens(
      tokens,
      timestamps.map((time: number) => Math.max(start, time + offset))
    )
    const text = words.map((word) => word.text).join('')
    if (final ? !text && !this.latest : text === (this.latest?.text ?? '')) return undefined
    const revision = (this.latest?.revision ?? 0) + 1
    this.latest = { index: this.index, revision, text, words, start: words[0]?.start ?? start, end: this.now, final }
    return this.latest
  }
}

function readSamples(payload?: Uint8Array): Float32Array {
  if (!payload?.byteLength || payload.byteLength % 4 || payload.byteLength > MAX_CHUNK_BYTES)
    throw new Error('Invalid ASR PCM sequence')
  const samples = new Float32Array(payload.slice().buffer)
  if (!samples.every(Number.isFinite)) throw new Error('Invalid ASR PCM')
  return samples
}

export const recognizeStream: UtilityProcessStreamHandlers<AsrInferenceContract>['recognize'] = async (
  { modelPaths, detection: { threshold = VAD_THRESHOLD, lookbackSeconds = LOOKBACK_SECONDS } = {} },
  { input, signal, write }
) => {
  const [engine, detector] = await Promise.all([
    loadEngine(modelPaths),
    loadDetector(modelPaths.voiceActivityDetector, threshold)
  ])
  signal.throwIfAborted()
  const recognition = new LiveRecognition(engine, detector, lookbackSeconds)
  const encoder = new TextEncoder()
  const publish = async (segments: RecognitionSegment[]) => {
    for (const { index, revision, start, end, final, words } of segments) {
      signal.throwIfAborted()
      await write({
        metadata: { type: 'segment', index, revision, start, end, final },
        payload: encoder.encode(JSON.stringify(words))
      })
    }
  }
  try {
    await write({ metadata: { type: 'ready' } })
    let frames = 0
    for await (const { metadata, payload } of input) {
      signal.throwIfAborted()
      if (metadata.type === 'settle') {
        await publish(recognition.settle())
        await write({ metadata: { type: 'settled' } })
        continue
      }
      if (metadata.startFrame !== frames) throw new Error('Invalid ASR PCM sequence')
      const samples = readSamples(payload)
      frames += samples.length
      const segments = recognition.push(samples)
      await publish(segments)
      if (!segments.length)
        await write({ metadata: { type: 'progress', at: recognition.now, speaking: recognition.speaking } })
    }
    await publish(recognition.settle())
    return null
  } finally {
    recognition.release()
  }
}
