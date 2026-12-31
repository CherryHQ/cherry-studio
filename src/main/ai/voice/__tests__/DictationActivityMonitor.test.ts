import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { type DictationActivity, DictationActivityMonitor } from '../DictationActivityMonitor'
import { hiss, join, silence, voice } from './speechFixtures'

const CHUNK_FRAMES = 1600
const CHUNK_MS = 100

describe('dictation activity monitor', () => {
  beforeEach(() => {
    vi.mocked(application.getPath).mockReturnValue(
      path.resolve('resources/voice/silero-vad/silero_vad_16k.safetensors')
    )
  })

  async function listen(
    audio: Float32Array,
    { monitor = new DictationActivityMonitor(), owner = { id: 1 }, sessionId = 'session' } = {}
  ) {
    const heard: DictationActivity[] = []
    for (let startFrame = 0; startFrame < audio.length; startFrame += CHUNK_FRAMES) {
      const samples = audio.slice(startFrame, startFrame + CHUNK_FRAMES)
      heard.push(await monitor.detect(owner, sessionId, { startFrame, samples }))
    }
    return heard
  }

  /** When a dictation that ends after `pauseMs` of silence would end. */
  const endsAt = (heard: DictationActivity[], pauseMs: number) =>
    (heard.findIndex(({ heardSpeech, silenceMs }) => heardSpeech && silenceMs >= pauseMs) + 1) * CHUNK_MS

  it.each([
    ['a silent room', 0],
    ['steady background noise', 0.01]
  ])('lets a thinking pause pass and still notices the end in %s', async (_room, noise) => {
    const speech = join(silence(500), voice(2000), silence(1200), voice(1300), silence(2500))
    const background = hiss(7500, noise)
    const heard = await listen(speech.map((sample, i) => sample + background[i]))

    // Speech ends at 5000 ms, so a 1500 ms pause is complete at 6500 ms.
    expect(endsAt(heard, 1500)).toBeGreaterThanOrEqual(6400)
    expect(endsAt(heard, 1500)).toBeLessThanOrEqual(6800)
    // The pause in between was long enough to end a less patient dictation.
    expect(endsAt(heard, 1000)).toBeLessThan(3800)
  })

  it('does not take silence, noise or a click for speech', async () => {
    const heard = await listen(join(silence(1000), hiss(1000, 0.01), hiss(30, 0.9), silence(1970)))
    expect(heard.some(({ heardSpeech }) => heardSpeech)).toBe(false)
  })

  it('starts over for a new dictation and keeps windows apart', async () => {
    const monitor = new DictationActivityMonitor()
    const [owner, other] = [{ id: 1 }, { id: 2 }]
    const spoken = join(voice(1000), silence(500))
    expect((await listen(spoken, { monitor, owner })).at(-1)?.heardSpeech).toBe(true)
    expect((await listen(silence(100), { monitor, owner: other })).at(-1)?.heardSpeech).toBe(false)
    expect((await listen(silence(100), { monitor, owner })).at(-1)?.heardSpeech).toBe(true)
    expect((await listen(silence(100), { monitor, owner, sessionId: 'next' })).at(-1)?.heardSpeech).toBe(false)
  })
})
