import path from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { SileroVad } from '../SileroVad'
import {
  createVoiceActivityDetector,
  type VoiceActivityDetector,
  type VoiceActivityDetectorOptions,
  type VoiceActivityEvent
} from '../VoiceActivityDetector'

const RATE = 16_000
const WINDOW_MS = 32
const VOWELS = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [570, 840, 2410],
  [530, 1840, 2480]
]

/** A pulse train through three formant resonators, close enough to speech for the real model. */
function voice(ms: number): Float32Array {
  const samples = new Float32Array((ms * RATE) / 1000)
  const memory = VOWELS[0].map(() => [0, 0])
  let phase = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const time = i / RATE
    phase += (120 + 15 * Math.sin(6 * Math.PI * time)) / RATE
    let value = phase >= 1 ? 1 : 0
    phase %= 1
    VOWELS[Math.floor(time / 0.16) % VOWELS.length].forEach((formant, k) => {
      const [previous, older] = memory[k]
      const radius = Math.exp((-Math.PI * (60 + 30 * k)) / RATE)
      value =
        (1 - radius) * value +
        2 * radius * Math.cos((2 * Math.PI * formant) / RATE) * previous -
        radius * radius * older
      memory[k] = [value, previous]
    })
    samples[i] = value * (0.55 - 0.45 * Math.cos((2 * Math.PI * time) / 0.16))
    peak = Math.max(peak, Math.abs(samples[i]))
  }
  return samples.map((value) => (value / peak) * 0.3)
}

const silence = (ms: number) => new Float32Array((ms * RATE) / 1000)

function hiss(ms: number): Float32Array {
  let seed = 1
  return silence(ms).map(() => {
    seed = (seed * 48271) % 2147483647
    return (seed / 2147483647 - 0.5) * 0.2
  })
}

