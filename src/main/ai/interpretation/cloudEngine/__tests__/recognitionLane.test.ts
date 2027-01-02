import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EN_ZH, ZH_EN } from '../../__tests__/interpretationHarness'
import { CloudLane } from '../CloudLane'
import type { Utterance } from '../cloudLink'
import { openQwenAsrLink } from '../qwen/qwenAsrLink'
import { KEY, settleNetwork, soundRange, until, useEngineTime } from './cloudEngineHarness'
import { QwenAsrStandIn } from './qwenAsrStandIn'

const CHUNK_MS = 100
const FRAMES = CHUNK_MS * 16

describe('a lane whose service only recognises', () => {
  let service: QwenAsrStandIn
  let lane: CloudLane
  let controller: AbortController
  let heard: Utterance[]
  let log: string[]
  let frame: number

  /** The last state of each utterance, without those that ended empty. */
  const captions = () =>
    [...new Map(heard.map((utterance) => [utterance.id, utterance])).values()]
      .filter(({ original }) => original)
      .map(({ original, originalState, startMs, endMs }) => ({ original, originalState, startMs, endMs }))

  /** Each sample is the number of its chunk, so that every part can be recognised. */
  const hear = () => {
    lane.write({ startFrame: frame, samples: new Float32Array(FRAMES).fill((frame / FRAMES + 1) / 1_000) })
    frame += FRAMES
  }
  const listen = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += CHUNK_MS) {
      hear()
      vi.advanceTimersByTime(CHUNK_MS)
      if (passed % 500 === 0) await settleNetwork()
    }
    await settleNetwork()
  }
  const reconnect = async () => {
    const { length } = service.connections
    vi.advanceTimersByTime(0)
    await until(() => service.connections.length > length && !!service.latest.task)
    await settleNetwork()
  }

  beforeEach(async () => {
    useEngineTime()
    service = await QwenAsrStandIn.open()
    controller = new AbortController()
    heard = []
    log = []
    frame = 0
    lane = new CloudLane(
      'lane',
      [ZH_EN, EN_ZH],
      {
        // Lanes only ask whether there is one.
        translator: {
          translate: async () => '',
          afterFailure: () => 'skip',
          unavailable: Promise.withResolvers<void>().promise,
          dispose: () => {}
        },
        open: (directions, ...rest) =>
          openQwenAsrLink(
            { url: service.url, key: KEY },
            directions.map(({ source }) => source),
            ...rest
          )
      },
      {
        utterance: (utterance) => heard.push(utterance),
        progress: () => {},
        down: () => log.push('down'),
        up: () => log.push('up'),
        lost: ({ fromMs, toMs }, reason) => log.push(`${reason} ${fromMs}-${toMs}`),
        failed: (failure) => log.push(failure)
      },
      controller.signal
    )
    await lane.start()
  })

  afterEach(async () => {
    controller.abort()
    await service.close()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('keeps the fixed words of a broken sentence and sends the rest again', async () => {
    await listen(3_000)
    service.latest.hears(1, '我们明天开会讨论', [
      ['我们', 400, 800, true],
      ['明天', 800, 1_500, true],
      ['开会', 1_500, 2_100],
      ['讨论', 2_100, 2_700]
    ])
    await settleNetwork()
    service.latest.drop()
    await settleNetwork()
    expect(captions()).toEqual([{ original: '我们明天', originalState: 'complete', startMs: 400, endMs: 1_500 }])

    await reconnect()
    await listen(500)
    expect(soundRange(service.latest.sound)).toEqual({ fromMs: 1_500, toMs: 3_500 })
    service.latest.hears(
      1,
      '开会讨论。',
      [
        ['开会', 0, 600],
        ['讨论。', 600, 1_200]
      ],
      { language: 'zh' }
    )
    await settleNetwork()
    expect(captions()).toEqual([
      { original: '我们明天', originalState: 'complete', startMs: 400, endMs: 1_500 },
      { original: '开会讨论。', originalState: 'complete', startMs: 1_500, endMs: 2_700 }
    ])
    expect(heard.at(-1)!.words).toMatchObject([
      { startMs: 1_500, endMs: 2_100 },
      { startMs: 2_100, endMs: 2_700 }
    ])
    expect(log).toEqual(['up', 'down', 'up'])
  })

  it('sends a sentence again from shortly before its start if none of its words is fixed', async () => {
    await listen(6_000)
    service.latest.hears(1, 'Yes.', [['Yes.', 300, 700]], { language: 'en' })
    service.latest.hears(2, '好的', [['好的', 4_000, 4_600]])
    await settleNetwork()
    service.latest.drop()
    await settleNetwork()
    await reconnect()
    expect(soundRange(service.latest.sound)).toEqual({ fromMs: 3_000, toMs: 6_000 })
    expect(captions().map(({ original }) => original)).toEqual(['Yes.'])
    expect(log).toEqual(['up', 'down', 'up'])
  })

  it('never sends again what belongs to a sentence that has ended', async () => {
    await listen(2_000)
    service.latest.hears(1, 'Yes.', [['Yes.', 300, 1_200]], { language: 'en' })
    service.latest.hears(2, '好', [['好', 1_400, 1_600]])
    await settleNetwork()
    service.latest.drop()
    await settleNetwork()
    await reconnect()
    expect(soundRange(service.latest.sound)).toEqual({ fromMs: 1_200, toMs: 2_000 })
  })

  it('reports the part of a long unfixed sentence that it no longer holds', async () => {
    await listen(15_000)
    service.latest.hears(1, 'สวัสดี', [['สวัสดี', 2_000, 14_000]])
    await settleNetwork()
    service.latest.drop()
    await settleNetwork()
    await reconnect()
    expect(soundRange(service.latest.sound)).toEqual({ fromMs: 5_000, toMs: 15_000 })
    expect(log).toEqual(['up', 'down', 'connection-lost 1000-5000', 'up'])
  })

  it('says nothing about a break in silence, and does not call the silence before it lost', async () => {
    await listen(9_000)
    service.latest.drop()
    await settleNetwork()
    await reconnect()
    expect(soundRange(service.latest.sound)).toEqual({ fromMs: 0, toMs: 9_000 })
    expect(log).toEqual(['up', 'up'])

    await listen(2_000)
    service.refusal = { status: 503 }
    service.latest.drop()
    await settleNetwork()
    await listen(14_000)
    service.refusal = undefined
    await listen(20_000)
    await until(() => log.at(-1) === 'up')
    expect(log.slice(2)).toEqual(['down', expect.stringMatching(/^connection-lost 10000-/), 'up'])
  })

  it('leaves no sound out when it breaks again before the service has answered', async () => {
    await listen(1_000)
    service.refusal = { status: 503 }
    service.latest.drop()
    await settleNetwork()
    await listen(13_000)
    service.refusal = undefined
    while (service.connections.length < 2) await listen(CHUNK_MS)
    service.latest.frozen = true
    await listen(2_500)
    const againFromMs = soundRange(service.latest.sound)!.fromMs

    service.refusal = { status: 503 }
    service.latest.drop()
    await settleNetwork()
    await listen(12_000)
    service.refusal = undefined
    await listen(20_000)
    await until(() => log.at(-1) === 'up')
    const { fromMs } = soundRange(service.latest.sound)!
    expect(log.slice(1)).toEqual([
      'down',
      `connection-lost 0-${againFromMs}`,
      'up',
      'down',
      `connection-lost ${againFromMs}-${fromMs}`,
      'up'
    ])
  })

  it('keeps the fixed words on an interrupted finish and reports the rest', async () => {
    await listen(3_000)
    service.latest.hears(1, 'see you then', [
      ['see', 200, 500, true],
      ['you', 500, 900],
      ['then', 900, 1_400]
    ])
    await settleNetwork()
    const finished = lane.finish(4_000)
    await settleNetwork()
    service.latest.drop()
    await finished
    expect(captions()).toEqual([{ original: 'see', originalState: 'complete', startMs: 200, endMs: 500 }])
    expect(log).toEqual(['up', 'connection-lost 500-3000'])
  })

  it('reports the open sentence as missing when the service never fixes its words', async () => {
    await listen(2_000)
    service.latest.hears(1, '再见', [['再见', 1_000, 1_800]])
    await settleNetwork()
    const finished = lane.finish(4_000)
    await settleNetwork()
    vi.advanceTimersByTime(4_000)
    await finished
    expect(captions()).toEqual([])
    expect(log).toEqual(['up', 'not-recognized 1000-2000'])
  })
})
