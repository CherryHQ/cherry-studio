import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TranslationError } from '@main/ai/localModel'

import { EN_ZH, ZH_EN } from '../../__tests__/interpretationHarness'
import { CaptionTranscript } from '../../CaptionTranscript'
import { type Harness, settleTasks, startRun, translated } from './localEngineHarness'

let harness: Harness
const stream = () => harness.stream
const hear = async (text: string) => {
  // Nobody can be heard before there is any audio.
  if (!stream().at) await harness.play(0.1)
  stream().hear(text)
  await settleTasks()
}
const pauseSpeech = async () => {
  stream().endStretch()
  await settleTasks()
}

beforeEach(async () => {
  vi.useFakeTimers()
  harness = await startRun()
})
afterEach(() => {
  // Every revision has to be acceptable to the session service, whatever a test was about.
  const transcript = new CaptionTranscript()
  for (const event of harness.events)
    if (event.type === 'segment') expect(transcript.apply(event.segment), JSON.stringify(event.segment)).toBeDefined()
  harness.controller.abort()
  vi.useRealTimers()
})

describe('captions', () => {
  it('shows the original while someone speaks and adds the translation when the sentence is complete', async () => {
    await harness.play(1)
    await hear('We should')
    const [open] = harness.captions()
    expect(open).toMatchObject({
      final: false,
      startMs: 1_000,
      source: { lang: 'en', settled: 'We ', tentative: 'should' },
      translation: { lang: 'zh', settled: '', tentative: '' }
    })
    expect(open.endMs).toBeUndefined()
    expect(harness.translate).not.toHaveBeenCalled()

    await harness.play(1)
    let answer = (_: string) => {}
    harness.translate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await hear('ship it. And then')
    expect(harness.captions()).toMatchObject([
      { id: open.id, final: false, endMs: 2_000, source: { settled: 'We should ship it.', tentative: '' } },
      { final: false, source: { settled: 'And ', tentative: 'then' } }
    ])
    answer('我们该发货了。')
    await settleTasks()
    expect(harness.captions()[0]).toMatchObject({
      id: open.id,
      final: true,
      translation: { settled: '我们该发货了。' }
    })
  })

  it('translates each clause from the language it was spoken in', async () => {
    await hear('大家明天都来。')
    await pauseSpeech()
    await hear('That works for me.')
    expect(harness.translate.mock.calls.map(([{ text, from, to }]) => [text, from, to])).toEqual([
      ['大家明天都来。', 'zh', 'en'],
      ['That works for me.', 'en', 'zh']
    ])
  })

  it('leaves speech alone that is already in the wanted language', async () => {
    harness.controller.abort()
    harness = await startRun([ZH_EN])
    await hear('That works for me.')
    expect(harness.translate).not.toHaveBeenCalled()
    expect(harness.failures).toEqual([])
    expect(harness.captions()).toMatchObject([
      {
        final: true,
        source: { lang: 'en', settled: 'That works for me.' },
        translation: { lang: 'en', settled: 'That works for me.' }
      }
    ])
  })

  it('shows nothing for a filler until more follows', async () => {
    await hear('Um')
    await harness.play(3)
    expect(harness.events).toEqual([])
    await pauseSpeech()
    await hear('it is late.')
    expect(harness.lines()).toEqual([`it is late. > ${translated('it is late.')}`])
  })
})

describe('someone else begins to speak', () => {
  it('ends the caption there and gives the rest a caption and a translation of its own', async () => {
    const harness = await startRun()
    await harness.play(1)
    harness.stream.hear('are you coming')
    await harness.play(1)
    harness.stream.hear(' yes of course')
    await harness.play(0.1)
    expect(harness.lines()).toEqual(['are you coming yes of course > '])

    harness.run.beginTurn(1_900)
    expect(harness.lines()).toEqual(['are you coming > ', 'yes of course > '])
    await harness.play(1)
    harness.stream.endStretch()
    await harness.play(1)

    expect(harness.lines()).toEqual(['are you coming > [are you coming]', 'yes of course > [yes of course]'])
    expect(harness.captions()).toMatchObject([
      { final: true, startMs: 1_000, endMs: 1_000 },
      { final: true, startMs: 2_000, endMs: 2_000 }
    ])
  })
})

