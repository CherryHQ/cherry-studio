import { describe, expect, it } from 'vitest'

import { ClauseSplitter, hasContent, textOf } from '../clauses'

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
    ['Hindi', ['हम', ' कल', ' मिलेंगे।', ' ठीक'], 'हम कल मिलेंगे।'],
    ['Arabic', ['هل', ' نبدأ', ' الآن؟', ' نعم'], 'هل نبدأ الآن؟'],
    ['Burmese', ['စ', 'လိုက်', 'ရအောင်။', 'ဟုတ်'], 'စလိုက်ရအောင်။'],
    ['Japanese', ['では', '始め', 'ましょう。', 'はい'], 'では始めましょう。'],
    ['Korean', ['이제', ' 시작합시다.', ' 네'], '이제 시작합시다.']
  ])('cuts after a sentence in %s', (_, texts, sentence) => {
    const spoken = texts.map((text, index) => ({ text, startMs: index }))
    expect(new ClauseSplitter().take(spoken, false).map(({ text }) => text)).toEqual([sentence])
  })

  it.each([
    // A vowel sign does not split its word.
    ['Hindi', ' नमस्ते', 10, 22],
    ['Korean', ' 안녕하세요', 10, 22],
    // Written without spaces, so the length counts in letters.
    ['Japanese', 'ありがとう', 6, 7],
    ['Thai', 'สวัสดี', 19, 20]
  ])('cuts long speech without marks in %s by its own measure', (_, word, short, long) => {
    const spoken = (count: number) => Array.from({ length: count }, (_, index) => ({ text: word, startMs: index }))
    expect(new ClauseSplitter().take(spoken(short), true)).toEqual([])
    expect(new ClauseSplitter().take(spoken(long), true)).toHaveLength(1)
  })

  it('joins stretches of Thai without a space', () => {
    const splitter = new ClauseSplitter()
    speak(splitter, 'เรา')
    speak(splitter, 'ไปกัน')
    expect(textOf(splitter.rest)).toBe('เราไปกัน')
  })

  it('ends a clause where its last word ends, if that is known', () => {
    const spoken = [
      { text: 'Good', startMs: 0, endMs: 300 },
      { text: ' morning.', startMs: 400, endMs: 1_100 }
    ]
    expect(new ClauseSplitter().take(spoken, false)[0].endMs).toBe(1_100)
  })
})

describe('cutting where someone else begins to speak', () => {
  const texts = (clauses: { text: string }[]) => clauses.map(({ text }) => text)

  it('cuts before the first word of the next speaker, known before or after the words', () => {
    const before = new ClauseSplitter()
    expect(before.beginTurn(3_050)).toEqual([])
    expect(speak(before, 'are you coming yes of course', { ends: false })).toEqual(['are you coming'])
    expect(textOf(before.rest)).toBe('yes of course')

    const after = new ClauseSplitter()
    expect(speak(after, 'are you coming yes of course', { ends: false })).toEqual([])
    expect(texts(after.beginTurn(3_050))).toEqual(['are you coming'])
    expect(textOf(after.rest)).toBe('yes of course')
  })

  it('cuts between a sentence that was left open and the next stretch', () => {
    const splitter = new ClauseSplitter()
    splitter.beginTurn(9_000)
    expect(speak(splitter, '我们需要')).toEqual([])
    expect(speak(splitter, 'I think so', { ends: false, startSeconds: 9 })).toEqual(['我们需要'])
    expect(speak(splitter, 'I think so too.', { startSeconds: 9 })).toEqual(['I think so too.'])
  })

  it('leaves clauses alone that were cut before the turn was known', () => {
    const splitter = new ClauseSplitter()
    expect(speak(splitter, '我们明天都去。好的', { ends: false })).toEqual(['我们明天都去。'])
    expect(splitter.beginTurn(3_000)).toEqual([])
    expect(textOf(splitter.rest)).toBe('好的')
  })

  it('remembers a turn for speech that does not continue the stretch', () => {
    const splitter = new ClauseSplitter()
    splitter.beginTurn(12_000)
    expect(speak(splitter.successor(), 'see you later bye', { startSeconds: 9 })).toEqual(['see you later'])
  })

  it('neither loses nor repeats a word, wherever turns are and whenever they become known', () => {
    const stretches = ['then we will go', 'to the shop, and 我们需要四十个人。And', 'now it is late']
    const spoken = stretches.join('').replace(/\s/g, '')
    for (let turnSeconds = 0; turnSeconds < 24; turnSeconds++) {
      // In the middle of each stretch and after its end.
      for (let known = 0; known < 6; known++) {
        const splitter = new ClauseSplitter()
        const heard = stretches.flatMap((text, index) => {
          const all = words(text, index * 12)
          const clauses = all.flatMap((_, word) => splitter.take(all.slice(0, word + 1), false))
          if (known === index * 2) clauses.push(...splitter.beginTurn(turnSeconds * 1_000))
          clauses.push(...splitter.take(all, true))
          if (known === index * 2 + 1) clauses.push(...splitter.beginTurn(turnSeconds * 1_000))
          return clauses
        })
        expect(
          [...heard, ...splitter.flush()]
            .map(({ text }) => text)
            .join('')
            .replace(/\s/g, '')
        ).toBe(spoken)
      }
    }
  })
})
