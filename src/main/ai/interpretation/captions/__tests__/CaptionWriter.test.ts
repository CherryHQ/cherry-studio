import { beforeEach, describe, expect, it } from 'vitest'

import type { CaptionSegment } from '@shared/ai/interpretation'

import type { InterpretationEngineEvent } from '../../engineTypes'
import { CaptionWriter } from '../CaptionWriter'
import type { TranslationJob } from '../TranslationQueue'

let events: InterpretationEngineEvent[]
let jobs: TranslationJob[]
let writer: CaptionWriter

beforeEach(() => {
  events = []
  jobs = []
  writer = new CaptionWriter(
    {
      directions: [
        { source: 'ja', target: 'pt-BR' },
        { source: 'pt-BR', target: 'ja' }
      ],
      emit: (event) => events.push(event),
      signal: new AbortController().signal
    },
    {
      translate: async (job) => {
        jobs.push(job)
        return `[${job.text}]`
      },
      afterFailure: () => 'end'
    },
    () => {}
  )
})

const words = (...texts: string[]) => texts.map((text, index) => ({ text, startMs: index * 1000 }))
const segments = () => events.flatMap((event) => (event.type === 'segment' ? [event.segment] : []))
const latest = () => segments().at(-1) as CaptionSegment

describe('writing captions', () => {
  it('translates each clause from the language it was given with', async () => {
    writer.close({ text: '始めましょう。', startMs: 0, endMs: 900 }, 'ja')
    writer.close({ text: 'Vamos lá.', startMs: 1_000, endMs: 1_800 }, 'pt-BR')
    await writer.idle()
    expect(jobs.map(({ direction }) => direction.target)).toEqual(['pt-BR', 'ja'])
    const done = segments().filter(({ final }) => final)
    expect(done).toMatchObject([
      { id: 'clause-1', source: { lang: 'ja' }, translation: { lang: 'pt-BR', settled: '[始めましょう。]' } },
      { id: 'clause-2', source: { lang: 'pt-BR' }, translation: { lang: 'ja', settled: '[Vamos lá.]' } }
    ])
  })

  it('takes speech in any other language for its own translation', async () => {
    writer.close({ text: 'Good morning.', startMs: 0, endMs: 900 }, 'en')
    await writer.idle()
    expect(jobs).toEqual([])
    expect(latest()).toMatchObject({ final: true, translation: { lang: 'en', settled: 'Good morning.' } })
  })

  it('shows words that may still change apart from those that stay', () => {
    writer.show(words('Vamos', ' começar', ' agora'), 2, 'pt-BR')
    expect(latest()).toMatchObject({ final: false, source: { settled: 'Vamos ', tentative: 'começar agora' } })
  })

  it('goes on with the same caption when its language becomes known later', async () => {
    const spoken = words('Vamos', ' começar.', ' Agora')
    writer.show(spoken, spoken.length, 'ja')
    expect(latest()).toMatchObject({ source: { lang: 'ja', settled: '' }, translation: { lang: 'pt-BR' } })
    writer.close({ text: 'Vamos começar.', startMs: 0, endMs: 1_500 }, 'pt-BR')
    writer.show(spoken.slice(2), 0, 'pt-BR')
    await writer.idle()
    expect(segments().find(({ id, final }) => id === 'clause-1' && final)).toMatchObject({
      source: { lang: 'pt-BR', settled: 'Vamos começar.' },
      translation: { lang: 'ja', settled: '[Vamos começar.]' }
    })
    expect(segments().find(({ id }) => id === 'clause-2')?.source.settled).toBe('Agora')
  })
})