describe('unfinished sentences', () => {
  it('waits for the speaker to go on, although voice detection heard a pause', async () => {
    await hear('Now we are developing a remote')
    await pauseSpeech()
    await harness.play(0.7)
    expect(harness.translate).not.toHaveBeenCalled()

    stream().notice()
    await harness.play(1.5)
    await hear('that people like.')
    const whole = 'Now we are developing a remote that people like.'
    expect(harness.lines()).toEqual([`${whole} > ${translated(whole)}`])
  })

  it('translates the rest when nobody goes on for 0.8 seconds', async () => {
    await hear('we want it to be original')
    await pauseSpeech()
    await harness.play(0.7)
    expect(harness.translate).not.toHaveBeenCalled()
    await harness.play(0.1)
    expect(harness.lines()).toEqual([`we want it to be original > ${translated('we want it to be original')}`])
  })

  it('does not wait for ever when voice detection never closes', async () => {
    await hear('we want it to be original')
    await harness.play(1.9)
    expect(harness.translate).not.toHaveBeenCalled()
    await harness.play(0.1)
    expect(harness.translate).toHaveBeenCalledOnce()
  })

  it('does not wait for ever when noise keeps interrupting the silence', async () => {
    await hear('we want it to be original')
    await pauseSpeech()
    for (let burst = 0; burst < 4; burst++) {
      stream().notice()
      await harness.play(0.5)
      await pauseSpeech()
      await harness.play(0.5)
    }
    expect(harness.translate).toHaveBeenCalledOnce()
  })

  it('measures waiting in audio, so a slow recogniser cuts nothing', async () => {
    await hear('we want it to be')
    await pauseSpeech()
    await vi.advanceTimersByTimeAsync(1_900)
    expect(harness.translate).not.toHaveBeenCalled()
  })

  it('finishes the rest when no audio arrives any more', async () => {
    await harness.play(0.1)
    await hear('we want it to be original')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.translate).toHaveBeenCalledOnce()
  })
})

describe('session time', () => {
  it('begins where the session is', async () => {
    harness.controller.abort()
    harness = await startRun([EN_ZH], 60_000)
    await harness.play(1)
    await hear('It is late.')
    expect(harness.captions()[0]).toMatchObject({ startMs: 61_000, endMs: 61_000 })
  })

  it('finishes the sentence at a jump and keeps the right times on both sides', async () => {
    await harness.play(1)
    await hear('we want')
    harness.skip(0.5)
    await harness.play(0.5)
    await hear('It is late.')
    expect(harness.lines()).toEqual([
      `we want > ${translated('we want')}`,
      `It is late. > ${translated('It is late.')}`
    ])
    expect(harness.captions().map(({ startMs }) => startMs)).toEqual([1_000, 2_000])
    // The recogniser itself never sees a jump.
    expect(stream().audio.map(({ startFrame }) => startFrame)).toEqual(
      Array.from({ length: 15 }, (_, index) => index * 1_600)
    )
    expect(harness.gaps).toEqual([])
  })
})

