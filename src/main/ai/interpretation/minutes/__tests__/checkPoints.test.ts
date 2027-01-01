import { describe, expect, it } from 'vitest'

import type { CaptionSpeaker } from '@shared/ai/interpretation'

import { checkPoint } from '../checkPoints'
import { prepareMeeting } from '../meeting'
import type { DraftPoint } from '../readAnswer'
import { plainText, shortTranscript } from './standInModel'

const mira: CaptionSpeaker = { id: 'a', number: 1, name: 'Mira', match: 'matched' }
const maybeBen: CaptionSpeaker = { id: 'b', number: 2, name: 'Ben', match: 'unsure' }
const meeting = prepareMeeting(
  shortTranscript([
    { original: 'I will send the new list by Thursday.', speaker: mira },
    {
      original: '好的，那我们买三百个，预算五万。',
      lang: 'zh',
      translation: 'Good, then we buy 300.',
      to: 'en',
      speaker: maybeBen
    },
    { original: 'Anna should call the printer, the address is print-shop.com.', speaker: maybeBen },
    { original: 'Встретимся в пятницу, нас будет двадцать.', lang: 'ru', speaker: mira },
    { original: 'Mira, could you also bring the keys?', speaker: maybeBen },
    { original: 'I call them by next Monday.', speaker: mira },
    { original: '我们定一下周五之前吧。', lang: 'zh', speaker: mira }
  ])
)
const check = (draft: Partial<DraftPoint>, language = 'en-US') => {
  const result = checkPoint(
    { section: 'tasks', text: 'Something was said', sources: [1], ...draft },
    { meeting, language, range: { context: 0, end: 7 } }
  )
  return 'point' in result ? { ...result.point, text: plainText(result.point.text) } : result
}
const accepted = (...given: Parameters<typeof check>) => {
  const result = check(...given)
  if ('problem' in result) throw new Error(result.problem)
  return result
}

describe('checkPoint', () => {
  it.each([[[]], [[8]], [[1, 9000]], [[0]], [[1.5]], [[-1]]])('fails a point with the sources %j', (sources) => {
    expect(check({ sources })).toHaveProperty('problem')
  })

  it('accepts only sentences that the model was given', () => {
    const range = { context: 2, end: 4 }
    const draft: DraftPoint = { section: 'topics', text: 'Something was said', sources: [2] }
    expect(checkPoint(draft, { meeting, language: 'en-US', range })).toHaveProperty('problem')
    expect(checkPoint({ ...draft, sources: [3] }, { meeting, language: 'en-US', range })).toHaveProperty('point')
  })

  it.each([
    ['speaks in a source', '@S1', [1], '<a>'],
    ['is named in a source', '@S1', [5], '<a>'],
    ['is called by the name of a speaker', 'Mira', [1], '<a>'],
    ['is somebody else who is named', 'Anna', [3], 'Anna'],
    ['does neither', '@S2', [1], undefined],
    ['was never mentioned', 'Peter', [1, 2, 3], undefined],
    ['is only part of another word', 'Ann', [3], undefined],
    ['is a pronoun', 'I', [1], undefined],
    ['is a speaker who does not exist', '@S7', [1], undefined]
  ])('keeps the owner only if it was said: %s', (_, owner, sources, expected) => {
    expect(plainText(accepted({ owner, sources }).owner)).toBe(expected)
  })

  it.each([
    ['as it was said', 'by Thursday', 'by Thursday', [1], 'en-US', 'by Thursday'],
    ['translated', '周四之前', 'by Thursday', [1], 'zh-CN', '周四之前'],
    ['with another day', 'by Friday', 'by Thursday', [1], 'en-US', undefined],
    ['with more than was said', 'next Thursday', 'by Thursday', [1], 'en-US', undefined],
    ['with words that were not said', 'by Friday', 'by Friday', [1], 'en-US', undefined],
    ['with words from another sentence', 'by Thursday', 'by Thursday', [2], 'en-US', undefined],
    ['without the words', 'by Thursday', undefined, [1], 'en-US', undefined],
    ['with less than was said', 'by Monday', 'by next Monday', [6], 'en-US', undefined],
    ['with half of the words', 'by Monday', 'Monday', [6], 'en-US', undefined],
    ['in other words that name no day', 'by the end of the month', 'by next Monday', [6], 'en-US', undefined],
    ['after words that only look like "next"', 'by Friday', '周五之前', [7], 'en-US', 'by Friday']
  ])('keeps the due date only if it was said: %s', (_, due, dueQuote, sources, language, expected) => {
    const point = { due: undefined, ...check({ due, dueQuote, sources }, language) }
    expect(point).toMatchObject({ text: 'Something was said', due: expected })
  })

  it.each([
    ['a number from the original', 'They have 50,000', [2]],
    ['a number from the translation', 'They buy 300', [2]],
    ['a link that was said', 'The printer is print-shop.com', [3]],
    ['a speaker of a source', '@S1 sends the list', [1]],
    ['sentence numbers that it also gives as sources', 'The list is new [1]', [1]]
  ])('keeps a point with %s', (_, text, sources) => {
    expect(check({ text, sources })).toHaveProperty('text')
  })

  it.each([
    ['a number', 'They buy 400', [2], '"400"'],
    ['a weekday', 'They meet on Monday', [1], '"Monday"'],
    ['a relative date', 'They send it tomorrow', [1], '"tomorrow"'],
    ['a speaker who took no part', '@S2 sends the list', [1], '@S2'],
    ['a speaker who does not exist', '@S7 sends the list', [1], '@S7'],
    ['a name of a speaker who took no part', 'Mira calls the printer', [3], '@S1'],
    ['a link', 'The printer is https://example.com/print', [3], 'example.com']
  ])('fails a point with %s that was not said, and says what it was', (_, text, sources, named) => {
    expect(check({ text, sources })).toMatchObject({ problem: expect.stringContaining(named), sources })
  })

  it('marks what it cannot compare instead of failing it', () => {
    expect(check({ text: 'They meet on Friday with 20 people', sources: [4] })).toMatchObject({ unverified: true })
    // One readable source is not enough, because the number may come from the other.
    expect(check({ text: 'They are 20 people', sources: [1, 4] })).toMatchObject({ unverified: true })
    expect(check({ text: 'They send the list', sources: [1] })).not.toHaveProperty('unverified')
  })

  it('takes a heading with something that was not said out of the point', () => {
    expect(check({ section: 'topics', topic: 'Budget 2031', sources: [2] })).not.toHaveProperty('topic')
    expect(plainText(accepted({ section: 'topics', topic: 'Budget', sources: [2] }).topic)).toBe('Budget')
  })

  it('gives owners and dates only to tasks, and headings only to topics', () => {
    const draft = { owner: '@S1', due: 'by Thursday', dueQuote: 'by Thursday', topic: 'List' }
    expect(check({ ...draft, section: 'decisions' })).toEqual({
      section: 'decisions',
      text: 'Something was said',
      sources: [1]
    })
  })
})
