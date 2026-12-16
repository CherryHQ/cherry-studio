import { describe, expect, it } from 'vitest'

import { splitStream } from '../streamUnits'

describe('stream boundaries', () => {
  it('keeps graphemes and CJK closing punctuation intact in word mode', () => {
    expect(splitStream('Hello 中文，你好。日本語！한국어？', 'word', true).chunks.map((c) => c.text)).toEqual([
      'Hello ',
      '中',
      '文，',
      '你',
      '好。',
      '日',
      '本',
      '語！',
      '한',
      '국',
      '어？'
    ])
    expect(splitStream('👩‍💻é', 'letter', true).chunks.map((c) => c.text)).toEqual(['👩‍💻', 'é'])
  })
  it('keeps a closing mark that arrives in the next chunk with its preceding character', () => {
    const first = splitStream('你好', 'word', false)
    expect(first.chunks.map((c) => c.text)).toEqual(['你'])
    expect(splitStream(first.rest + '。', 'word', false).chunks.map((c) => c.text)).toEqual(['好。'])
  })

  it('holds incomplete prose and releases technical tokens by letter', () => {
    const split = splitStream('First，second! 3.14 1,000 a.b https://x.y/z unfinished', 'phrase', false)
    expect(split.chunks.slice(0, 2).map((c) => c.text)).toEqual(['First，', 'second!'])
    expect(split.chunks.slice(2).every((c) => c.size === 1)).toBe(true)
    expect(split.rest).toBe(' unfinished')
    expect(splitStream('A total of 3.', 'phrase', false).rest).toBe('A total of 3.')
    expect(splitStream('Visit https:', 'phrase', false).rest).toBe('Visit https:')
  })
  it('waits for a complete first line of a split fence, then releases code by letter', () => {
    for (const prefix of ['`', '``', '```ts\nconst x = 3.14']) {
      expect(splitStream(prefix, 'word', false, '', true).chunks).toEqual([])
    }
    const first = splitStream('```ts\nlet x = 1\na.b', 'phrase', false, '', true)
    expect(first.chunks.map((c) => c.text)).toEqual(['```ts\n', ...Array.from('let x = 1\na.b')])
    const next = splitStream('\n```\nNext sentence. More', 'phrase', false, first.fence, true)
    expect(next.chunks.map((c) => c.text)).toEqual(['\n', '```\n', 'Next sentence.'])
    expect(next.rest).toBe(' More')
  })
  it('paces a fence-like body line as code until a complete closing delimiter', () => {
    const first = splitStream('~~~txt\n~~~example\na b c\n~~', 'phrase', false, '', true)
    expect(first.chunks.map((c) => c.text)).toEqual(['~~~txt\n', ...Array.from('~~~example\na b c\n')])
    const next = splitStream(first.rest + '~~ \t\r\nNext phrase. More', 'phrase', false, first.fence, true)
    expect(next.chunks.map((c) => c.text)).toEqual(['~~~~ \t\r\n', 'Next phrase.'])
    expect(next.rest).toBe(' More')
  })
  it('returns to prose after an empty fence', () => {
    const split = splitStream('```ts\n```\nNext phrase. More', 'phrase', false, '', true)
    expect(split.chunks.map((c) => c.text)).toEqual(['```ts\n', '```\n', 'Next phrase.'])
    expect(split.rest).toBe(' More')
    expect(split.fence).toBe('')
  })
  it.each([
    ['`call(', 'x.y)`'],
    ['https://x.', 'y/z']
  ])('keeps %s in letter mode across arrivals', (first, last) => {
    const prefix = splitStream(first, 'phrase', false, '', true)
    const suffix = splitStream(last + ' next phrase', 'phrase', false, '', true, prefix.continuation)
    expect(suffix.chunks.map((c) => c.text)).toEqual(Array.from(last))
    expect(suffix.rest).toBe(' next phrase')
  })
  it('treats pipes and fence markers after prose as ordinary inline content', () => {
    const pipe = splitStream('|B means ', 'word', false, '', true, undefined, null)
    expect(pipe.chunks.map((c) => c.text)).toEqual(['|B ', 'means '])
    const inline = splitStream('```inline``` next\nplain word ', 'word', false, '', true, undefined, null)
    expect(inline.fence).toBe('')
    expect(inline.chunks.at(-1)?.text).toBe('word ')
  })

  it('counts only emitted indentation when matching fences and tables across chunks', () => {
    const indent = splitStream('text\n  ', 'word', false, '', true)
    expect(indent.linePrefix).toBe('  ')
    const code = splitStream(' ```ts\ncode\n', 'word', false, '', true, undefined, indent.linePrefix)
    expect(code.fence).toBe('```')
    expect(code.linePrefix).toBe('')
    const spaces = splitStream('  | City | Name', 'word', false, '', true, undefined, indent.linePrefix)
    expect(spaces.rest).toBe('  | City | Name')
    expect(spaces.linePrefix).toBe('  ')
    const deep = splitStream('  ', 'word', false, '', true, undefined, indent.linePrefix)
    expect(deep.linePrefix).toBe('\t')
    expect(splitStream('```ts\ncode\n', 'word', false, '', true, undefined, deep.linePrefix).fence).toBe('')
    expect(splitStream('| City | Name', 'word', false, '', true, undefined, deep.linePrefix).rest).toBe('| City | Name')
    expect(splitStream('word ', 'word', false, '', true, undefined, deep.linePrefix).linePrefix).toBeNull()
  })

  it('holds a table header until its first complete line', () => {
    expect(splitStream('| City | Name', 'word', false, '', true).chunks).toEqual([])
    expect(splitStream('| City | Name |\n', 'word', false, '', true).rest).toBe('')
  })
})
