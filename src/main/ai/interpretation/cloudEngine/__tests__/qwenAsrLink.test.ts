import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CloudLink, LinkFailure, Utterance } from '../cloudLink'
import { CloudLinkError } from '../cloudLink'
import { openQwenAsrLink } from '../qwen/qwenAsrLink'
import { KEY, settleNetwork, until } from './cloudEngineHarness'
import { QwenAsrStandIn } from './qwenAsrStandIn'

describe('the link to Qwen Audio ASR', () => {
  let service: QwenAsrStandIn
  let controller: AbortController
  let heard: Utterance[]
  let answeredMs: number[]
  let ends: (LinkFailure | undefined)[]

  const open = (languages: readonly string[] = ['zh', 'en'], key = KEY): Promise<CloudLink> =>
    openQwenAsrLink(
      { url: `${service.url}/api-ws/v1/inference`, key },
      languages,
      {
        utterance: (utterance) => heard.push(utterance),
        answered: (ms) => answeredMs.push(ms),
        ended: (failure) => ends.push(failure)
      },
      controller.signal
    )
  const failureOf = async (link: Promise<CloudLink>) => {
    const error = await link.catch((reason: unknown) => reason)
    return error instanceof CloudLinkError ? error.failure : error
  }
  const pieces = ({ words }: Utterance) => words!.map(({ text, fixed }) => (fixed ? text : `(${text})`))

  beforeEach(async () => {
    service = await QwenAsrStandIn.open()
    controller = new AbortController()
    heard = []
    answeredMs = []
    ends = []
  })

  afterEach(async () => {
    controller.abort()
    await service.close()
    vi.clearAllMocks()
  })

  it('names both languages, stays open in silence and sends sound only once the task runs', async () => {
    service.hesitates = true
    const opening = open(['nb', 'fil'])
    await until(() => !!service.connections[0]?.task)
    const { latest } = service
    expect(latest.authorization).toBe(`Bearer ${KEY}`)
    expect(latest.path).toBe('/api-ws/v1/inference')
    expect(latest.task).toMatchObject({
      model: 'qwen-audio-4-asr-streaming',
      parameters: { format: 'pcm', sample_rate: 16_000, language_hints: ['no', 'tl'], heartbeat: true }
    })

    latest.accept()
    const link = await opening
    link.send(new Float32Array([0, 0.5, -1, 2]))
    await until(() => latest.sound.length === 4)
    expect(latest.sound).toEqual([0, 16_384, -32_767, 32_767])
    expect(latest.soundTooEarly).toBe(0)
  })

  it('passes on a sentence as it grows, with the time of each word', async () => {
    await open()
    service.latest.beats()
    service.latest.hears(1, '请把报', [
      ['请把', 160, 600, true],
      ['报', 600, 900]
    ])
    service.latest.hears(1, '请把报告发给罗科，', [
      ['请把', 160, 600, true],
      ['报告', 600, 1_160, true],
      ['发给', 1_160, 1_600, true],
      ['罗科，', 1_600, 2_200]
    ])
    service.latest.hears(
      1,
      '请把报告发给罗科。',
      [
        ['请把', 160, 600],
        ['报告', 600, 1_160],
        ['发给', 1_160, 1_600],
        ['罗科。', 1_600, 2_240]
      ],
      { language: 'zh' }
    )
    await until(() => heard.length === 3)

    expect(heard.map(pieces)).toEqual([
      ['请把', '(报)'],
      ['请把', '报告', '发给', '(罗科，)'],
      ['请把', '报告', '发给', '罗科。']
    ])
    expect(heard[1]).toMatchObject({ id: '1', startMs: 160, original: '请把报告发给罗科，', originalState: 'open' })
    expect(heard[1]).not.toHaveProperty('endMs')
    expect(heard[1].language).toBeUndefined()
    expect(heard[2]).toMatchObject({
      endMs: 2_240,
      language: 'zh',
      original: '请把报告发给罗科。',
      originalState: 'complete',
      translation: '',
      translationState: 'complete'
    })
    expect(heard[2].words!.at(-1)).toEqual({ text: '罗科。', startMs: 1_600, endMs: 2_240, fixed: true })
  })

  it('takes spaces from the sentence, because words come without them', async () => {
    await open()
    service.latest.hears(
      1,
      'Well, it’s 3.5 percent (or so).',
      [
        ['Well,', 0, 300],
        ['it’s', 300, 500],
        ['3.5', 500, 900],
        ['percent', 900, 1_300],
        ['or', 1_300, 1_500],
        ['so', 1_500, 1_800]
      ],
      { language: 'en' }
    )
    await until(() => heard.length === 1)
    expect(pieces(heard[0])).toEqual(['Well,', ' it’s', ' 3.5', ' percent', ' (or', ' so).'])
    expect(heard[0].original).toBe('Well, it’s 3.5 percent (or so).')
  })

  it('loses no text when words are missing or differ from the sentence', async () => {
    await open()
    service.latest.hears(
      1,
      '二十五个人到了。',
      [
        ['25', 0, 800],
        ['个人', 800, 1_200],
        ['到', 1_200, 1_500]
      ],
      {}
    )
    service.latest.hears(2, 'Nobody timed this.', [], {})
    await until(() => heard.length === 2)
    expect(pieces(heard[0])).toEqual(['二十五个人', '到了。'])
    expect(heard[0].words![0]).toMatchObject({ startMs: 0, endMs: 1_200 })
    expect(pieces(heard[1])).toEqual(['Nobody timed this.'])
  })

  it('keeps fixed words even if the service changes its mind', async () => {
    await open()
    service.latest.hears(1, '我们四十', [
      ['我们', 0, 400, true],
      ['四十', 400, 900, true]
    ])
    service.latest.hears(1, '我们十四个人', [
      ['我们', 0, 420, true],
      ['十四', 420, 930, true],
      ['个人', 930, 1_300]
    ])
    service.latest.hears(
      1,
      '我们十四个人。',
      [
        ['我们', 0, 420],
        ['十四', 420, 930],
        ['个人。', 930, 1_300]
      ],
      { language: 'zh' }
    )
    await until(() => heard.length === 3)
    expect(heard.map(pieces)).toEqual([
      ['我们', '四十'],
      ['我们', '四十', '(个人)'],
      ['我们', '四十', '个人。']
    ])
  })

  it('adds the mark that follows a word that was already fixed', async () => {
    await open()
    service.latest.hears(1, 'See you', [
      ['See', 0, 200, true],
      ['you', 200, 400, true]
    ])
    service.latest.hears(1, 'See you, then', [
      ['See', 0, 200, true],
      ['you,', 200, 410, true],
      ['then', 410, 700]
    ])
    service.latest.hears(
      1,
      'See you; then.',
      [
        ['See', 0, 200],
        ['you;', 200, 410],
        ['then.', 410, 720]
      ],
      { language: 'en' }
    )
    await until(() => heard.length === 3)
    expect(heard.map(({ original }) => original)).toEqual(['See you', 'See you, then', 'See you, then.'])
  })

  it('ends a sentence that the service left without an end, before the next one begins', async () => {
    await open()
    service.latest.hears(1, '等', [['等', 0, 300]])
    service.latest.hears(2, '好', [['好', 900, 1_100]])
    service.latest.hears(1, '等等。', [['等等。', 0, 500]], { language: 'zh' })
    await until(() => heard.length === 3)
    expect(heard.map(({ id, original, originalState, endMs }) => [id, original, originalState, endMs])).toEqual([
      ['1', '等', 'open', undefined],
      ['1', '等', 'complete', 300],
      ['2', '好', 'open', undefined]
    ])
  })

  it('treats a word as open when one before it is', async () => {
    await open()
    service.latest.hears(1, 'see you then', [
      ['see', 0, 200, true],
      ['you', 200, 400, false],
      ['then', 400, 700, true]
    ])
    await until(() => heard.length === 1)
    expect(pieces(heard[0])).toEqual(['see', '( you)', '( then)'])
  })

  it('ignores a sentence that has already ended, and a language that the service is not sure of', async () => {
    await open()
    service.latest.hears(1, 'Yes.', [['Yes.', 0, 400]], { language: 'unknown' })
    service.latest.hears(1, 'Yes', [['Yes', 0, 400]])
    service.latest.hears(2, 'Oo.', [['Oo.', 900, 1_200]], { language: 'tl' })
    await until(() => heard.length === 2)
    expect(heard.map(({ id, language }) => [id, language])).toEqual([
      ['1', undefined],
      ['2', 'fil']
    ])
  })

  it('completes the open sentence before it ends', async () => {
    const link = await open()
    link.send(new Float32Array(1_600))
    link.finish()
    await until(() => service.latest.finishing && answeredMs.length === 1)
    expect(ends).toEqual([])
    service.latest.hears(1, '好。', [['好。', 0, 90]], { language: 'zh' })
    service.latest.finish()
    await until(() => ends.length === 1)
    expect(ends).toEqual([undefined])
    expect(heard).toHaveLength(1)
    expect(answeredMs).toEqual([100])
  })

  it.each([
    ['a wrong key', { status: 401, body: { code: 'InvalidApiKey', message: `Invalid API-key ${KEY}` } }, 'key_invalid'],
    ['an account without money', { code: 'Arrearage', message: 'Access denied' }, 'no_credit'],
    ['a model that nobody may use', { code: 'AccessDenied.Unpurchased', message: '' }, 'access_denied'],
    ['too many sessions', { code: 'Throttling.RateQuota', message: '' }, 'rate_limited'],
    ['settings that it does not know', { code: 'UNSUPPORTED_FORMAT', message: 'UNSUPPORTED_FORMAT' }, 'engine_failed']
  ] as const)('says why it was turned away: %s', async (_why, refusal, failure) => {
    service.refusal = refusal
    expect(await failureOf(open())).toBe(failure)
    const logger = vi.mocked(mockMainLoggerService)
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(KEY)
  })

  it.each([
    ['breaks off', () => service.latest.drop(), 'connection_lost'],
    [
      'is ended by the service',
      () => service.latest.fail({ code: 'InternalError', message: 'request timeout after 23 seconds' }),
      'connection_lost'
    ],
    [
      'runs out of money',
      () => service.latest.fail({ code: 'Arrearage', message: 'Please make sure your account is in good standing' }),
      'no_credit'
    ]
  ] as const)('ends when a running task %s', async (_how, end, failure) => {
    await open()
    end()
    await until(() => ends.length === 1)
    expect(ends).toEqual([failure])
  })

  it('goes on after a message that it cannot read, and does not write it to the log', async () => {
    await open()
    service.latest.say('{"header":{"event":"result-generated"},"payload":{"output":{"sentence":{"text":"a secret"}}}}')
    service.latest.say('a secret')
    service.latest.hears(1, '好。', [['好。', 0, 90]], {})
    await until(() => heard.length === 1)
    const logger = vi.mocked(mockMainLoggerService)
    expect(logger.warn).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret')
  })

  it('closes the connection when the session is over', async () => {
    await open()
    controller.abort()
    await until(() => !service.latest.isOpen)
    await settleNetwork()
    expect(ends).toEqual([undefined])
  })
})
