import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { RecognitionSegment, SpeechDetection } from '../../capabilities/asr/protocol'
import { CPU_LOCAL_INFERENCE_PROFILE } from '../inferenceAcceleration'
import type { AsrInferenceContract } from '../inferenceProcess'
import { loadInferenceEntries } from './inferenceEntryHarness'

/**
 * Audio is written as numbers: 0 is silence and every other number is one word. Like the real library, the
 * recogniser decodes whole chunks with a look-ahead, counts time from the chunk after a reset, and voice detection
 * notices speech late and lets go of it late.
 */
const SHERPA_FAKE = String.raw`
const CHUNK = 15360, LOOK_AHEAD = 8000
const stats = { streams: 0, thresholds: [] }
class OnlineStream {
  constructor() { stats.streams++; this.accepted = 0; this.decoded = 0; this.chunkStart = 0; this.runs = []; this.last = 0 }
  acceptWaveform({ samples }) {
    for (let i = 0; i < samples.length; i++) {
      if (samples[i] !== this.last && samples[i]) this.runs.push({ word: samples[i], at: this.accepted + i })
      this.last = samples[i]
    }
    this.accepted += samples.length
  }
}
class OnlineRecognizer {
  constructor(config) {
    if (config.modelConfig.transducer.encoder === '/broken/encoder.onnx' && !stats.failed) {
      stats.failed = true
      throw new Error('Cannot read model')
    }
  }
  createStream() { return new OnlineStream() }
  isReady(stream) { return stream.accepted - stream.decoded >= CHUNK + LOOK_AHEAD }
  decode(stream) { stream.decoded += CHUNK }
  reset(stream) { stream.runs = stream.runs.filter((run) => run.at >= stream.decoded); stream.chunkStart = stream.decoded }
  getResult(stream) {
    const heard = stream.runs.filter((run) => run.at < stream.decoded)
    return {
      tokens: heard.map((run) => ' w' + run.word),
      timestamps: heard.map((run) => (run.at - stream.chunkStart) / 16000),
      start_time: stream.chunkStart / 16000
    }
  }
}
class Vad {
  constructor(config) { stats.thresholds.push(config.sileroVad.threshold); this.reset() }
  reset() { this.loud = 0; this.quiet = 0; this.detected = false }
  clear() {}
  acceptWaveform(samples) {
    if (samples.some((value) => value)) { this.loud++; this.quiet = 0 } else { this.quiet++; this.loud = 0 }
    if (this.loud >= 8) this.detected = true
    if (this.quiet >= 13) this.detected = false
  }
  isDetected() { return this.detected }
  isEmpty() { return true }
  pop() {}
}
module.exports = { OnlineRecognizer, Vad, stats }
`

const SAMPLE_RATE = 16_000
const CHUNK = 1600
type Metadata = AsrInferenceContract['streams']['recognize']['output']['metadata']
type Input = { settle: true } | { samples: Float32Array; startFrame?: number }

let appPath: string

