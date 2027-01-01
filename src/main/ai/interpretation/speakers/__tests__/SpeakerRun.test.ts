import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@main/ai/localModel', () => ({ MAX_VOICES: 8 }))

import { segment } from '../../__tests__/interpretationHarness'
import { SpeakerRun } from '../SpeakerRun'
import { ANNA, BEN, FakeVoiceStream, speak } from './voiceStreamFake'

describe('finding the speaker of each caption', () => {
  let stream: FakeVoiceStream
  let run: SpeakerRun
  let labels: Record<string, string | undefined>
  let turns: number[]

  const begin = (ready: Promise<void> = Promise.resolve()) => {
    run = new SpeakerRun(
      async (signal) => {
        await ready
        return stream.open('model', signal)
      },
      { label: (segmentId, speakerId) => (labels[segmentId] = speakerId), turn: (atMs) => turns.push(atMs) }
    )
  }
  const hear = async (...chunks: ReturnType<typeof speak>) => {
    for (const chunk of chunks) run.write(chunk)
    // Lets everything that can be answered now arrive.
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const caption = (id: string, startMs: number, endMs?: number) =>
    run.caption({ ...segment(id, 1, ['words']), startMs, endMs, speaker: undefined })

  beforeEach(() => {
    stream = new FakeVoiceStream()
    labels = {}
    turns = []
    begin()
  })
  afterEach(() => {
    run.end()
    vi.useRealTimers()
  })

  it('labels finished captions once the model has heard their end', async () => {
    caption('a', 0, 2_000)
    caption('b', 2_500, 4_000)
    await hear(...speak(0, [ANNA, 900]))
    expect(labels).toEqual({})

    await hear(...speak(900, [ANNA, 1_400], [BEN, 2_000], [0, 1_000]))
    expect(labels).toEqual({ a: 'voice-1', b: 'voice-2' })
  })

  it('labels an unfinished caption after one clear second and corrects it when someone else says most of it', async () => {
    caption('a', 0)
    await hear(...speak(0, [ANNA, 900]))
    expect(labels).toEqual({})
    await hear(...speak(900, [ANNA, 400], [BEN, 600]))
    expect(labels).toEqual({ a: 'voice-1' })

    await hear(...speak(1_900, [BEN, 4_000], [0, 1_000]))
    caption('a', 0, 5_500)
    expect(labels).toEqual({ a: 'voice-2' })
  })

  it('takes an early label back when the complete caption leaves it open who spoke', async () => {
    caption('a', 0)
    await hear(...speak(0, [ANNA, 1_800]))
    expect(labels).toEqual({ a: 'voice-1' })

    // Until the caption is complete, one of them may still turn out to say most of it.
    await hear(...speak(1_800, [BEN, 1_800], [0, 1_000]))
    expect(labels).toEqual({ a: 'voice-1' })
    caption('a', 0, 3_350)
    expect(labels).toEqual({ a: undefined })
  })

  it('leaves a caption alone when two people share it or nobody is heard', async () => {
    caption('shared', 0, 2_750)
    caption('together', 3_000, 4_750)
    caption('noise', 5_000, 6_000)
    await hear(...speak(0, [ANNA, 1_500], [BEN, 1_500], [ANNA | BEN, 2_000], [0, 3_000]))

    expect(labels).toEqual({})
  })

  it('labels a caption of a single short word', async () => {
    caption('yes', 1_000, 1_000)
    await hear(...speak(0, [0, 1_000], [BEN, 200], [0, 2_000]))

    expect(labels).toEqual({ yes: 'voice-2' })
  })

  it('stays in time when sound was lost', async () => {
    await hear(...speak(0, [ANNA, 1_005]), ...speak(10_000, [BEN, 2_000], [0, 1_000]))
    caption('before', 0, 900)
    caption('after', 10_000, 11_700)

    expect(labels).toEqual({ before: 'voice-1', after: 'voice-2' })
  })

  it('labels what was said before a pause without waiting for more sound, and goes on afterwards', async () => {
    await hear(...speak(0, [ANNA, 1_000]))
    caption('before', 0, 950)
    expect(labels).toEqual({})
    run.settle()
    await vi.waitFor(() => expect(labels).toEqual({ before: 'voice-1' }))

    caption('after', 1_000, 2_500)
    await hear(...speak(1_000, [BEN, 2_000], [0, 1_000]))
    expect(labels).toEqual({ before: 'voice-1', after: 'voice-2' })
  })

  it('catches up with what was said while the model was loading', async () => {
    run.end()
    stream = new FakeVoiceStream()
    const loaded = Promise.withResolvers<void>()
    begin(loaded.promise)
    await hear(...speak(0, [ANNA, 1_500], [0, 1_000]))
    caption('a', 0, 1_200)
    expect(labels).toEqual({})

    loaded.resolve()
    await vi.waitFor(() => expect(labels).toEqual({ a: 'voice-1' }))
  })

  it('ends the model when it falls 30 seconds behind', async () => {
    stream.stuck = new Promise(() => {})
    await hear(...speak(0, [ANNA, 29_900]))
    expect(stream.ended).toBe(false)
    await hear(...speak(29_900, [ANNA, 200]))
    expect(stream.ended).toBe(true)

    caption('a', 0, 2_000)
    await hear(...speak(30_100, [ANNA, 2_000]))
    expect(labels).toEqual({})
  })

  it('ends the model after a failure and ignores what follows', async () => {
    await hear(...speak(0, [ANNA, 500]))
    stream.fail(new Error('device lost'))
    await vi.waitFor(() => expect(stream.ended).toBe(true))

    caption('a', 0, 400)
    await hear(...speak(500, [ANNA, 2_000]))
    await run.finish()
    expect(labels).toEqual({})
  })

  it('keeps checked labels after a failure, and takes back the ones that it could not check any more', async () => {
    caption('checked', 0, 1_000)
    caption('early', 1_500)
    await hear(...speak(0, [ANNA, 3_600]))
    expect(labels).toEqual({ checked: 'voice-1', early: 'voice-1' })

    stream.fail(new Error('device lost'))
    await vi.waitFor(() => expect(labels).toEqual({ checked: 'voice-1', early: undefined }))
    caption('early', 1_500, 9_000)
    expect(labels).toEqual({ checked: 'voice-1', early: undefined })
  })

  it('labels the last captions of a session and then ends the model', async () => {
    await hear(...speak(0, [ANNA, 1_000]))
    caption('last', 0, 900)
    await run.finish()

    expect(labels).toEqual({ last: 'voice-1' })
    expect(stream.ended).toBe(true)
  })

  it('ends a model that does not answer five seconds after the session', async () => {
    await hear(...speak(0, [ANNA, 1_000]))
    stream.stuck = new Promise((_, reject) =>
      stream.signals[0].addEventListener('abort', () => reject(new Error('aborted')))
    )
    vi.useFakeTimers()
    const finished = run.finish()
    await vi.advanceTimersByTimeAsync(4_900)
    expect(stream.ended).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    await finished
    expect(stream.ended).toBe(true)
  })

  it('reports where someone else begins to speak and labels the caption that ends there', async () => {
    const order: unknown[] = []
    run.end()
    stream = new FakeVoiceStream()
    run = new SpeakerRun((signal) => stream.open('model', signal), {
      label: (segmentId, speakerId) => order.push([segmentId, speakerId]),
      turn: (atMs) => {
        order.push(atMs)
        caption('a', 0, 1_800)
      }
    })
    caption('a', 0)
    await hear(...speak(0, [ANNA, 2_000], [BEN, 2_000], [0, 1_000]))

    expect(order.slice(-2)).toEqual([2_000, ['a', 'voice-1']])
  })
})