describe('pause, stop and a change of direction', () => {
  it('finishes the open sentence with its translation when paused', async () => {
    await hear('we want it to be')
    await harness.run.pause()
    await settleTasks()
    expect(harness.captions()).toMatchObject([
      { final: true, source: { settled: 'we want it to be' }, translation: { settled: translated('we want it to be') } }
    ])
    await harness.run.resume()
    await hear('It is late.')
    expect(harness.captions()).toHaveLength(2)
    expect(harness.gaps).toEqual([])
  })

  it('hears what came before a change in the old directions and loses nothing after it', async () => {
    harness.controller.abort()
    harness = await startRun([EN_ZH])
    await harness.play(0.3, 1)
    await hear('we want it to be')
    await harness.run.setDirections([ZH_EN])
    await harness.play(0.3, 2)
    await hear('大家明天都来。')
    expect(harness.translate.mock.calls.map(([{ text, from, to }]) => [text, from, to])).toEqual([
      ['we want it to be', 'en', 'zh'],
      ['大家明天都来。', 'zh', 'en']
    ])
    expect(stream().audio.map(({ value }) => value)).toEqual([1, 1, 1, 2, 2, 2])
  })

  it('holds up no later call while the recogniser is behind', async () => {
    await harness.play(1)
    stream().stuck = true
    await harness.play(1)
    await harness.run.pause()
    await harness.run.setDirections([ZH_EN])
    const stopped = harness.run.stop()
    await vi.advanceTimersByTimeAsync(4_500)
    await stopped
    expect(harness.gaps).toEqual([{ fromMs: 1_000, toMs: 2_000, reason: 'not-recognized' }])
  })

  it('reports what is missing when stopping takes too long', async () => {
    await harness.play(1)
    await hear('It is late. We')
    harness.translate.mockImplementation(() => new Promise(() => {}))
    await hear('should go home.')
    stream().stuck = true
    await harness.play(2)

    const stopped = harness.run.stop()
    await vi.advanceTimersByTimeAsync(4_500)
    await stopped
    expect(harness.gaps).toEqual([
      { fromMs: 1_000, toMs: 3_000, reason: 'not-recognized' },
      { fromMs: 1_000, toMs: 1_000, reason: 'not-translated' }
    ])
    expect(harness.captions().every(({ final }) => final)).toBe(true)
  })
})

