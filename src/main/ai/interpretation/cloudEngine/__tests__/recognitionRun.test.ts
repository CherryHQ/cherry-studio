import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InterpretationDirection } from '@shared/ai/interpretation'

import { EN_ZH, ZH_EN } from '../../__tests__/interpretationHarness'
import { cloudTranslator } from '../cloudTranslator'
import { openQwenAsrLink } from '../qwen/qwenAsrLink'
import { type TranslationFailure, TranslationFailedError, type Translator } from '../translator'
import { KEY, LiveSession, settleNetwork, soundRange, until, useEngineTime } from './cloudEngineHarness'
import { QwenAsrStandIn, type Word } from './qwenAsrStandIn'

const EN_ES = { source: 'en', target: 'es' }
const ES_EN = { source: 'es', target: 'en' }

interface Request {
  readonly text: string
  readonly target: string
  readonly signal: AbortSignal
  answer(translation: string): void
  fail(failure: TranslationFailure): void
}

/** Answers when the test says so. */
class StandInTranslator implements Translator {
  readonly info = { model: 'Model', provider: 'Provider', providerId: 'provider', local: false }
  readonly requests: Request[] = []

  translate(text: string, target: string, signal: AbortSignal): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>()
    const fail = (failure: TranslationFailure) => reject(new TranslationFailedError(failure))
    this.requests.push({ text, target, signal, answer: resolve, fail })
    return promise
  }

  get texts(): string[] {
    return this.requests.map(({ text, target }) => `${text} → ${target}`)
  }

  get latest(): Request {
    return this.requests.at(-1)!
  }
}

