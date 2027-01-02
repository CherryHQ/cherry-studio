import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InterpretationDirection } from '@shared/ai/interpretation'

import { EN_ZH, ZH_EN } from '../../__tests__/interpretationHarness'
import { KEY, liveTranslate, LiveSession, settleNetwork, soundRange, until, useEngineTime } from './cloudEngineHarness'
import { QwenStandIn, type Refusal } from './qwenStandIn'

const EN_FR = { source: 'en', target: 'fr' }
const FR_EN = { source: 'fr', target: 'en' }
const LINE_BROKE = { fromMs: expect.any(Number), toMs: expect.any(Number), reason: 'connection-lost' }

describe('CloudEngineRun with Qwen LiveTranslate', () => {
  let service: QwenStandIn
  let live: LiveSession

  const begin = async (directions: readonly InterpretationDirection[] = [ZH_EN]) => {
    live = new LiveSession(() => liveTranslate(service), directions)
    await live.run.start()
  }

  beforeEach(async () => {
    useEngineTime()
    service = await QwenStandIn.open()
  })

  afterEach(async () => {
    live?.controller.abort()
    await service.close()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  describe('captions', () => {
    it('makes one caption of an utterance, whose texts grow until both are complete', async () => {
      await begin()
      await live.listen(3_000)
      const link = service.into('en')
      link.starts('a', 400, 2)
      link.hears('a', '我们')
      link.answers('a')
      link.translates('a', 'We')
      link.hears('a', '开始吧。')
      link.stops('a', 2_600)
      link.heard('a', '我们开始吧。', 'zh')
      link.translates('a', ' can start.')
      await settleNetwork()

      expect(live.captions).toEqual([
        { source: '我们开始吧。', translation: 'We can start.', final: false, startMs: 400, endMs: 2_600 }
      ])

      link.translated('a', 'We can start.')
      await settleNetwork()
      const [caption] = live.transcript.segments
      expect(caption).toMatchObject({
        final: true,
        speaker: { match: 'none' },
        source: { lang: 'zh', settled: '我们开始吧。', tentative: '' },
        translation: { lang: 'en', settled: 'We can start.', tentative: '' }
      })
      expect(live.transcript.segments).toHaveLength(1)
      expect(live.dropped).toBe(0)
      expect(live.gaps).toEqual([])
    })

    it('waits for the original when the translation is complete first', async () => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 0)
      link.answers('a')
      link.translated('a', 'Good morning.')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '', translation: 'Good morning.', final: false }])

      link.heard('a', '早上好。', 'zh')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '早上好。', translation: 'Good morning.', final: true }])
    })

    it('corrects shown words only with the last revision', async () => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 0)
      link.hears('a', '四十')
      link.answers('a')
      link.heard('a', '十四。', 'zh')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '四十', final: false }])

      link.translated('a', 'Fourteen.')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '十四。', translation: 'Fourteen.', final: true }])
      expect(live.dropped).toBe(0)
    })

    it('tells speakers apart and keeps two utterances that overlap', async () => {
      await begin()
      await live.listen(3_000)
      const link = service.into('en')
      link.starts('a', 0, 0)
      link.hears('a', '你先说。')
      link.starts('b', 1_000, 1)
      link.hears('b', '好的。')
      link.answers('b')
      link.stops('b', 1_500)
      link.heard('b', '好的。', 'zh')
      link.translated('b', 'All right.')
      link.answers('a')
      link.stops('a', 2_000)
      link.heard('a', '你先说。', 'zh')
      link.translated('a', 'You go first.')
      await settleNetwork()

      expect(live.captions).toMatchObject([
        { source: '你先说。', translation: 'You go first.', final: true },
        { source: '好的。', translation: 'All right.', final: true }
      ])
      const [first, second] = live.transcript.segments.map(({ speaker }) => speaker!.id)
      expect(first).not.toBe(second)
    })

    it.each([
      ['was not recognised', (id: string) => service.into('en').hearsNothing(id), 'not-recognized'],
      ['was not translated', (id: string) => service.into('en').heard(id, '明天见。', 'zh'), 'not-translated']
    ] as const)('reports speech that %s, and ends its caption', async (_what, end, reason) => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 500)
      link.hears('a', '明天见。')
      link.answers('a')
      link.stops('a', 1_500)
      end('a')
      link.translated('a', '', 'failed')
      await settleNetwork()

      expect(live.captions).toMatchObject([{ source: '明天见。', translation: '', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 500, toMs: 1_500, reason }])
    })

    it('does not wait for ever for an answer', async () => {
      await begin()
      await live.listen(1_000)
      const link = service.into('en')
      link.starts('a', 0)
      link.stops('a', 800)
      link.heard('a', '有人吗？', 'zh')
      await live.listen(25_000)
      expect(live.captions).toMatchObject([{ source: '有人吗？', translation: '', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 800, reason: 'not-translated' }])

      link.answers('a')
      link.translated('a', 'Is anybody there?')
      await settleNetwork()
      expect(live.transcript.segments).toHaveLength(1)
      expect(live.dropped).toBe(0)
    })

    it('shows nothing for a noise that sounded like speech', async () => {
      await begin()
      await live.listen(1_000)
      const link = service.into('en')
      link.starts('a', 0)
      link.stops('a', 300)
      link.heard('a', '', 'zh')
      await settleNetwork()
      expect(live.events).toEqual([])
    })
  })

  describe('two directions', () => {
    it('shows each utterance only in the lane for its language, before it is over', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(4_000)
      for (const target of ['en', 'zh']) {
        const link = service.into(target)
        link.starts('a', 0)
        link.hears('a', '我们从这里开始')
        link.starts('b', 2_000)
        link.hears('b', 'Let us start over here')
      }
      await settleNetwork()

      expect(live.captions).toMatchObject([{ source: '我们从这里开始' }, { source: 'Let us start over here' }])
      const targets = live.transcript.segments.map(({ source, translation }) => [source.lang, translation.lang])
      expect(targets).toEqual([
        ['zh', 'en'],
        ['en', 'zh']
      ])
    })

    it('waits for the language when two languages look alike', async () => {
      await begin([EN_FR, FR_EN])
      await live.listen(3_000)
      const both = ['fr', 'en'].map((target) => service.into(target))
      for (const link of both) {
        link.starts('a', 0)
        link.hears('a', 'Nous commençons tout de suite')
        link.stops('a', 2_000)
      }
      await settleNetwork()
      expect(live.captions).toEqual([])

      for (const link of both) link.heard('a', 'Nous commençons tout de suite.', 'fr')
      await settleNetwork()
      expect(live.transcript.segments).toMatchObject([{ source: { lang: 'fr' }, translation: { lang: 'en' } }])
    })

    it('sends a related language where its script fits', async () => {
      await begin([EN_ZH, ZH_EN])
      await live.listen(2_000)
      for (const target of ['en', 'zh']) service.into(target).says('a', [0, 1_500], ['係呀', 'yue'], 'Yes')
      await settleNetwork()
      expect(live.transcript.segments).toMatchObject([{ source: { lang: 'yue' }, translation: { lang: 'en' } }])
    })

    it('still shows an utterance that each lane left to the other', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(2_000)
      service.into('en').says('a', [0, 1_000], ['OK', 'en'], 'OK')
      await settleNetwork()
      expect(live.captions).toEqual([])

      service.into('zh').says('x', [100, 1_000], ['欧克', 'zh'], '欧克')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: 'OK', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 1_000, reason: 'not-translated' }])
    })

    it('still shows an utterance that the other lane missed', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(2_000)
      service.into('en').says('a', [0, 1_000], ['See you tomorrow.', 'en'], 'See you tomorrow.')
      await live.listen(1_000)
      expect(live.captions).toEqual([])

      await live.listen(5_000)
      expect(live.captions).toMatchObject([{ source: 'See you tomorrow.', final: true }])
    })

    it.each([
      ['before', ['en', 'zh']],
      ['after', ['zh', 'en']]
    ])('shows what one lane understood when the other one failed %s it', async (_when, order) => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(2_000)
      for (const target of order) {
        const link = service.into(target)
        if (target === 'zh') {
          link.says('x', [100, 1_000], ['好的', 'zh'], '好的')
        } else {
          link.starts('a', 0)
          link.stops('a', 1_000)
          link.hearsNothing('a')
          link.answers('a')
          link.translated('a', '', 'failed')
        }
        await settleNetwork()
      }
      expect(live.captions).toMatchObject([{ source: '好的', translation: '好的', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 100, toMs: 1_000, reason: 'not-translated' }])
    })

    it('reports speech that neither lane understood once', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(2_000)
      for (const { target } of service.connections) {
        const link = service.into(target!)
        link.starts('a', 0)
        link.stops('a', 1_000)
        link.hearsNothing('a')
        link.answers('a')
        link.translated('a', '', 'failed')
      }
      await settleNetwork()
      expect(live.captions).toEqual([])
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 1_000, reason: 'not-recognized' }])
    })

    it('does not show an utterance again that the other lane has shown', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(2_000)
      service.into('zh').says('a', [0, 1_000], ['See you tomorrow.', 'en'], '明天见。')
      service.into('en').says('b', [100, 1_100], ['See you tomorrow.', 'en'], 'See you tomorrow.')
      await live.listen(10_000)
      expect(live.captions).toMatchObject([{ source: 'See you tomorrow.', translation: '明天见。' }])
      expect(live.gaps).toEqual([])
    })
  })

  describe('sound', () => {
    it('asks for text in the target language, and sends the sound as it is', async () => {
      await begin()
      const link = service.into('en')
      expect(link.authorization).toBe(`Bearer ${KEY}`)
      expect(link.path).not.toContain(KEY)
      expect(link.settings).toMatchObject({
        output_modalities: ['text'],
        audio: { input: { format: { type: 'pcm', sample_rate: 16_000 } } }
      })

      const samples = Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2])
      live.run.write({ startFrame: 0, samples })
      await until(() => link.sound.length === samples.length)
      const loudest = 32_767
      for (const [index, expected] of [0, 0.5, -0.5, 1, -1, 1, -1].entries()) {
        expect(link.sound[index] / loudest).toBeCloseTo(expected, 3)
      }
    })

    it('holds sound back until the service has accepted the settings', async () => {
      await begin()
      await live.run.pause()
      service.hesitates = true
      await live.run.resume()
      live.hear()
      live.hear()
      await until(() => service.connections.length === 2 && service.into('en').target === 'en')
      await settleNetwork()
      expect(service.into('en').sound).toEqual([])

      service.into('en').accept()
      await until(() => service.into('en').soundMs === 200)
      expect(service.into('en').soundTooEarly).toBe(0)
    })

    it('sends nothing more once the session has ended, and closes every connection', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(500)
      live.controller.abort()
      live.hear()
      await until(() => service.connections.every(({ isOpen }) => !isOpen))
      expect(service.connections.map(({ soundMs }) => soundMs)).toEqual([500, 500])
      await live.wait(30_000)
      expect(service.connections).toHaveLength(2)
    })
  })

  describe('a broken connection', () => {
    it('ends the open caption, sends what was not answered, and reports the rest as one gap', async () => {
      await begin()
      await live.listen(3_000)
      const first = service.into('en')
      first.starts('a', 1_000)
      first.hears('a', '第一句话说到')
      first.answers('a')
      first.translates('a', 'The first sentence')
      await live.listen(2_000)
      service.refusal = { status: 503 }
      first.drop()
      await live.listen(3_000)
      expect(live.log).toEqual(['disconnected'])
      expect(live.captions).toMatchObject([{ source: '第一句话说到', translation: 'The first sentence', final: true }])

      service.refusal = undefined
      await live.listen(10_000)
      expect(live.log).toEqual(['disconnected', 'gap connection-lost', 'connected'])
      const [gap] = live.gaps
      expect(gap.fromMs).toBe(live.captions[0].endMs)
      const second = service.into('en')
      expect(soundRange(second.sound)).toEqual({ fromMs: gap.toMs, toMs: live.nowMs })

      // The new connection counts its sound, its speakers and perhaps its IDs from the beginning.
      second.says('a', [100, 600], ['第二句', 'zh'], 'Second')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '第一句话说到' }, { source: '第二句', startMs: gap.toMs + 100 }])
      expect(live.dropped).toBe(0)
    })

    it('keeps ten seconds of sound and reports what was said before that', async () => {
      await begin()
      await live.listen(2_000)
      const first = service.into('en')
      first.starts('a', 0)
      first.hears('a', '你好')
      await settleNetwork()
      service.refusal = { status: 503 }
      first.drop()
      await live.listen(25_000)
      service.refusal = undefined
      await live.listen(15_000)

      const { fromMs, toMs } = soundRange(service.into('en').sound)!
      expect(live.gaps).toEqual([{ ...LINE_BROKE, toMs: fromMs }])
      expect(toMs).toBe(live.nowMs)
      const connectedAfterMs = live.nowMs - fromMs
      expect(connectedAfterMs).toBeLessThanOrEqual(25_000)
      expect(fromMs).toBeGreaterThan(5_000)
    })

    it('shows no words twice when it breaks before the service has answered a ping', async () => {
      await begin()
      await live.listen(700)
      const first = service.into('en')
      first.starts('a', 0)
      first.hears('a', '你好')
      first.answers('a')
      first.translates('a', 'Hello')
      await settleNetwork()
      first.drop()
      await live.listen(1_000)
      expect(service.connections).toHaveLength(2)
      expect(soundRange(service.into('en').sound)!.fromMs).toBe(700)
      expect(live.captions).toEqual([{ source: '你好', translation: 'Hello', final: true, startMs: 0, endMs: 700 }])
      // Nobody knows how much of it the words cover.
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 700, reason: 'connection-lost' }])
    })

    it('leaves no sound out when it breaks again before the service has answered', async () => {
      await begin()
      await live.listen(1_000)
      service.refusal = { status: 503 }
      service.into('en').drop()
      await live.listen(13_000)
      service.refusal = undefined
      await live.listen(2_000)
      await until(() => service.connections.length === 2)
      const second = service.into('en')
      second.frozen = true
      await live.listen(2_500)
      const [firstGap] = live.gaps
      expect(soundRange(second.sound)!.fromMs).toBe(firstGap.toMs)

      service.refusal = { status: 503 }
      second.drop()
      await live.listen(12_000)
      service.refusal = undefined
      await live.listen(20_000)
      await until(() => live.log.at(-1) === 'connected')
      expect(live.gaps).toHaveLength(2)
      expect(live.gaps[1].fromMs).toBe(firstGap.toMs)
      expect(soundRange(service.into('en').sound)!.fromMs).toBe(live.gaps[1].toMs)
    })

    it('notices a service that no longer answers, and ignores what it says later', async () => {
      await begin()
      await live.listen(12_000)
      const first = service.into('en')
      first.starts('a', 11_000)
      first.hears('a', '还在吗')
      await settleNetwork()
      first.frozen = true
      await live.listen(8_000)
      expect(live.log).toEqual(['disconnected', 'gap connection-lost', 'connected'])
      const before = live.events.length
      first.heard('a', '还在吗，能听到吗？', 'zh')
      first.says('b', [12_000, 13_000], ['太迟了', 'zh'], 'Too late')
      await settleNetwork()
      expect(live.events).toHaveLength(before)
    })

    it('reports one gap when both directions break together', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(12_000)
      for (const target of ['en', 'zh']) {
        service.into(target).starts('a', 11_000)
        service.into(target).hears('a', '我们从这里开始')
      }
      await live.listen(1_000)
      for (const link of service.connections) link.drop()
      await live.listen(3_000)
      expect(live.log).toEqual(['disconnected', 'gap connection-lost', 'connected'])
      expect(live.captions).toHaveLength(1)
    })

    it('reports no gap for a lane that only heard what the other one shows', async () => {
      await begin([ZH_EN, EN_ZH])
      await live.listen(12_000)
      for (const target of ['en', 'zh']) {
        service.into(target).starts('a', 11_000)
        service.into(target).hears('a', '我们从这里开始')
      }
      await live.listen(1_000)
      service.into('zh').drop()
      await live.listen(3_000)
      expect(live.log).toEqual(['disconnected', 'connected'])
    })

    it('connects again unnoticed when the service ends a silent connection', async () => {
      await begin()
      await live.listen(61_000)
      service.into('en').close(1007, 'no semantic result after merged audio exceeded 60s')
      await live.listen(3_000)

      expect(service.connections).toHaveLength(2)
      expect(live.events).toEqual([])
      // A sentence may have begun just before.
      expect(soundRange(service.into('en').sound)!.fromMs).toBeLessThan(61_000)
      expect(soundRange(service.into('en').sound)!.fromMs).toBeGreaterThanOrEqual(59_000)
    })

    it('counts speech as missing that was heard but not yet translated', async () => {
      await begin()
      await live.listen(12_000)
      const first = service.into('en')
      first.starts('a', 10_000)
      first.stops('a', 11_000)
      first.heard('a', '还没翻译。', 'zh')
      await settleNetwork()
      first.drop()
      await live.listen(1_000)
      expect(live.captions).toMatchObject([{ source: '还没翻译。', translation: '', final: true }])
      expect(live.gaps).toEqual([{ fromMs: 10_000, toMs: 11_000, reason: 'connection-lost' }])
      expect(soundRange(service.into('en').sound)!.fromMs).toBe(11_000)
    })

    it('does not send a sentence again that was already complete', async () => {
      await begin()
      await live.listen(12_000)
      service.into('en').says('a', [10_000, 11_800], ['说完了。', 'zh'], 'Done.')
      await settleNetwork()
      service.into('en').drop()
      await live.listen(1_000)
      expect(soundRange(service.into('en').sound)!.fromMs).toBe(11_800)
      expect(live.gaps).toEqual([])
    })

    it('connects again right after the start, however long the app has been open', async () => {
      vi.advanceTimersByTime(60 * 60_000)
      await begin()
      await live.listen(500)
      service.into('en').drop()
      await live.listen(1_000)
      expect(service.connections).toHaveLength(2)
      // Everything was sent again, so nothing is missing.
      expect(soundRange(service.into('en').sound)!.fromMs).toBe(0)
      service.into('en').says('a', [0, 500], ['刚开始。', 'zh'], 'Just started.')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '刚开始。', startMs: 0, endMs: 500 }])
      expect(live.log).toEqual([])
    })

    it('waits longer after each failure, and gives up after five minutes', async () => {
      await begin()
      await live.listen(11_000)
      service.into('en').starts('a', 10_000)
      await settleNetwork()
      service.refusal = { closeCode: 1007, reason: 'Requests rate limit exceeded, please try again later.' }
      service.into('en').drop()
      await live.wait(60_000)
      const inTheFirstMinute = service.connections.length - 1
      expect(inTheFirstMinute).toBeGreaterThan(3)
      expect(inTheFirstMinute).toBeLessThanOrEqual(7)
      expect(live.log).toEqual(['disconnected'])

      await live.wait(5 * 60_000)
      expect(live.log).toEqual(['disconnected', 'gap connection-lost', 'failed rate_limited'])
      const attempts = service.connections.length
      await live.wait(60_000)
      expect(service.connections).toHaveLength(attempts)
    })

    it('does not try again with a key that is no longer valid', async () => {
      await begin()
      await live.listen(11_000)
      service.refusal = { status: 401, body: { code: 'InvalidApiKey', message: 'Invalid API-key provided.' } }
      service.into('en').drop()
      await live.wait(30_000)
      expect(live.log.at(-1)).toBe('failed key_invalid')
      expect(service.connections).toHaveLength(1)
    })
  })

  describe('a refusal at the start', () => {
    const answers: [string, { code?: string; message: string; status: number }][] = [
      ['key_invalid', { code: 'InvalidApiKey', message: 'Invalid API-key provided.', status: 401 }],
      [
        'no_credit',
        { code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing.', status: 400 }
      ],
      [
        'no_credit',
        { code: 'AllocationQuota.FreeTierOnly', message: 'The free tier of the model has been exhausted.', status: 403 }
      ],
      ['no_credit', { code: 'Throttling.AllocationQuota', message: 'Free allocated quota exceeded.', status: 429 }],
      ['access_denied', { code: 'Model.AccessDenied', message: 'Model access denied.', status: 403 }],
      ['access_denied', { message: 'Model not found', status: 404 }],
      [
        'rate_limited',
        { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded, please try again later.', status: 429 }
      ],
      [
        'rate_limited',
        {
          code: 'insufficient_quota',
          message: 'Allocated quota exceeded, please increase your quota limit.',
          status: 429
        }
      ],
      ['connection_lost', { code: 'InternalError', message: 'Internal server error!', status: 500 }]
    ]
    const places: [string, (answer: (typeof answers)[number][1]) => Refusal][] = [
      ['a refused connection', ({ status, ...body }) => ({ status, body })],
      ['a refused connection in the other shape', ({ status, ...error }) => ({ status, body: { error } })],
      ['an error event', ({ code, message }) => ({ error: { code, message } })],
      ['a closing message', ({ message }) => ({ closeCode: 1007, reason: message })]
    ]

    for (const [place, refuse] of places) {
      it.each(answers)(`reads %s from ${place}`, async (failure, answer) => {
        service.refusal = refuse(answer)
        await expect(begin()).rejects.toMatchObject({ failure, message: failure })
      })
    }

    it('reads the status when there is nothing else', async () => {
      service.refusal = { status: 401 }
      await expect(begin()).rejects.toMatchObject({ failure: 'key_invalid' })
    })

    it('takes a key that cannot be sent for a wrong one', async () => {
      live = new LiveSession(() => liveTranslate(service, '密钥\n'), [ZH_EN])
      await expect(live.run.start()).rejects.toMatchObject({ failure: 'key_invalid' })
      expect(service.connections).toHaveLength(0)
    })

    it('gives up on a service that accepts nothing', async () => {
      service.hesitates = true
      const starting = begin()
      const result = expect(starting).rejects.toMatchObject({ failure: 'connection_lost' })
      await until(() => service.connections.length === 1)
      vi.advanceTimersByTime(10_000)
      await result
      await until(() => !service.connections[0].isOpen)
    })
  })

  describe('pause, resume and direction', () => {
    it('completes the open caption after a pause and then closes the connection', async () => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 500)
      link.hears('a', '等一下')
      await settleNetwork()
      await live.run.pause()
      live.hear()
      await until(() => link.finishing)
      expect(link.soundMs).toBe(2_000)

      link.stops('a', 2_000)
      link.heard('a', '等一下。', 'zh')
      link.answers('a')
      link.translated('a', 'Wait a moment.')
      link.finish()
      await until(() => !link.isOpen)
      expect(live.captions).toMatchObject([{ source: '等一下。', translation: 'Wait a moment.', final: true }])
      expect(live.log).toEqual([])
    })

    it('keeps the sound that arrives before the new connection is ready', async () => {
      await begin()
      await live.listen(1_000)
      await live.run.pause()
      await live.run.resume()
      const resumedAtMs = live.nowMs
      live.hear()
      live.hear()
      await until(() => service.connections.length === 2 && service.into('en').soundMs === 200)
      expect(soundRange(service.into('en').sound)).toEqual({ fromMs: resumedAtMs, toMs: resumedAtMs + 200 })

      service.into('en').says('a', [0, 200], ['继续', 'zh'], 'Go on')
      await settleNetwork()
      expect(live.captions).toMatchObject([{ source: '继续', startMs: resumedAtMs, endMs: resumedAtMs + 200 }])
    })

    it('hands over between two chunks when the direction changes', async () => {
      await begin()
      await live.listen(1_000)
      const before = service.into('en')
      before.starts('a', 0)
      before.hears('a', '换成英文')
      await live.run.setDirections([EN_ZH])
      live.hear()
      await until(() => service.find('zh')?.soundMs === 100)
      expect(soundRange(before.sound)!.toMs).toBe(soundRange(service.into('zh').sound)!.fromMs)

      before.heard('a', '换成英文。', 'zh')
      before.answers('a')
      before.translated('a', 'Switch to English.')
      before.finish()
      service.into('zh').says('a', [0, 100], ['Hello', 'en'], '你好')
      await settleNetwork()
      expect(live.captions).toMatchObject([
        { source: '换成英文。', translation: 'Switch to English.', final: true },
        { source: 'Hello', translation: '你好', final: true }
      ])
      expect(live.gaps).toEqual([])
    })

    it('uses a direction that was chosen during a pause', async () => {
      await begin()
      await live.run.pause()
      await live.run.setDirections([EN_ZH])
      await settleNetwork()
      expect(service.connections).toHaveLength(1)
      await live.run.resume()
      await until(() => service.find('zh') !== undefined)
    })

    it('says that it is disconnected when it cannot connect after a pause', async () => {
      await begin()
      await live.listen(500)
      await live.run.pause()
      service.refusal = { status: 503 }
      await live.run.resume()
      await live.listen(2_000)
      expect(live.log).toEqual(['disconnected'])
      service.refusal = undefined
      await live.listen(5_000)
      expect(live.log).toEqual(['disconnected', 'connected'])
    })
  })

  describe('stop', () => {
    it('completes the last utterance', async () => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 500)
      link.hears('a', '再见')
      await settleNetwork()
      const stopping = live.run.stop()
      await until(() => link.finishing)
      link.heard('a', '再见。', 'zh')
      link.answers('a')
      link.translated('a', 'Goodbye.')
      link.finish()
      await stopping
      expect(live.captions).toMatchObject([{ source: '再见。', translation: 'Goodbye.', final: true }])
      expect(live.gaps).toEqual([])
    })

    it('ends in time and says what is missing when the service does not answer', async () => {
      await begin()
      await live.listen(2_000)
      const link = service.into('en')
      link.starts('a', 500)
      link.hears('a', '再')
      await settleNetwork()
      link.frozen = true
      const stopping = live.run.stop()
      await settleNetwork()
      vi.advanceTimersByTime(4_999)
      await stopping
      expect(live.captions).toMatchObject([{ source: '再', final: true }])
      expect(live.gaps).toEqual([
        { fromMs: 500, toMs: 1_000, reason: 'not-translated' },
        { fromMs: 1_000, toMs: 2_000, reason: 'not-recognized' }
      ])
      await until(() => !link.isOpen)
    })

    it.each([
      ['nothing at all', undefined, 0],
      ['nothing after the last utterance', [200, 900] as [number, number], 900]
    ])('says what is missing when the service answers pings but reports %s', async (_what, spoken, fromMs) => {
      await begin()
      await live.listen(2_000)
      if (spoken) service.into('en').says('a', spoken, ['你好。', 'zh'], 'Hello.')
      await settleNetwork()
      const stopping = live.run.stop()
      await live.wait(4_999)
      await stopping
      expect(live.captions).toHaveLength(spoken ? 1 : 0)
      expect(live.gaps).toEqual([{ fromMs, toMs: 2_000, reason: 'not-recognized' }])
    })

    it('says what is missing when the connection breaks before the service has finished', async () => {
      await begin()
      await live.listen(2_200)
      const stopping = live.run.stop()
      await until(() => service.into('en').finishing)
      await settleNetwork()
      service.into('en').drop()
      await stopping
      expect(live.captions).toEqual([])
      expect(live.gaps).toEqual([{ fromMs: 0, toMs: 2_200, reason: 'connection-lost' }])
    })

    it.each([
      ['breaks', () => service.into('en').drop(), [{ fromMs: 0, toMs: 2_200, reason: 'connection-lost' }]],
      [
        'says no more',
        () => live.wait(4_999),
        [
          { fromMs: 0, toMs: 800, reason: 'not-translated' },
          { fromMs: 800, toMs: 2_200, reason: 'not-recognized' }
        ]
      ]
    ] as const)(
      'says what is missing when the original comes late and then the service %s',
      async (_what, end, gaps) => {
        await begin()
        await live.listen(2_200)
        const link = service.into('en')
        link.starts('a', 0)
        link.stops('a', 800)
        const stopping = live.run.stop()
        await until(() => link.finishing)
        await settleNetwork()
        link.heard('a', '你好。', 'zh')
        await settleNetwork()
        await end()
        await stopping
        expect(live.captions).toMatchObject([
          { source: '你好。', translation: '', final: true, startMs: 0, endMs: 800 }
        ])
        expect([...live.gaps].sort((one, other) => one.fromMs - other.fromMs)).toEqual(gaps)
      }
    )

    it.each([
      ['breaks', () => service.into('en').drop(), [{ fromMs: 1_200, toMs: 2_200, reason: 'connection-lost' }]],
      [
        'says no more',
        () => live.wait(4_999),
        [
          { fromMs: 200, toMs: 1_200, reason: 'not-translated' },
          { fromMs: 1_200, toMs: 2_200, reason: 'not-recognized' }
        ]
      ]
    ] as const)(
      'says that a sentence is cut off when its first words come late and then the service %s',
      async (_what, end, gaps) => {
        await begin()
        await live.listen(2_200)
        const link = service.into('en')
        const stopping = live.run.stop()
        await until(() => link.finishing)
        await settleNetwork()
        link.starts('a', 200)
        link.hears('a', '你好')
        link.answers('a')
        link.translates('a', 'Hello')
        await settleNetwork()
        await end()
        await stopping
        expect(live.captions).toMatchObject([{ source: '你好', translation: 'Hello', final: true }])
        expect(live.gaps).toEqual(gaps)
      }
    )

    it('says that a sentence is cut off when its end is known but the rest of its words never come', async () => {
      await begin()
      await live.listen(2_200)
      const link = service.into('en')
      link.starts('a', 0)
      link.stops('a', 1_800)
      link.hears('a', '你好')
      link.answers('a')
      link.translates('a', 'Hello')
      await settleNetwork()
      const stopping = live.run.stop()
      await until(() => link.finishing)
      link.drop()
      await stopping
      expect(live.gaps).toEqual([{ fromMs: 800, toMs: 2_200, reason: 'connection-lost' }])
    })

    it('counts only the sound since the last pause as missing', async () => {
      await begin()
      await live.listen(1_000)
      await live.run.pause()
      await until(() => service.into('en').finishing)
      service.into('en').finish()
      await settleNetwork()
      await live.run.resume()
      await live.listen(1_000)
      const stopping = live.run.stop()
      await live.wait(4_999)
      await stopping
      expect(live.gaps).toEqual([{ fromMs: 1_000, toMs: 2_000, reason: 'not-recognized' }])
    })

    it('waits no longer for a direction that has just been left', async () => {
      await begin()
      await live.listen(1_000)
      service.into('en').frozen = true
      await live.run.setDirections([EN_ZH])
      await until(() => service.connections.length === 2)
      const stopping = live.run.stop()
      await settleNetwork()
      vi.advanceTimersByTime(4_999)
      await stopping
      await until(() => service.connections.every(({ isOpen }) => !isOpen))
    })

    it('reports the gap so far while disconnected', async () => {
      await begin()
      await live.listen(2_000)
      service.into('en').starts('a', 1_000)
      await settleNetwork()
      service.refusal = { status: 503 }
      service.into('en').drop()
      await live.listen(3_000)
      await live.run.stop()
      expect(live.gaps).toEqual([{ fromMs: 1_000, toMs: 5_000, reason: 'connection-lost' }])
    })
  })

  it('writes neither the key nor any text into the log', async () => {
    const secret = { code: KEY, message: `Invalid API-key provided: ${KEY}` }
    service.refusal = { error: secret }
    await expect(begin()).rejects.toThrow(/^key_invalid$/)
    service.refusal = { status: 401, body: secret }
    await expect(begin()).rejects.toThrow(/^key_invalid$/)
    service.refusal = undefined
    await begin()
    await live.listen(1_000)
    const link = service.into('en')
    link.says('a', [0, 900], ['秘密', 'zh'], 'secret')
    link.send({ type: 'error', error: { code: '秘密', message: '秘密' } })
    link.send({ type: 'response.text.delta', delta: 'secret' })
    link.close(1011, '秘密')
    await live.listen(2_000)

    const logger = vi.mocked(mockMainLoggerService)
    const written = JSON.stringify([logger.error, logger.warn, logger.info, logger.debug].map(({ mock }) => mock.calls))
    expect(logger.warn).toHaveBeenCalled()
    for (const word of [KEY, '秘密', 'secret']) expect(written).not.toContain(word)
  })
})