describe('recognition fails', () => {
  it('starts again once, keeps what was heard and says what is missing', async () => {
    await harness.play(2)
    await hear('we want it')
    await harness.play(1)
    const [first] = harness.streams
    first.crash()
    await settleTasks()

    expect(first.signal.aborted).toBe(true)
    expect(harness.streams).toHaveLength(2)
    expect(harness.gaps).toEqual([{ fromMs: 2_000, toMs: 3_000, reason: 'not-recognized' }])
    await harness.play(1)
    await hear('It is late.')
    expect(harness.lines()).toEqual([
      `we want it > ${translated('we want it')}`,
      `It is late. > ${translated('It is late.')}`
    ])
    expect(harness.captions()[1].startMs).toBe(4_000)
    expect(harness.failures).toEqual([])
  })

  it('keeps audio that arrives while the model loads again', async () => {
    await harness.play(0.2, 1)
    const loaded = harness.holdLoading()
    stream().crash()
    await settleTasks()
    await harness.play(0.5, 2)
    expect(harness.streams).toHaveLength(1)
    loaded()
    await settleTasks()
    expect(harness.streams[1].audio.map(({ value }) => value)).toEqual([2, 2, 2, 2, 2])
    expect(harness.gaps).toEqual([])
  })

  it('still changes direction when the recogniser fails at that moment', async () => {
    await harness.play(1)
    await hear('we want it')
    stream().settle = async () => {
      throw new Error('The process is gone')
    }
    await harness.run.setDirections([ZH_EN])
    await settleTasks()
    await hear('That works for me.')
    expect(harness.lines()).toEqual([
      `we want it > ${translated('we want it')}`,
      'That works for me. > That works for me.'
    ])
  })

  it('ends the session when it fails again within a minute, and tries again after that', async () => {
    harness.stream.crash()
    await settleTasks()
    await vi.advanceTimersByTimeAsync(60_000)
    harness.stream.crash()
    await settleTasks()
    expect(harness.streams).toHaveLength(3)
    expect(harness.failures).toEqual([])

    await vi.advanceTimersByTimeAsync(59_000)
    harness.stream.crash()
    await settleTasks()
    expect(harness.streams).toHaveLength(3)
    expect(harness.failures).toEqual(['engine_failed'])
  })

  it('reports audio that waited for a model that cannot be loaded again', async () => {
    await harness.play(1)
    const loaded = harness.holdLoading()
    harness.refuse(new Error('No room'))
    stream().crash()
    await settleTasks()
    await harness.play(2)
    expect(harness.gaps).toEqual([])
    loaded()
    await settleTasks()
    expect(harness.gaps).toEqual([{ fromMs: 1_000, toMs: 3_000, reason: 'not-recognized' }])
    expect(harness.failures).toEqual(['engine_failed'])
  })

  it('reports dropped audio only once when the model cannot be loaded again', async () => {
    await harness.play(1)
    const loaded = harness.holdLoading()
    harness.refuse(new Error('No room'))
    stream().crash()
    await settleTasks()
    await harness.play(31)
    loaded()
    await settleTasks()
    expect(harness.gaps).toEqual([
      { fromMs: 1_000, toMs: 31_100, reason: 'not-recognized' },
      { fromMs: 31_100, toMs: 32_000, reason: 'not-recognized' }
    ])
  })

  it('reports everything that was not heard as one gap when it may not start again', async () => {
    stream().crash()
    await settleTasks()
    await harness.play(1)
    await hear('It is late. We go')
    harness.translate.mockImplementation(() => new Promise(() => {}))
    await hear('home now.')
    stream().stuck = true
    await harness.play(2)
    stream().crash()
    await settleTasks()
    expect(harness.gaps).toEqual([
      { fromMs: 1_000, toMs: 3_000, reason: 'not-recognized' },
      { fromMs: 1_000, toMs: 1_000, reason: 'not-translated' }
    ])
    expect(harness.events.at(-1)).toEqual({ type: 'failed', reason: 'engine_failed' })
  })

  it('ends a stop at once when the recogniser cannot start again', async () => {
    stream().crash()
    await settleTasks()
    await harness.play(1)
    await hear('we want it')
    stream().stuck = true
    await harness.play(1)
    const stopped = harness.run.stop()
    stream().crash()
    await stopped
    expect(harness.lines()).toEqual([`we want it > ${translated('we want it')}`])
    expect(harness.gaps).toEqual([{ fromMs: 1_000, toMs: 2_000, reason: 'not-recognized' }])
  })

  it('drops audio that waits longer than 30 seconds and goes on with the newest', async () => {
    await harness.play(1)
    const [first] = harness.streams
    let release = () => {}
    const write = first.write.bind(first)
    first.write = async (chunk) => {
      await new Promise<void>((resolve) => (release = resolve))
      return write(chunk)
    }
    await harness.play(30.1)
    expect(harness.gaps).toEqual([])
    await harness.play(0.1)
    expect(harness.gaps).toEqual([{ fromMs: 1_100, toMs: 31_200, reason: 'not-recognized' }])

    first.write = write
    release()
    await harness.play(1)
    await hear('It is late.')
    expect(harness.captions()[0].startMs).toBe(32_200)
    expect(harness.streams).toHaveLength(1)
  })

  it('starts a recogniser again that no longer answers', async () => {
    await harness.play(1)
    stream().stuck = true
    await harness.play(0.1)
    await vi.advanceTimersByTimeAsync(10_001)
    await harness.play(30.1)
    expect(harness.streams).toHaveLength(2)
    expect(harness.gaps).toEqual([
      { fromMs: 1_000, toMs: 1_100, reason: 'not-recognized' },
      { fromMs: 1_100, toMs: 31_200, reason: 'not-recognized' }
    ])
    await hear('It is late.')
    expect(harness.lines()).toEqual([`It is late. > ${translated('It is late.')}`])
  })

  it('ends the session when the recogniser stops answering again within a minute', async () => {
    stream().crash()
    await settleTasks()
    await harness.play(1)
    stream().stuck = true
    await harness.play(0.1)
    await vi.advanceTimersByTimeAsync(10_001)
    await harness.play(30.1)
    expect(harness.gaps).toEqual([{ fromMs: 1_000, toMs: 31_200, reason: 'not-recognized' }])
    expect(harness.failures).toEqual(['engine_failed'])
  })

  it('reports nothing after the session has ended', async () => {
    await harness.play(1)
    await hear('we want it')
    const before = harness.events.length
    harness.controller.abort()
    await settleTasks()
    expect(harness.events).toHaveLength(before)
    expect(harness.streams).toHaveLength(1)
    expect(stream().signal.aborted).toBe(true)
  })
})