/** Speaks each word for the given time. Word 0 is silence. */
function speak(...words: [word: number, seconds: number][]): Float32Array {
  const parts = words.map(([word, seconds]) => new Float32Array(Math.round(seconds * SAMPLE_RATE)).fill(word))
  const joined = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

interface Options {
  directory?: string
  signal?: AbortSignal
  detection?: SpeechDetection
  /** Receives everything in the order it was reported. */
  updates?: Metadata[]
}

async function recognize(
  inputs: Input[],
  { directory = '/models', signal = new AbortController().signal, detection, updates }: Options = {}
) {
  const { recognizeStream } = await import('../utilityEntries/inferenceStreamingAsr')
  const segments: (Omit<RecognitionSegment, 'text'> & { text: string; heardSeconds: number })[] = []
  const decoder = new TextDecoder()
  let frames = 0
  const result = await recognizeStream(
    {
      modelPaths: {
        encoder: `${directory}/encoder.onnx`,
        decoder: `${directory}/decoder.onnx`,
        joiner: `${directory}/joiner.onnx`,
        tokens: `${directory}/tokens.txt`,
        voiceActivityDetector: `${directory}/vad.onnx`
      },
      detection
    },
    {
      signal,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      write: async ({ metadata, payload }: AsrInferenceContract['streams']['recognize']['output']) => {
        updates?.push(metadata)
        if (metadata.type !== 'segment') return
        const { type: _, ...segment } = metadata
        const words = JSON.parse(decoder.decode(payload))
        const text = words.map((word: { text: string }) => word.text).join('')
        segments.push({ ...segment, words, text, heardSeconds: frames / SAMPLE_RATE })
      },
      input: {
        async *[Symbol.asyncIterator]() {
          for (const input of inputs) {
            if ('settle' in input) {
              // The process protocol delivers the missing payload as an empty field.
              yield { metadata: { type: 'settle' as const }, payload: undefined }
              continue
            }
            for (let offset = 0; offset < input.samples.length; offset += CHUNK) {
              const part = input.samples.slice(offset, offset + CHUNK)
              const startFrame = input.startFrame ?? frames
              frames += part.length
              yield { metadata: { type: 'audio' as const, startFrame }, payload: new Uint8Array(part.buffer) }
            }
          }
        }
      }
    }
  )
  expect(result).toBeNull()
  return segments
}

const wordNumbers = (segments: { text: string }[]) =>
  segments.flatMap(({ text }) => [...text.matchAll(/w(\d+)/g)].map((match) => Number(match[1])))

beforeEach(async () => {
  appPath = await mkdtemp(path.join(tmpdir(), 'cherry-streaming-asr-'))
  const directory = path.join(appPath, 'node_modules/sherpa-onnx-node')
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node', main: 'index.js' }))
  await writeFile(path.join(directory, 'index.js'), SHERPA_FAKE)
  await loadInferenceEntries({
    appPath,
    artifactPaths: { 'sherpa-onnx': '/runtime/sherpa-onnx.node' },
    runtimeProfile: CPU_LOCAL_INFERENCE_PROFILE
  })
})
afterEach(() => rm(appPath, { recursive: true, force: true }))

describe('streaming recognition', () => {
  it('gives out words while the person is still speaking and settles them after the pause', async () => {
    const segments = await recognize([{ samples: speak([0, 2], [1, 1], [2, 1], [3, 1], [0, 1], [4, 1], [0, 1]) }])

    const [first] = segments
    expect(first).toMatchObject({ index: 0, revision: 1, final: false, text: 'w1' })
    expect(first.heardSeconds).toBeLessThan(5)
    const settled = segments.filter((segment) => segment.final)
    expect(settled.map(({ index, text }) => [index, text])).toEqual([
      [0, 'w1 w2 w3'],
      [1, 'w4']
    ])
    expect(settled[0].heardSeconds).toBeLessThan(6)
    // Each version only adds to the one before it.
    const versions = segments.filter((segment) => segment.index === 0)
    expect(versions.map((segment) => segment.revision)).toEqual(versions.map((_, index) => index + 1))
    for (const [index, version] of versions.entries())
      expect(version.text.startsWith(versions[index - 1]?.text ?? '')).toBe(true)
  })

  it('places every word at its time in the whole stream', async () => {
    const segments = await recognize([
      { samples: speak([0, 3], [1, 1], [2, 1], [0, 4], [3, 1.5], [0, 2], [4, 1], [5, 1], [0, 1]) }
    ])

    const words = segments.filter((segment) => segment.final).flatMap((segment) => segment.words)
    expect(words.map((word) => word.text.trim())).toEqual(['w1', 'w2', 'w3', 'w4', 'w5'])
    for (const [index, start] of [3, 4, 9, 12.5, 13.5].entries()) expect(words[index].start).toBeCloseTo(start, 1)
  })

  it('goes on after five minutes with one native stream', async () => {
    const segments = await recognize([
      { samples: speak([1, 1], [0, 170], [2, 1], [0, 170], [3, 1], [0, 1]) },
      { samples: speak([4, 1], [0, 1]) }
    ])

    expect(wordNumbers(segments.filter((segment) => segment.final))).toEqual([1, 2, 3, 4])
    expect(segments.at(-1)!.words[0].start).toBeCloseTo(344, 1)
    await recognize([{ samples: speak([5, 1], [0, 1]) }])
    const { stats } = createRequire(path.join(appPath, 'index.js'))('sherpa-onnx-node')
    expect(stats.streams).toBe(1)
  })

  it('cuts speech that never pauses without losing or repeating a word', async () => {
    const words = Array.from({ length: 80 }, (_, index): [number, number] => [index + 1, 1])
    const segments = await recognize([{ samples: speak(...words) }])

    const settled = segments.filter((segment) => segment.final)
    expect(settled.length).toBeGreaterThan(2)
    for (const { start, end } of settled) expect(end - start).toBeLessThan(31)
    const numbers = wordNumbers(settled)
    expect([...new Set(numbers)]).toEqual(words.map(([word]) => word))
    // Only the word at a cut is heard on both sides of it.
    expect(numbers.length - words.length).toBeLessThan(settled.length)
  })

  it('ends the open segment on request and keeps counting time', async () => {
    const segments = await recognize([
      { samples: speak([1, 1], [2, 1.03]) },
      { settle: true },
      { samples: speak([0, 1], [3, 1], [0, 1]) }
    ])

    const settled = segments.filter((segment) => segment.final)
    expect(settled.map((segment) => segment.text)).toEqual(['w1 w2', 'w3'])
    expect(settled[0].heardSeconds).toBeCloseTo(2.03, 2)
    expect(settled[1].words[0].start).toBeCloseTo(3.03, 1)
  })

  it('keeps exact time through many short pieces', async () => {
    const pieces = Array.from({ length: 20 }, (): Input[] => [{ samples: speak([0, 0.1]) }, { settle: true }])
    const segments = await recognize([...pieces.flat(), { samples: speak([1, 1], [0, 1]) }])
    expect(segments.at(-1)!.words[0].start).toBeCloseTo(2, 1)
  })

  it('settles speech that is still open when the audio ends', async () => {
    const segments = await recognize([{ samples: speak([1, 1], [2, 0.5]) }])
    expect(segments.at(-1)).toMatchObject({ final: true, text: 'w1 w2' })
  })

  it('writes nothing for silence, but says how far it has listened', async () => {
    const updates: Metadata[] = []
    await expect(recognize([{ samples: speak([0, 5]) }], { updates })).resolves.toEqual([])

    const progress = updates.filter((update) => update.type === 'progress')
    expect(progress).toHaveLength(50)
    expect(progress.some(({ speaking }) => speaking)).toBe(false)
    const heard = progress.map(({ at }) => at)
    for (const [index, at] of heard.entries()) expect(Math.abs(at - (index + 1) / 10)).toBeLessThan(0.033)
  })

  it('says that someone is speaking while it has no words yet', async () => {
    const updates: Metadata[] = []
    await recognize([{ samples: speak([0, 1], [1, 0.8]) }], { updates })
    expect(updates.filter((update) => update.type === 'progress' && update.speaking).length).toBeGreaterThan(3)
  })

  it('answers a request to settle after the last segment before it', async () => {
    const updates: Metadata[] = []
    await recognize([{ samples: speak([1, 1]) }, { settle: true }, { settle: true }], { updates })
    expect(updates.slice(-3)).toMatchObject([
      { type: 'segment', final: true },
      { type: 'settled' },
      { type: 'settled' }
    ])
  })

  it.each([
    [0.5, [2, 3]],
    [1, [1, 2, 3]]
  ])('hears %s seconds from before speech was noticed, and nothing twice', async (lookbackSeconds, heard) => {
    // The first word is too short to be noticed by itself. The detector notices the second one 0.26 s late.
    const samples = speak([0, 3], [1, 0.1], [0, 0.4], [2, 1], [0, 3], [3, 1], [0, 1])
    const settled = (await recognize([{ samples }], { detection: { lookbackSeconds } })).filter(({ final }) => final)
    expect(wordNumbers(settled)).toEqual(heard)
  })

  it('uses the threshold of the caller and the usual one for everybody else', async () => {
    const inputs = [{ samples: speak([1, 1], [0, 1]) }]
    await recognize(inputs, { detection: { threshold: 0.35 } })
    await recognize(inputs, { detection: { threshold: 0.35 } })
    await recognize(inputs)
    await recognize(inputs)
    // Only the latest detector is kept.
    await recognize(inputs, { detection: { threshold: 0.35 } })
    const { stats } = createRequire(path.join(appPath, 'index.js'))('sherpa-onnx-node')
    expect(stats.thresholds).toEqual([0.35, 0.2, 0.35])
  })

  it.each([0, 0.009, 1, NaN])('refuses the threshold %s instead of hearing nothing', async (threshold) => {
    await expect(recognize([{ samples: speak([1, 1]) }], { detection: { threshold } })).rejects.toThrow('threshold')
  })

  it('does not hand words of a failed stream to the next one', async () => {
    const gap = recognize([{ samples: speak([1, 1], [2, 2]) }, { samples: speak([3, 0.1]), startFrame: 1 }])
    await expect(gap).rejects.toThrow('sequence')

    const next = await recognize([{ samples: speak([7, 1], [0, 1]) }])
    expect(wordNumbers(next.filter((segment) => segment.final))).toEqual([7])
  })

  it('stops when the caller has cancelled', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(recognize([{ samples: speak([1, 1]) }], { signal: controller.signal })).rejects.toThrow('cancelled')
  })

  it('rejects samples that are not numbers', async () => {
    await expect(recognize([{ samples: new Float32Array([0, NaN]) }])).rejects.toThrow('Invalid ASR PCM')
  })

  it('can load the model again after a failure', async () => {
    const samples = speak([1, 1], [0, 1])
    await expect(recognize([{ samples }], { directory: '/broken' })).rejects.toMatchObject({
      code: 'ASR_MODEL_LOAD_FAILED'
    })
    expect(wordNumbers(await recognize([{ samples }], { directory: '/broken' }))).toContain(1)
  })
})