describe('CloudEngineRun with a service that only recognises', () => {
  let service: QwenAsrStandIn
  let translator: StandInTranslator
  let live: LiveSession

  const begin = async (directions: readonly InterpretationDirection[] = [ZH_EN, EN_ZH]) => {
    live = new LiveSession(
      (signal) => ({
        open: ([{ source, target }], ...rest) =>
          openQwenAsrLink({ url: service.url, key: KEY }, [source, target], ...rest),
        translator: cloudTranslator(translator, signal)
      }),
      directions
    )
    await live.run.start()
  }
  /** A whole sentence that is heard at once. */
  const says = (id: number, text: string, [startMs, endMs]: readonly [number, number], language?: string) =>
    service.latest.hears(id, text, [[text, startMs, endMs]], { language })
  const hears = async (id: number, text: string, words: readonly Word[]) => {
    service.latest.hears(id, text, words)
    await settleNetwork()
  }
  const captions = () =>
    live.transcript.segments.map(({ source, translation, final }) => ({
      source: source.tentative ? `${source.settled}(${source.tentative})` : source.settled,
      translation: translation.settled,
      final
    }))

  beforeEach(async () => {
    useEngineTime()
    service = await QwenAsrStandIn.open()
    translator = new StandInTranslator()
  })

  afterEach(async () => {
    live?.controller.abort()
    await service.close()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  describe('captions', () => {
    it('translates a clause as soon as its words are fixed, and never changes it after that', async () => {
      await begin()
      await live.listen(4_000)
      const start: readonly Word[] = [
        ['我们', 200, 600, true],
        ['明天上午', 600, 1_400, true]
      ]
      await hears(1, '我们明天上午开回', [...start, ['开回', 1_400, 1_900]])
      expect(captions()).toEqual([{ source: '我们(明天上午开回)', translation: '', final: false }])
      expect(translator.texts).toEqual([])

      await hears(1, '我们明天上午开会，讨', [...start, ['开会，', 1_400, 1_900, true], ['讨', 2_300, 2_500]])
      expect(translator.texts).toEqual(['我们明天上午开会， → en'])
      expect(captions()).toEqual([
        { source: '我们明天上午开会，', translation: '', final: false },
        { source: '(讨)', translation: '', final: false }
      ])

      translator.latest.answer('We are meeting tomorrow morning')
      await settleNetwork()
      service.latest.hears(
        1,
        '我们后天上午开会，讨论预算。',
        [
          ['我们', 200, 600],
          ['后天上午', 600, 1_400],
          ['开会，', 1_400, 1_900],
          ['讨论预算。', 2_300, 3_100]
        ],
        { language: 'zh' }
      )
      await settleNetwork()
      translator.latest.answer('to discuss the budget.')
      await settleNetwork()
      expect(live.transcript.segments).toMatchObject([
        {
          final: true,
          startMs: 200,
          endMs: 1_900,
          source: { lang: 'zh', settled: '我们明天上午开会，' },
          translation: { lang: 'en', settled: 'We are meeting tomorrow morning' }
        },
        {
          final: true,
          startMs: 2_300,
          endMs: 3_100,
          source: { lang: 'zh', settled: '讨论预算。' },
          translation: { lang: 'en', settled: 'to discuss the budget.' }
        }
      ])
      expect(live.dropped).toBe(0)
      expect(live.gaps).toEqual([])
    })

    it('hears both directions on one connection, and translates each into the other language', async () => {
      await begin()
      await live.listen(4_000)
      says(1, '你什么时候到？', [0, 1_200], 'zh')
      says(2, 'Around noon, I think.', [1_800, 3_200], 'en')
      await settleNetwork()
      expect(service.connections).toHaveLength(1)
      expect(service.latest.task!.parameters.language_hints).toEqual(['zh', 'en'])
      expect(translator.texts).toEqual(['你什么时候到？ → en', 'Around noon, I think. → zh'])
      // Both are translated at the same time, and the second is done first.
      translator.requests[1].answer('我想是中午左右。')
      await settleNetwork()
      translator.requests[0].answer('When will you arrive?')
      await settleNetwork()
      expect(captions()).toEqual([
        { source: '你什么时候到？', translation: 'When will you arrive?', final: true },
        { source: 'Around noon, I think.', translation: '我想是中午左右。', final: true }
      ])
    })

    it('takes speech in the target language for its own translation', async () => {
      await begin([ZH_EN])
      await live.listen(4_000)
      says(1, 'Around noon, I think.', [0, 1_500], 'en')
      says(2, '好的。', [2_000, 2_600], 'zh')
      await settleNetwork()
      expect(translator.texts).toEqual(['好的。 → en'])
      expect(captions()[0]).toEqual({
        source: 'Around noon, I think.',
        translation: 'Around noon, I think.',
        final: true
      })
    })

    it('keeps every word changeable while two languages look alike', async () => {
      await begin([EN_ES, ES_EN])
      await live.listen(4_000)
      const words: readonly Word[] = [
        ['No', 0, 300, true],
        ['me', 300, 600, true],
        ['digas,', 600, 1_200, true],
        ['de', 1_300, 1_400, true],
        ['verdad', 1_400, 2_000]
      ]
      await hears(1, 'No me digas, de verdad', words)
      expect(captions()).toEqual([{ source: '(No me digas, de verdad)', translation: '', final: false }])
      expect(translator.texts).toEqual([])
      service.latest.hears(1, 'No me digas, de verdad.', [...words.slice(0, 4), ['verdad.', 1_400, 2_000]], {
        language: 'es'
      })
      await settleNetwork()
      expect(translator.texts).toEqual(['No me digas, de verdad. → en'])
      expect(live.transcript.segments).toMatchObject([{ source: { lang: 'es' }, translation: { lang: 'en' } }])
      expect(live.dropped).toBe(0)
    })

    it.each([
      ['a third language as it is', [EN_ES, ES_EN], 'Merci beaucoup.', 'fr', undefined, 'fr'],
      ['a related language as the one whose script it has', [ZH_EN, EN_ZH], '唔該晒。', 'yue', 'en', 'zh'],
      ['a short sentence by its letters if the service is not sure', [ZH_EN, EN_ZH], 'Okay.', undefined, 'zh', 'en']
    ] as const)('takes %s', async (_what, directions, text, language, target, shownAs) => {
      await begin(directions)
      await live.listen(2_000)
      says(1, text, [0, 900], language)
      await settleNetwork()
      expect(translator.texts).toEqual(target ? [`${text} → ${target}`] : [])
      expect(live.transcript.segments).toMatchObject([{ source: { lang: shownAs, settled: text } }])
    })

    it('stays with the language that a sentence began in', async () => {
      await begin()
      await live.listen(4_000)
      const start: Word = ['我们先用英文开会，', 0, 1_500, true]
      await hears(1, '我们先用英文开会，then', [start, ['then', 1_600, 1_900]])
      service.latest.hears(1, '我们先用英文开会，then we review.', [start, ['then we review.', 1_600, 2_800]], {
        language: 'en'
      })
      await settleNetwork()
      expect(translator.texts).toEqual(['我们先用英文开会， → en', 'then we review. → en'])
    })

    it('takes a mark that comes after its word was fixed', async () => {
      await begin()
      await live.listen(3_000)
      const words: readonly Word[] = [
        ['We', 0, 200, true],
        ['should', 200, 500, true],
        ['really', 500, 800, true],
        ['meet', 800, 1_100, true]
      ]
      await hears(1, 'We should really meet tomorrow', [...words, ['tomorrow', 1_100, 1_600, true]])
      await hears(1, 'We should really meet tomorrow, if', [
        ...words,
        ['tomorrow,', 1_100, 1_600, true],
        ['if', 1_700, 1_800]
      ])
      expect(captions().map(({ source }) => source)).toEqual(['We should really meet tomorrow,', '(if)'])
      expect(live.dropped).toBe(0)
    })

    it('leaves no caption open when nothing was said after all', async () => {
      await begin()
      await live.listen(4_000)
      await hears(1, '他', [['他', 0, 300]])
      service.latest.hears(1, '', [], {})
      says(2, '开始吧。', [2_000, 2_900], 'zh')
      await settleNetwork()
      expect(captions()).toEqual([
        { source: '', translation: '', final: true },
        { source: '开始吧。', translation: '', final: false }
      ])
      expect(translator.texts).toEqual(['开始吧。 → en'])
    })
  })

  describe('a translator that fails', () => {
    beforeEach(async () => {
      await begin()
      await live.listen(4_000)
      says(1, '我们开始吧。', [0, 1_000], 'zh')
      await settleNetwork()
    })

    it('ends the session when it refuses, and says first what is missing', async () => {
      says(2, '第一个问题。', [1_500, 2_500], 'zh')
      await hears(3, '谁', [['谁', 3_000, 3_300]])
      translator.requests[0].fail('refused')
      await settleNetwork()
      expect(live.log).toEqual([
        'gap not-translated',
        'gap not-translated',
        'gap not-recognized',
        'failed translation_refused'
      ])
      expect(live.gaps.slice(0, 2)).toEqual([
        { fromMs: 0, toMs: 1_000, reason: 'not-translated' },
        { fromMs: 1_500, toMs: 2_500, reason: 'not-translated' }
      ])
      expect(live.gaps.at(-1)).toEqual({ fromMs: 3_000, toMs: 4_000, reason: 'not-recognized' })
      expect(captions()).toEqual([
        { source: '我们开始吧。', translation: '', final: true },
        { source: '第一个问题。', translation: '', final: true },
        { source: '', translation: '', final: true }
      ])
      expect(translator.requests).toHaveLength(2)
    })

    it('tries a clause once more after two seconds, and then goes on without it', async () => {
      translator.latest.fail('passing')
      await settleNetwork()
      await live.wait(1_500)
      expect(translator.requests).toHaveLength(1)
      await live.wait(500)
      expect(translator.texts).toEqual(['我们开始吧。 → en', '我们开始吧。 → en'])
      translator.latest.fail('passing')
      await live.wait(5_000)
      expect(translator.requests).toHaveLength(2)
      expect(live.log).toEqual(['gap not-translated'])

      says(2, '第一个问题。', [1_500, 2_500], 'zh')
      await settleNetwork()
      translator.latest.answer('The first question.')
      await settleNetwork()
      expect(captions().at(-1)).toMatchObject({ translation: 'The first question.', final: true })
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 1_000, reason: 'not-translated' }])
    })

    it('does not repeat what the model cannot translate', async () => {
      translator.latest.fail('unsuitable')
      await live.wait(5_000)
      expect(translator.requests).toHaveLength(1)
      expect(live.log).toEqual(['gap not-translated'])
    })

    it('ends at the translation deadline while the next attempt is still pending', async () => {
      translator.latest.fail('passing')
      await settleNetwork()
      await live.listen(2_000)
      expect(translator.requests).toHaveLength(2)
      await live.listen(57_900)
      expect(live.log).not.toContain('failed translation_unavailable')
      await live.listen(100)
      expect(live.log.at(-1)).toBe('failed translation_unavailable')
      expect(live.gaps).toContainEqual({ fromMs: 0, toMs: 1_000, reason: 'not-translated' })
      const sent = service.latest.soundMs
      await live.listen(1_000)
      expect(service.latest.soundMs).toBe(sent)
    })

    it('keeps listening past the deadline when a later clause succeeds', async () => {
      translator.latest.fail('unsuitable')
      await settleNetwork()
      await live.listen(20_000)
      says(2, '还在吗？', [4_000, 4_900], 'zh')
      await settleNetwork()
      translator.latest.answer('Are you still there?')
      await settleNetwork()
      await live.listen(41_000)
      expect(live.log).not.toContain('failed translation_unavailable')
      expect(captions().at(-1)).toMatchObject({ translation: 'Are you still there?', final: true })
    })
  })

  describe('a broken connection', () => {
    it('translates the fixed words, hears the rest again and shows no clause twice', async () => {
      await begin()
      await live.listen(3_000)
      await hears(1, '我们明天上午开会，讨论预', [
        ['我们', 400, 800, true],
        ['明天上午', 800, 1_500, true],
        ['开会，', 1_500, 2_000, true],
        ['讨论', 2_000, 2_400, true],
        ['预', 2_400, 2_700]
      ])
      service.latest.drop()
      await settleNetwork()
      await live.listen(500)
      await until(() => service.connections.length === 2 && service.latest.soundMs > 0)
      expect(soundRange(service.latest.sound)!.fromMs).toBe(2_400)
      service.latest.hears(1, '预算。', [['预算。', 0, 600]], { language: 'zh' })
      await settleNetwork()
      for (const { answer, text } of translator.requests) answer(`[${text}]`)
      await settleNetwork()
      for (const { answer, text } of translator.requests) answer(`[${text}]`)
      await settleNetwork()
      expect(translator.texts).toEqual(['我们明天上午开会， → en', '讨论 → en', '预算。 → en'])
      expect(live.transcript.segments.filter(({ final }) => final)).toHaveLength(live.transcript.segments.length)
      expect(captions().filter(({ source }) => source)).toMatchObject([
        { source: '我们明天上午开会，' },
        { source: '讨论' },
        { source: '预算。' }
      ])
      expect(live.gaps).toEqual([])
      expect(live.dropped).toBe(0)
    })

    it('leaves no clause without a word about it when it cannot connect again', async () => {
      await begin()
      await live.listen(2_000)
      says(1, '我们开始吧。', [0, 1_000], 'zh')
      await settleNetwork()
      service.refusal = { code: 'Arrearage', message: 'Access denied' }
      service.latest.drop()
      await live.listen(1_000)
      await until(() => live.log.includes('failed no_credit'))
      expect(live.gaps).toContainEqual({ fromMs: 0, toMs: 1_000, reason: 'not-translated' })
      expect(live.log.at(-1)).toBe('failed no_credit')
    })
  })

  describe('pause, direction and stop', () => {
    it('translates the last sentence during a pause, and keeps its caption apart from later ones', async () => {
      await begin()
      await live.listen(2_000)
      await hears(1, '等一', [['等一', 1_000, 1_500]])
      await live.run.pause()
      await until(() => service.latest.finishing)
      says(1, '等一下。', [1_000, 1_900], 'zh')
      service.latest.finish()
      await settleNetwork()
      await live.run.resume()
      await live.listen(1_000)
      await until(() => service.connections.length === 2)
      says(1, '继续。', [0, 800], 'zh')
      await settleNetwork()
      translator.requests[1].answer('Go on.')
      await settleNetwork()
      translator.requests[0].answer('Wait a moment.')
      await settleNetwork()
      expect(live.captions).toEqual([
        { source: '等一下。', translation: 'Wait a moment.', final: true, startMs: 1_000, endMs: 1_900 },
        { source: '继续。', translation: 'Go on.', final: true, startMs: 2_000, endMs: 2_800 }
      ])
      expect(live.gaps).toEqual([])
    })

    it('translates what was said before a change of direction in the old one', async () => {
      await begin([ZH_EN])
      await live.listen(2_000)
      await hears(1, '换成西', [['换成西', 1_000, 1_500]])
      await live.run.setDirections([{ source: 'zh', target: 'es' }])
      const [before] = service.connections
      await until(() => before.finishing)
      before.hears(1, '换成西班牙语。', [['换成西班牙语。', 1_000, 1_900]], { language: 'zh' })
      before.finish()
      await live.listen(1_000)
      await until(() => service.connections.length === 2)
      says(1, '好的。', [0, 800], 'zh')
      await settleNetwork()
      expect(translator.texts).toEqual(['换成西班牙语。 → en', '好的。 → es'])
      expect(service.latest.task!.parameters.language_hints).toEqual(['zh', 'es'])
    })

    it('waits for the last translation when it stops', async () => {
      await begin()
      await live.listen(2_000)
      let isStopped = false
      const stopping = live.run.stop().then(() => (isStopped = true))
      await until(() => service.latest.finishing)
      says(1, '再见。', [1_000, 1_900], 'zh')
      service.latest.finish()
      await live.wait(2_000)
      expect(isStopped).toBe(false)
      translator.latest.answer('Goodbye.')
      await stopping
      expect(captions()).toEqual([{ source: '再见。', translation: 'Goodbye.', final: true }])
      expect(live.gaps).toEqual([])
    })

    it('stops in time without a translation, also for what was said before a pause', async () => {
      await begin()
      await live.listen(2_000)
      says(1, '我们开始吧。', [0, 1_000], 'zh')
      await settleNetwork()
      await live.run.pause()
      await until(() => service.latest.finishing)
      service.latest.finish()
      await settleNetwork()
      const stopping = live.run.stop()
      await settleNetwork()
      vi.advanceTimersByTime(4_999)
      await stopping
      expect(captions()).toEqual([{ source: '我们开始吧。', translation: '', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 1_000, reason: 'not-translated' }])
    })

    it('still hears the end of a sentence when the translator fails during a stop', async () => {
      await begin()
      await live.listen(3_000)
      says(1, '我们开始吧。', [0, 1_000], 'zh')
      await settleNetwork()
      const stopping = live.run.stop()
      await until(() => service.latest.finishing)
      translator.latest.fail('refused')
      await settleNetwork()
      says(2, '再见。', [1_500, 2_500], 'zh')
      service.latest.finish()
      await stopping
      expect(captions().map(({ source }) => source)).toEqual(['我们开始吧。', '再见。'])
      expect(live.gaps.map(({ reason }) => reason)).toEqual(['not-translated', 'not-translated'])
    })

    it('says exactly from which word on something is missing when the connection breaks during a stop', async () => {
      await begin()
      await live.listen(3_000)
      const stopping = live.run.stop()
      await until(() => service.latest.finishing)
      await hears(1, '我们明天上午开会，讨论', [
        ['我们', 400, 800, true],
        ['明天上午', 800, 1_500, true],
        ['开会，', 1_500, 2_000, true],
        ['讨论', 2_000, 2_400, true]
      ])
      service.latest.drop()
      await settleNetwork()
      for (const { answer, text } of translator.requests) answer(`[${text}]`)
      await stopping
      expect(live.gaps).toEqual([{ fromMs: 2_400, toMs: 3_000, reason: 'connection-lost' }])
    })

    it('translates only the fixed words when recognition breaks during a stop', async () => {
      await begin([EN_ZH])
      await live.listen(2_000)
      await hears(1, 'see you then', [
        ['see', 200, 500, true],
        ['you', 500, 900],
        ['then', 900, 1_400]
      ])
      const stopping = live.run.stop()
      await until(() => service.latest.finishing)
      expect(translator.requests).toHaveLength(0)
      service.latest.drop()
      await settleNetwork()
      const texts = translator.texts
      for (const request of translator.requests) request.answer('看见')
      await stopping

      expect(texts).toEqual(['see → zh'])
      expect(live.gaps).toEqual([{ fromMs: 500, toMs: 2_000, reason: 'connection-lost' }])
    })

    it('asks for nothing more once the session is over', async () => {
      await begin()
      await live.listen(2_000)
      says(1, '我们开始吧。', [0, 1_000], 'zh')
      await settleNetwork()
      translator.latest.fail('passing')
      await settleNetwork()
      live.controller.abort()
      expect(translator.latest.signal.aborted).toBe(true)
      await live.wait(10_000)
      expect(translator.requests).toHaveLength(1)
      expect(service.latest.isOpen).toBe(false)
    })
  })
})
