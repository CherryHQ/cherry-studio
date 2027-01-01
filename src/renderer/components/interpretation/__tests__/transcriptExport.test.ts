import { describe, expect, it } from 'vitest'

import type { CaptionSegment, InterpretationGap } from '@shared/ai/interpretation'

import { transcriptEntries, transcriptText } from '../transcript'
import { transcriptMarkdown, transcriptSubtitles } from '../transcriptExport'
import { segment } from './captionFixtures'

const NAMES = {
  speaker: ({ speaker }: CaptionSegment) => speaker?.name,
  gap: ({ fromMs, toMs }: InterpretationGap) => `${(toMs - fromMs) / 1000} s are missing.`
}
const LIN = { id: 'lin', number: 1, name: 'Lin', match: 'matched' } as const

const said = (id: string, startMs: number, source: string, translation: string, rest: Partial<CaptionSegment> = {}) =>
  segment(id, 1, source, {
    startMs,
    final: true,
    translation: { lang: 'zh', settled: translation, tentative: '' },
    ...rest
  })
const entries = (segments: CaptionSegment[], gaps: InterpretationGap[] = []) =>
  transcriptEntries({ segments, gaps, ended: true })

describe('subtitles', () => {
  it('have a number, the time of the session and both languages, in the order of time', () => {
    const list = entries(
      [
        said('b', 3_725_004, 'Good.', '很好。', { endMs: 3_726_500 }),
        said('a', 2_000, 'The lockers run all night.', '借阅柜整晚都开着。', { endMs: 4_250, speaker: LIN })
      ],
      [{ fromMs: 5_000, toMs: 9_000, reason: 'connection-lost' }]
    )
    expect(transcriptSubtitles(list, NAMES)).toBe(
      `1
00:00:02,000 --> 00:00:04,250
Lin: The lockers run all night.
借阅柜整晚都开着。

2
01:02:05,004 --> 01:02:06,500
Good.
很好。
`
    )
  })

  it.each([
    { name: 'until the next one', next: 3_500, end: '00:00:03,500' },
    { name: 'for five seconds at most', next: 30_000, end: '00:00:07,000' },
    { name: 'for five seconds beside another that starts at the same time', next: 2_000, end: '00:00:07,000' }
  ])('last $name when nobody knows their end', ({ next, end }) => {
    const list = entries([said('a', 2_000, 'One', '一'), said('b', next, 'Two', '二')])
    expect(transcriptSubtitles(list, NAMES)).toContain(`1\n00:00:02,000 --> ${end}\n`)
  })

  it('never end before they start', () => {
    const list = entries([said('a', 2_000, 'One', '一', { endMs: 1_000 })])
    expect(transcriptSubtitles(list, NAMES)).toContain('00:00:02,000 --> 00:00:07,000')
  })

  it('leave out sentences without the chosen language, and keep counting', () => {
    const list = entries([said('a', 1_000, 'One', ''), said('b', 2_000, 'Two', '二'), said('c', 3_000, '', '三')])
    expect(transcriptSubtitles(list, NAMES, 'translation').match(/^(\d+|[一-龥]+|[A-Z]\w+)$/gm)).toEqual([
      '1',
      '二',
      '2',
      '三'
    ])
    expect(transcriptSubtitles(list, NAMES, 'original').match(/^(\d+|[一-龥]+|[A-Z]\w+)$/gm)).toEqual([
      '1',
      'One',
      '2',
      'Two'
    ])
  })

  it('stay one subtitle when the text has empty lines or looks like a time', () => {
    const list = entries([said('a', 1_000, 'One\n\n2\n00:00 --> 00:01', '')])
    expect(transcriptSubtitles(list, NAMES)).toBe('1\n00:00:01,000 --> 00:00:06,000\nOne 2 00:00 → 00:01\n')
  })
})

describe('markdown', () => {
  it('has a title, and each sentence below its time and speaker', () => {
    const list = entries(
      [said('a', 2_000, 'Good morning.', '早上好。', { speaker: LIN }), said('b', 65_000, 'Hello.', '你好。')],
      [{ fromMs: 5_000, toMs: 9_000, reason: 'connection-lost' }]
    )
    expect(transcriptMarkdown('Interpretation 2026-12-31 09:05', list, NAMES)).toBe(
      `# Interpretation 2026-12-31 09:05

**00:02 · Lin**

Good morning.

早上好。

*00:05 4 s are missing.*

**01:05**

Hello.

你好。
`
    )
    expect(transcriptMarkdown('T', list, NAMES, 'translation')).not.toContain('Good morning.')
  })

  it.each([
    ['# not a heading', '\\# not a heading'],
    ['- not a list', '\\- not a list'],
    ['2. not a list', '2\\. not a list'],
    ['2 *and* 3_4 [x](y) <b> `c`', '2 \\*and\\* 3\\_4 \\[x\\](y) \\<b\\> \\`c\\`'],
    ['Nothing to see - here. 1.5 is a number!', 'Nothing to see - here. 1.5 is a number!']
  ])('shows %s as it was said', (spoken, written) => {
    expect(transcriptMarkdown('T', entries([said('a', 0, spoken, '')]), NAMES)).toBe(`# T\n\n**00:00**\n\n${written}\n`)
  })
})

describe('plain text', () => {
  it('has both languages or only the chosen one', () => {
    const list = entries([said('a', 1_000, 'One', '一', { speaker: LIN }), said('b', 2_000, 'Two', '')])
    expect(transcriptText(list, NAMES)).toBe('00:01 Lin\nOne\n一\n\n00:02\nTwo')
    expect(transcriptText(list, NAMES, 'translation')).toBe('00:01 Lin\n一')
    expect(transcriptText(list, NAMES, 'original')).toBe('00:01 Lin\nOne\n\n00:02\nTwo')
  })
})
