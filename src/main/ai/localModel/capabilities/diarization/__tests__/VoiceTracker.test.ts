import { describe, expect, it } from 'vitest'

import { MEL_BINS } from '../logMel'
import { MAX_VOICES } from '../protocol'
import {
  chooseMoments,
  EMBEDDING_SIZE,
  type Network,
  VoiceTracker,
  WINDOW_EMBEDDINGS,
  WINDOW_ROWS
} from '../VoiceTracker'

const ROWS = WINDOW_ROWS / WINDOW_EMBEDDINGS
/** Every voice is a tone of its own, with the mel bin in which it is the loudest. */
const TONES = [
  { hz: 300, bin: 12 },
  { hz: 900, bin: 37 },
  { hz: 2000, bin: 71 }
]
const QUIET = -10

/** Speaks in turns. `undefined` is silence. */
function speak(...turns: [voice: number | undefined, seconds: number][]): Float32Array {
  const parts = turns.map(([voice, seconds]) =>
    Float32Array.from({ length: Math.round(seconds * 16_000) }, (_, i) =>
      voice === undefined ? 0 : 0.3 * Math.sin((2 * Math.PI * TONES[voice].hz * i) / 16_000)
    )
  )
  const audio = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    audio.set(part, offset)
    offset += part.length
  }
  return audio
}

const bits = (voices: number) => Array.from({ length: MAX_VOICES }, (_, voice) => (voices >> voice) & 1)

/** Hears the voice whose tone is the loudest. Its embeddings say who spoke, and silence is -1. */
function createNetwork() {
  const contexts: number[][] = []
  const network: Network = async ({ features, context }) => {
    const remembered = Array.from({ length: context.length / EMBEDDING_SIZE }, (_, i) => context[i * EMBEDDING_SIZE])
    contexts.push(remembered)
    const heard = Array.from({ length: WINDOW_ROWS }, (_, row) => {
      const bins = features.subarray(row * MEL_BINS, (row + 1) * MEL_BINS)
      const loudest = bins.indexOf(Math.max(...bins))
      const voice = TONES.findIndex(({ bin }) => Math.abs(loudest - bin) < 4)
      return bins[loudest] < QUIET || voice < 0 ? 0 : 1 << voice
    })
    const rows = [...remembered.flatMap((voices) => Array<number>(ROWS).fill(Math.max(0, voices))), ...heard]
    const embeddings = new Float32Array(WINDOW_EMBEDDINGS * EMBEDDING_SIZE)
    for (let i = 0; i < WINDOW_EMBEDDINGS; i++) embeddings[i * EMBEDDING_SIZE] = heard[i * ROWS + ROWS / 2]
    return {
      logits: Float32Array.from(rows.flatMap((voices) => bits(voices).map((speaks) => (speaks ? 4 : -4)))),
      embeddings,
      silence: new Float32Array(EMBEDDING_SIZE).fill(-1)
    }
  }
  return { network, contexts }
}

async function push(tracker: VoiceTracker, audio: Float32Array, chunk = 1600) {
  const activity: number[] = []
  for (let offset = 0; offset < audio.length; offset += chunk)
    activity.push(...(await tracker.push(audio.subarray(offset, offset + chunk))))
  return activity
}

/** The stretches in which someone speaks, in rows of 10 ms. */
function turnsOf(activity: readonly number[]) {
  const turns: { voices: number; from: number; to: number }[] = []
  activity.forEach((voices, row) => {
    const last = turns.at(-1)
    if (last?.voices === voices) last.to = row + 1
    else turns.push({ voices, from: row, to: row + 1 })
  })
  return turns.filter(({ voices }) => voices)
}

function expectTurns(activity: readonly number[], expected: [voices: number, from: number, to: number][]) {
  const turns = turnsOf(activity)
  expect(turns.map(({ voices }) => voices)).toEqual(expected.map(([voices]) => voices))
  for (const [index, [, from, to]] of expected.entries()) {
    expect(Math.abs(turns[index].from - from)).toBeLessThanOrEqual(2)
    expect(Math.abs(turns[index].to - to)).toBeLessThanOrEqual(2)
  }
}

describe('keeping voices apart', () => {
  it.each([160, 777, 1600, 48_000])(
    'answers each 10 ms once and in place, with sound in pieces of %i',
    async (chunk) => {
      const tracker = new VoiceTracker(createNetwork().network)
      const activity = await push(tracker, speak([undefined, 1], [0, 2], [undefined, 1], [1, 3], [undefined, 3]), chunk)

      expect(activity.length).toBeGreaterThan(890)
      expectTurns(activity, [
        [1, 100, 300],
        [2, 400, 700]
      ])
    }
  )

  it('answers what is open when asked, and stays in time afterwards', async () => {
    const tracker = new VoiceTracker(createNetwork().network)
    const first = speak([undefined, 0.5], [0, 1.005])
    const activity = await push(tracker, first)
    activity.push(...(await tracker.flush()))
    expect(activity).toHaveLength(151)
    await expect(tracker.flush()).resolves.toHaveLength(0)

    activity.push(...(await push(tracker, speak([undefined, 1], [1, 1], [undefined, 1]))))
    activity.push(...(await tracker.flush()))
    expect(activity).toHaveLength(451)
    expectTurns(activity, [
      [1, 50, 151],
      [2, 251, 351]
    ])
  })

  it('still knows a voice after two minutes of another one, with a context that stops growing', async () => {
    const { network, contexts } = createNetwork()
    await push(new VoiceTracker(network), speak([0, 5], [1, 120], [undefined, 1]))

    const last = contexts.at(-1)!
    expect(last.filter((voices) => voices === 1).length).toBeGreaterThan(10)
    expect(last.filter((voices) => voices === 2).length).toBeGreaterThan(30)
    expect(Math.max(...contexts.map(({ length }) => length))).toBeLessThanOrEqual(344)
  })
})

describe('choosing what to remember', () => {
  const moments = (...groups: [count: number, clarity: number[]][]) =>
    groups.flatMap(([count, clarity]) =>
      Array.from({ length: count }, () =>
        Float32Array.from({ length: MAX_VOICES }, (_, voice) => clarity[voice] ?? 0.01)
      )
    )
  const between = (chosen: readonly (number | undefined)[], from: number, to: number) =>
    chosen.filter((index) => index !== undefined && index >= from && index < to).length

  it('gives a voice that spoke briefly its share beside one that spoke all the time', () => {
    const chosen = chooseMoments(moments([20, [0.95]], [284, [0.01, 0.99]]))

    expect(chosen).toHaveLength(264)
    expect(between(chosen, 0, 20)).toBe(20)
    // The voices are in order, with silence after each.
    const second = chosen.findIndex((index) => index !== undefined && index >= 20)
    expect(chosen.slice(second).every((index) => index === undefined || index >= 20)).toBe(true)
    expect(chosen[second - 1]).toBeUndefined()
  })

  it('prefers moments in which a voice speaks alone', () => {
    const chosen = chooseMoments(moments([40, [0.95, 0.95]], [40, [0.95]], [40, [0.01, 0.95]], [184, []]))

    expect(between(chosen, 0, 40)).toBe(0)
    expect(between(chosen, 40, 120)).toBe(80)
  })

  it('keeps overlapping moments of a voice that is never heard alone', () => {
    const chosen = chooseMoments(moments([40, [0.95, 0.7]], [264, [0.95]]))

    expect(between(chosen, 0, 40)).toBeGreaterThan(0)
  })
})