function join(...parts: Float32Array[]): Float32Array {
  const joined = new Float32Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

function push(detector: VoiceActivityDetector, samples: Float32Array, startFrame = 0, size = 1600): number {
  for (let offset = 0; offset < samples.length; offset += size)
    detector.push({ startFrame: startFrame + offset, samples: samples.slice(offset, offset + size) })
  return startFrame + samples.length
}

async function detect(options: Partial<VoiceActivityDetectorOptions> = {}) {
  const events: VoiceActivityEvent[] = []
  const detector = await createVoiceActivityDetector({ onEvent: (event) => events.push(event), ...options })
  return { detector, events }
}

/** Compares event times to within two analysis windows. */
function expectEvents(events: VoiceActivityEvent[], expected: [VoiceActivityEvent['type'], number][]) {
  expect(events.map(({ type }) => type)).toEqual(expected.map(([type]) => type))
  events.forEach(({ atMs }, i) => expect(Math.abs(atMs - expected[i][1])).toBeLessThanOrEqual(2 * WINDOW_MS))
}

describe('voice activity detector', () => {
  beforeEach(() => {
    vi.mocked(application.getPath).mockReturnValue(
      path.resolve('resources/voice/silero-vad/silero_vad_16k.safetensors')
    )
  })

  it('matches the official ONNX model', async () => {
    const { detector } = await detect()
    const audio = join(silence(320), voice(960), hiss(320))
    const probabilities: number[] = []
    for (let frame = 0; frame < audio.length; frame += 512) {
      detector.push({ startFrame: frame, samples: audio.slice(frame, frame + 512) })
      if ((frame / 512) % 5 === 4) probabilities.push(detector.reading.probability)
    }
    const official = [0.01741, 0.0331, 0.97468, 0.98688, 0.96119, 0.97211, 0.99191, 0.99053, 0.39539, 0.46992]
    expect(probabilities).toHaveLength(official.length)
    probabilities.forEach((probability, i) => expect(probability).toBeCloseTo(official[i], 3))
  })

  it('reports when the voice began and stopped, not when that was confirmed', async () => {
    const { detector, events } = await detect()
    push(detector, join(silence(1000), voice(2000), silence(1000)))
    expectEvents(events, [
      ['speech-started', 1000],
      ['speech-ended', 3000]
    ])
  })

  it('exposes speaking, silence and level for a live meter', async () => {
    const { detector } = await detect({ minSilenceMs: 1000 })
    let frame = push(detector, silence(480))
    expect(detector.reading).toMatchObject({ speaking: false, silenceMs: 480, levelDb: -100 })
    frame = push(detector, voice(1040), frame)
    expect(detector.reading).toMatchObject({ speaking: true, silenceMs: 0 })
    expect(detector.reading.probability).toBeGreaterThan(0.5)
    expect(detector.reading.levelDb).toBeGreaterThan(-40)
    push(detector, silence(800), frame)
    expect(detector.reading.speaking).toBe(true)
    expect(Math.abs(detector.reading.silenceMs - 800)).toBeLessThanOrEqual(2 * WINDOW_MS)
  })

  it('ignores loud noise and sounds shorter than the minimum speech', async () => {
    const { detector, events } = await detect({ minSpeechMs: 600 })
    push(detector, join(hiss(3000), silence(500), voice(400), silence(1000)))
    expect(events).toEqual([])
  })

  it('ends speech only after the minimum silence', async () => {
    const audio = join(voice(1000), silence(600), voice(1000), silence(1500))
    const patient = await detect({ minSilenceMs: 1000 })
    push(patient.detector, audio)
    expectEvents(patient.events, [
      ['speech-started', 0],
      ['speech-ended', 2600]
    ])
    const eager = await detect({ minSilenceMs: 300 })
    push(eager.detector, audio)
    expect(eager.events.filter(({ type }) => type === 'speech-ended')).toHaveLength(2)
  })

  it('applies the threshold', async () => {
    const audio = join(silence(500), voice(1000))
    const strict = await detect({ threshold: 0.999 })
    push(strict.detector, audio)
    expect(strict.events).toEqual([])
    const lenient = await detect({ threshold: 0.2 })
    push(lenient.detector, audio)
    expect(lenient.events).toHaveLength(1)
  })

  it.each([
    ['0.15 below the start threshold by default', { threshold: 0.5 }, 0.36, 0.34],
    ['never below 0.01 by default', { threshold: 0.1 }, 0.011, 0.009],
    ['at a start threshold below 0.01', { threshold: 0.005 }, 0.006, 0.004],
    ['at its own threshold', { threshold: 0.2, endThreshold: 0.1 }, 0.11, 0.09],
    ['at the start threshold', { threshold: 0.2, endThreshold: 0.2 }, 0.21, 0.19]
  ])('ends speech %s', async (_rule, options, open, closed) => {
    const probability = vi.spyOn(SileroVad.prototype, 'process').mockReturnValue(0.9)
    try {
      const { detector, events } = await detect(options)
      let frame = push(detector, silence(1000))
      probability.mockReturnValue(open)
      frame = push(detector, silence(1000), frame)
      expect(detector.reading).toMatchObject({ speaking: true, silenceMs: 0 })
      probability.mockReturnValue(closed)
      push(detector, silence(1000), frame)
      expectEvents(events, [
        ['speech-started', 0],
        ['speech-ended', 2000]
      ])
    } finally {
      probability.mockRestore()
    }
  })

  it('gives the same result for any chunk size', async () => {
    const audio = join(silence(300), voice(1000), silence(1000))
    const whole = await detect()
    push(whole.detector, audio, 0, audio.length)
    expect(whole.events).toHaveLength(2)
    for (const size of [7, 512, 1600]) {
      const chunked = await detect()
      push(chunked.detector, audio, 0, size)
      expect(chunked.events).toEqual(whole.events)
      expect(chunked.detector.reading).toEqual(whole.detector.reading)
    }
  })

  it('ends speech on pause, ignores audio while paused and resumes as if new', async () => {
    const { detector, events } = await detect()
    let frame = push(detector, voice(1000))
    detector.pause()
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1000]
    ])
    expect(detector.reading).toMatchObject({ speaking: false, probability: 0 })
    frame = push(detector, voice(1000), frame)
    expect(events).toHaveLength(2)

    detector.resume()
    const audio = join(silence(500), voice(1000), silence(1000))
    push(detector, audio, frame)
    const fresh = await detect()
    push(fresh.detector, audio, frame)
    expect(events.slice(2)).toEqual(fresh.events)
    expect(fresh.events).toHaveLength(2)
    expect(detector.reading).toEqual(fresh.detector.reading)
  })

  it('can be paused from its own event', async () => {
    const { detector, events } = await detect({
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'speech-started') detector.pause()
      }
    })
    push(detector, voice(2000), 0, 2000 * 16)
    expect(events.map(({ type }) => type)).toEqual(['speech-started', 'speech-ended'])
  })

  it('treats a jump in frame numbers as an interruption', async () => {
    const { detector, events } = await detect()
    push(detector, voice(1000))
    const tenHours = 10 * 3600 * 1000
    push(detector, join(voice(1000), silence(1000)), tenHours * 16)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1000],
      ['speech-started', tenHours],
      ['speech-ended', tenHours + 1000]
    ])
  })

  it('rejects invalid samples without losing its state', async () => {
    const { detector, events } = await detect()
    const frame = push(detector, voice(1000))
    expect(() => detector.push({ startFrame: frame, samples: new Float32Array([Number.NaN]) })).toThrow(
      expect.objectContaining({ reason: 'invalid_audio' })
    )
    push(detector, join(voice(500), silence(1000)), frame)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1500]
    ])
  })

  it('does not retain memory as audio keeps coming', async () => {
    setFlagsFromString('--expose-gc')
    const collect: () => void = runInNewContext('gc')
    const used = () => {
      collect()
      const { heapUsed, arrayBuffers } = process.memoryUsage()
      return heapUsed + arrayBuffers
    }
    const { detector } = await detect({ onEvent: () => {} })
    const audio = join(voice(1000), silence(1000))
    let frame = 0
    const listen = (rounds: number) => {
      for (let round = 0; round < rounds; round++) frame = push(detector, audio, frame)
    }
    listen(5)
    const before = used()
    listen(40)
    // Freed audio buffers can need more than one collection to leave the count.
    await vi.waitFor(() => expect(used() - before).toBeLessThan(500_000))
  })

  it('ignores the jumping chunk when paused from a frame-jump interruption', async () => {
    const { detector, events } = await detect({
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'speech-ended') detector.pause()
      }
    })
    const frame = push(detector, voice(1000))
    const jumpedFrame = frame + 16_000
    push(detector, voice(1000), jumpedFrame)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1000]
    ])
    expect(detector.reading).toMatchObject({ speaking: false, silenceMs: 0, probability: 0, levelDb: -100 })

    detector.resume()
    const nextStart = jumpedFrame + 32_000
    push(detector, join(silence(500), voice(1000)), nextStart)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1000],
      ['speech-started', (nextStart + 500 * 16) / 16]
    ])
  })

  it('rejects invalid startFrame and invalid options without corrupting state', async () => {
    for (const threshold of [0, -0.1, 1.1, Number.NaN]) {
      await expect(createVoiceActivityDetector({ threshold })).rejects.toThrow(RangeError)
    }
    for (const endThreshold of [0, -0.1, 0.51, Number.NaN]) {
      await expect(createVoiceActivityDetector({ threshold: 0.5, endThreshold })).rejects.toThrow(RangeError)
    }
    for (const minSpeechMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(createVoiceActivityDetector({ minSpeechMs })).rejects.toThrow(RangeError)
    }
    for (const minSilenceMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(createVoiceActivityDetector({ minSilenceMs })).rejects.toThrow(RangeError)
    }

    const { detector, events } = await detect()
    const frame = push(detector, voice(1000))
    for (const badFrame of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => detector.push({ startFrame: badFrame, samples: new Float32Array(512) })).toThrow(
        expect.objectContaining({ reason: 'invalid_audio' })
      )
    }
    push(detector, join(voice(500), silence(1000)), frame)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1500]
    ])
  })

  it('supports reading-only usage without onEvent', async () => {
    const detector = await createVoiceActivityDetector()
    let frame = push(detector, silence(480))
    expect(detector.reading).toMatchObject({ speaking: false, silenceMs: 480, levelDb: -100 })
    frame = push(detector, voice(1040), frame)
    expect(detector.reading).toMatchObject({ speaking: true, silenceMs: 0 })
    expect(detector.reading.probability).toBeGreaterThan(0.5)
    push(detector, silence(1000), frame)
    expect(detector.reading.speaking).toBe(false)
  })

  it('aligns forced pause-and-resume segmentation to the frame clock', async () => {
    const { detector, events } = await detect()
    const frame = push(detector, voice(1000))
    detector.pause()
    detector.resume()
    push(detector, join(voice(1000), silence(1000)), frame)
    expectEvents(events, [
      ['speech-started', 0],
      ['speech-ended', 1000],
      ['speech-started', 1000],
      ['speech-ended', 2000]
    ])
    expect(Math.abs(events[1].atMs * 16 - frame)).toBeLessThanOrEqual(2 * WINDOW_MS * 16)
    expect(Math.abs(events[2].atMs * 16 - frame)).toBeLessThanOrEqual(2 * WINDOW_MS * 16)
  })

  it('rejects truncated or invalid safetensors weights', () => {
    expect(() => new SileroVad(new Uint8Array(4))).toThrow('truncated')

    const headerOverflow = new Uint8Array(16)
    new DataView(headerOverflow.buffer).setBigUint64(0, 100n, true)
    expect(() => new SileroVad(headerOverflow)).toThrow('truncated')

    const headerJson = new TextEncoder().encode(JSON.stringify({ 'stft_conv.weight': { data_offsets: [0, 16] } }))
    const badOffset = new Uint8Array(8 + headerJson.byteLength)
    new DataView(badOffset.buffer).setBigUint64(0, BigInt(headerJson.byteLength), true)
    badOffset.set(headerJson, 8)
    expect(() => new SileroVad(badOffset)).toThrow('invalid offsets for stft_conv.weight')

    const unalignedJson = new TextEncoder().encode(JSON.stringify({ 'stft_conv.weight': { data_offsets: [0, 3] } }))
    const unaligned = new Uint8Array(8 + unalignedJson.byteLength + 4)
    new DataView(unaligned.buffer).setBigUint64(0, BigInt(unalignedJson.byteLength), true)
    unaligned.set(unalignedJson, 8)
    expect(() => new SileroVad(unaligned)).toThrow('invalid offsets for stft_conv.weight')
  })
})