describe('translation fails', () => {
  it('tries a clause once more, and not a third time', async () => {
    harness.translate.mockRejectedValueOnce(new Error('The process is gone'))
    await hear('It is late.')
    expect(harness.lines()).toEqual([`It is late. > ${translated('It is late.')}`])
    expect(harness.gaps).toEqual([])

    harness.translate.mockRejectedValueOnce(new Error('The process is gone'))
    await hear('We go home.')
    expect(harness.failures).toEqual(['engine_failed'])
  })

  it('does not try a clause for ever that runs into the time limit each time', async () => {
    harness.translate.mockImplementation(
      () => new Promise((_, reject) => setTimeout(() => reject(new Error('Too late')), 60_000))
    )
    await hear('It is late. We go home.')
    await vi.advanceTimersByTimeAsync(180_000)
    expect(harness.translate.mock.calls.map(([{ text }]) => text)).toEqual(['It is late.', 'It is late.'])
    expect(harness.gaps.map(({ reason }) => reason)).toEqual(['not-translated', 'not-translated'])
    expect(harness.failures).toEqual(['engine_failed'])
  })

  it('reports every clause that stays without a translation before the session ends', async () => {
    harness.translate.mockRejectedValue(new Error('The process is gone'))
    await harness.play(1)
    await hear('It is late. We go home. And then')
    expect(harness.lines()).toEqual(['It is late. > ', 'We go home. > ', 'And then > '])
    expect(harness.captions().every(({ final }) => final)).toBe(true)
    expect(harness.gaps).toEqual(Array(3).fill({ fromMs: 1_000, toMs: 1_000, reason: 'not-translated' }))
    expect(harness.events.at(-1)).toEqual({ type: 'failed', reason: 'engine_failed' })
  })

  it('still writes down the last words when it fails during a stop', async () => {
    let fail = (_: Error) => {}
    harness.translate.mockRejectedValueOnce(new Error('The process is gone'))
    harness.translate.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
    await harness.play(1)
    await hear('It is late.')
    const settled = Promise.withResolvers<void>()
    const settle = stream().settle.bind(stream())
    stream().settle = async () => {
      await settled.promise
      return settle()
    }
    const stopped = harness.run.stop()
    fail(new Error('The process is gone'))
    await settleTasks()
    await hear('We go home')
    settled.resolve()
    await stopped
    expect(harness.lines()).toEqual(['It is late. > ', 'We go home > '])
    expect(harness.gaps).toEqual(Array(2).fill({ fromMs: 1_000, toMs: 1_000, reason: 'not-translated' }))
  })

  it.each([
    ['insufficient_memory', 'insufficient_memory'],
    ['not_installed', 'model_required'],
    ['unknown_memory', 'engine_failed']
  ] as const)('ends the session with a reason when loading again fails with %s', async (reason, expected) => {
    harness.translate.mockRejectedValue(new TranslationError(reason))
    await hear('It is late.')
    expect(harness.failures).toEqual([expected])
  })

  it.each([
    ['is too long', () => harness.translate.mockRejectedValueOnce(new TranslationError('text_too_long'))],
    ['has no result', () => harness.translate.mockResolvedValueOnce('')]
  ])('keeps the original and reports a gap for a clause that %s', async (_, fail) => {
    fail()
    await harness.play(1)
    await hear('It is')
    await harness.play(1)
    await hear('late. We go home.')
    expect(harness.lines()).toEqual(['It is late. > ', `We go home. > ${translated('We go home.')}`])
    expect(harness.captions()[0].final).toBe(true)
    expect(harness.gaps).toEqual([{ fromMs: 1_000, toMs: 2_000, reason: 'not-translated' }])
    expect(harness.failures).toEqual([])
  })

  it('leaves the oldest clauses out when more than ten wait', async () => {
    let answer = (_: string) => {}
    harness.translate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    for (let number = 1; number <= 13; number++) await hear(`This is ${number} now.`)
    expect(harness.gaps).toHaveLength(2)
    answer('一')
    await settleTasks()
    const missing = harness.captions().filter(({ translation }) => !translation.settled)
    expect(missing.map(({ source }) => source.settled)).toEqual(['This is 2 now.', 'This is 3 now.'])
    expect(harness.captions().every(({ final }) => final)).toBe(true)
  })
})
