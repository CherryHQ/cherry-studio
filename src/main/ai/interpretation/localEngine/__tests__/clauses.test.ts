import { describe, expect, it } from 'vitest'

import { ClauseSplitter, hasContent, spokenLanguage, textOf } from '../clauses'

/** One word per second. English words bring their own space, as they come from the recogniser. */
function words(text: string, startSeconds = 0) {
  const parts = text.match(/\p{Script=Han}\p{P}*| ?[^\s\p{Script=Han}]+/gu) ?? []
  return parts.map((part, index) => ({ text: index ? part : part.trim(), startMs: (startSeconds + index) * 1000 }))
}

/** Speaks a stretch word by word and collects the clauses in the order they were cut. */
function speak(splitter: ClauseSplitter, text: string, { ends = true, startSeconds = 0 } = {}) {
  const all = words(text, startSeconds)
  const clauses = all.flatMap((_, index) => splitter.take(all.slice(0, index + 1), false))
  if (ends) clauses.push(...splitter.take(all, true))
  return clauses.map((clause) => clause.text)
}

describe('cutting speech into clauses', () => {
  it('cuts after sentences and after long parts of a sentence', () => {
    const splitter = new ClauseSplitter()
    expect(
      speak(splitter, 'Okay, this is our agenda. Now we are developing a remote control, which you probably know. Yes')
    ).toEqual(['Okay, this is our agenda.', 'Now we are developing a remote control,', 'which you probably know.'])
    expect(textOf(splitter.rest)).toBe('Yes')
    expect(speak(new ClauseSplitter(), '好的，我们明天下午开会，大家都来。然后')).toEqual([
      '好的，我们明天下午开会，',
      '大家都来。'
    ])
  })

  it('cuts a clause as soon as its last word arrives, not with the next one', () => {
    const splitter = new ClauseSplitter()
    expect(splitter.take(words('大家明天都来。'), false).map(({ text }) => text)).toEqual(['大家明天都来。'])
    expect(splitter.rest).toEqual([])
  })

  it('gives a clause the times of its first and last word', () => {
    const [clause] = new ClauseSplitter().take(words('we start at noon.', 10), true)
    expect(clause).toEqual({ text: 'we start at noon.', startMs: 10_000, endMs: 13_000 })
  })

  it('joins an unfinished sentence with the next stretch of speech', () => {
    const splitter = new ClauseSplitter()
    expect(speak(splitter, "then we'll go")).toEqual([])
    expect(textOf(splitter.rest)).toBe("then we'll go")
    expect(speak(splitter, 'to the shop. And', { startSeconds: 20 })).toEqual(["then we'll go to the shop."])
    expect(textOf(splitter.rest)).toBe('And')

    expect(speak(splitter, '我们需要')).toEqual([])
    expect(speak(splitter, '四十个人。')).toEqual(['And 我们需要四十个人。'])
  })

  it('returns the rest when nobody goes on, and nothing of it again', () => {
    const splitter = new ClauseSplitter()
    speak(splitter, 'we want it to be original')
    expect(splitter.flush().map(({ text }) => text)).toEqual(['we want it to be original'])
    expect(splitter.flush()).toEqual([])
    expect(speak(splitter, 'and cheap.')).toEqual(['and cheap.'])
  })

  it('goes on in the same stretch after a rest was taken out of it', () => {
    const splitter = new ClauseSplitter()
    speak(splitter, 'as I')
    speak(splitter, 'was saying', { ends: false })
    expect(splitter.flush().map(({ text }) => text)).toEqual(['as I was saying'])
    expect(speak(splitter, 'was saying it is late.')).toEqual(['it is late.'])
  })

  it('does not wait for more speech after a short sentence', () => {
    expect(speak(new ClauseSplitter(), 'Okay.')).toEqual(['Okay.'])
    expect(speak(new ClauseSplitter(), '对。')).toEqual(['对。'])
  })

  it('cuts speech without punctuation at a length limit, but never inside a word', () => {
    const splitter = new ClauseSplitter()
    const long = Array.from({ length: 30 }, (_, index) => `word${index}`)
    const spoken = long.map((text, index) => ({ text: index ? ` ${text}` : text, startMs: index }))
    expect(splitter.take(spoken.slice(0, 22), false)).toEqual([])
    const clauses = splitter.take(spoken, true)
    expect(clauses[0].text.split(' ')).toHaveLength(22)
    expect(textOf(splitter.rest).split(' ')).toHaveLength(8)
    expect(speak(new ClauseSplitter(), '我'.repeat(40))[0]).toHaveLength(32)
  })

  it('does not take a decimal point for the end of a sentence', () => {
    const splitter = new ClauseSplitter()
    expect(splitter.take(words('it costs about 3.'), false)).toEqual([])
    expect(splitter.take(words('it costs about 3.5 euros.'), false).map(({ text }) => text)).toEqual([
      'it costs about 3.5 euros.'
    ])
  })

  it('ignores a mark that is added to a word after the cut', () => {
    const splitter = new ClauseSplitter()
    speak(splitter, 'that is it.', { ends: false })
    expect(speak(splitter, 'that is it.. We go home now.')).toEqual(['We go home now.'])
  })

  it('drops a rest of nothing but fillers', () => {
    const splitter = new ClauseSplitter()
    speak(splitter, 'Um')
    expect(hasContent(splitter.rest)).toBe(false)
    expect(splitter.flush()).toEqual([])
    expect(speak(splitter, '嗯。')).toEqual([])
    expect(hasContent(words('um, umbrella'))).toBe(true)
  })

  it.each([
    ['我们用 GitHub 吧', 'zh'],
    ['OK 好', 'en'],
    ['the word 人 means people', 'en']
  ])('takes %s for %s', (text, language) => {
    expect(spokenLanguage(text)).toBe(language)
  })
})
