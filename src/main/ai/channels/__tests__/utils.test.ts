import type { GrammyError as GrammyErrorType, HttpError as HttpErrorType } from 'grammy'
import { describe, expect, it, vi } from 'vitest'

import { formatChannelError, redactChannelErrorText, splitMarkdownMessage, splitMessage } from '../utils'

// Matches a lone surrogate: a high surrogate not followed by a low one, or a
// low surrogate not preceded by a high one.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('splitMessage', () => {
  it('returns the text unchanged when it fits', () => {
    expect(splitMessage('hello 😀', 100)).toEqual(['hello 😀'])
  })

  it.each([
    'if ready:\n    activate()',
    'settings:\r\n  timeout: 30',
    'first paragraph\n\n\tsecond paragraph',
    '0123456789    indented line'
  ])('preserves separators and indentation when splitting %j', (text) => {
    const chunks = splitMessage(text, 10)
    expect(chunks.join('')).toBe(text)
    expect(chunks.every((chunk) => chunk.length <= 10 && chunk.trim().length > 0)).toBe(true)
  })

  it('does not send standalone blank chunks when whitespace exceeds the message limit', () => {
    const chunks = splitMessage(`a${' '.repeat(25)}b`, 10)
    expect(chunks).toHaveLength(2)
    expect(chunks.every((chunk) => chunk.trim().length > 0 && chunk.length <= 10)).toBe(true)
  })

  it('does not split a surrogate pair when falling back to a hard cut', () => {
    // CJK text has no spaces, so the hard-cut fallback is the only option. Place
    // an emoji straddling the limit (9 CJK chars = indices 0-8, emoji at 9-10).
    const text = '字'.repeat(9) + '😀' + '文'.repeat(20)
    const chunks = splitMessage(text, 10)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(LONE_SURROGATE.test(chunk)).toBe(false)
    }
    // The emoji stays whole and is carried into the next chunk.
    expect(chunks[0]).toBe('字'.repeat(9))
    expect(chunks.join('')).toContain('😀')
  })
})

it.each([2000, 4000])('keeps fenced Python indented across %i-character messages', (limit) => {
  const lines = '    print("hello")\n'.repeat(320)
  const block = '```python\ndef hello():\n\n' + lines + '```'
  const chunks = splitMarkdownMessage(block, limit)
  expect(chunks.length).toBeGreaterThan(1)
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(limit)
    expect(chunk).toMatch(/^```(?:python)?\n[\s\S]*\n```$/)
  }
  expect(chunks.map((chunk) => chunk.replace(/^```(?:python)?\n/, '').slice(0, -3)).join('')).toBe(
    'def hello():\n\n' + lines
  )
})

describe('splitMarkdownMessage', () => {
  it.each(['c++', 'objective-c', 'ts title="demo.ts"'])(
    'keeps %s fences balanced across chunks and leaves trailing prose unwrapped',
    (info) => {
      const codeLines = 'std::cout << "hello" << std::endl;\n'.repeat(12)
      const prose = 'After code block ' + 'word '.repeat(50)
      const text = `\`\`\`${info}\n${codeLines}\`\`\`   \n\n${prose}`

      const chunks = splitMarkdownMessage(text, 200)
      expect(chunks.length).toBeGreaterThan(2)
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(200)
        expect(chunk.trim().length).toBeGreaterThan(0)
      }

      const tailChunks = chunks.slice(chunks.findIndex((chunk) => chunk.includes('After code block')))
      expect(tailChunks.length).toBeGreaterThanOrEqual(1)
      expect(tailChunks.join('')).toContain(prose)
      for (const tail of tailChunks) {
        expect(tail).not.toMatch(/^```/)
        expect(tail).not.toMatch(/\n```$/)
      }
      expect(chunks[0]).toMatch(new RegExp(`^\\\`\\\`\\\`${info.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`))
      expect(chunks[0]).toMatch(/```$/)
      expect(chunks[1]).toMatch(/^```/)
    }
  )

  it('keeps 4-backtick outer fences balanced when containing inner 3-backtick blocks', () => {
    const innerBlock = '```python\nprint("nested code block")\n```\n'.repeat(8)
    const prose = 'After outer fence ' + 'trailing '.repeat(30)
    const text = `\`\`\`\`markdown\n${innerBlock}\`\`\`\`\n\n${prose}`

    const chunks = splitMarkdownMessage(text, 200)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200)
    }

    expect(chunks[0]).toMatch(/^````markdown\n[\s\S]*\n````$/)
    expect(chunks[1]).toMatch(/^````markdown\n/)
    const tailChunks = chunks.slice(chunks.findIndex((chunk) => chunk.includes('After outer fence')))
    expect(tailChunks.join('')).toContain(prose)
    for (const tail of tailChunks) {
      expect(tail).not.toMatch(/^````/)
      expect(tail).not.toMatch(/````$/)
    }
  })

  it.each([
    '\n\n' + 'a'.repeat(25),
    '\n\n'.repeat(12) + 'a'.repeat(25),
    '    ' + 'a'.repeat(25),
    'a'.repeat(20) + '\n\n'
  ])('does not emit whitespace-only chunks for %j', (text) => {
    const chunks = splitMarkdownMessage(text, 20)
    expect(chunks.length).toBeGreaterThanOrEqual(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(20)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }
    expect(chunks.join('').trim()).toBe(text.trim())
  })

  it('preserves leading indentation on a single long line without emitting a space-only chunk', () => {
    const text = '    ' + 'a'.repeat(25)
    const chunks = splitMarkdownMessage(text, 20)
    expect(chunks).toEqual(['    ' + 'a'.repeat(16), 'a'.repeat(9)])
  })

  it('terminates within the character limit when maxLength is too small to reserve fence overhead', () => {
    const chunks = splitMarkdownMessage('```a```bc', 8)
    expect(chunks).toEqual(['```a```b', 'c'])
  })

  it('preserves opening fence indentation when reopening indented fenced code blocks', () => {
    const lines = '  print("hello")\n'.repeat(300)
    const block = '  ```python\n' + lines + '  ```'
    const chunks = splitMarkdownMessage(block, 2000)

    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000)
      expect(chunk).toMatch(/^  ```(?:python)?\n[\s\S]*\n(?:  )?```$/)
    }
    expect(chunks.map((chunk) => chunk.replace(/^  ```(?:python)?\n/, '').replace(/(?:  )?```$/, '')).join('')).toBe(
      lines
    )
  })

  it('preserves whitespace-only slices inside an open code fence', () => {
    const spaces = ' '.repeat(1992)
    const prose = 'trailing prose'
    const text = `\`\`\`js\n${spaces}x\n\`\`\`\n${prose}`
    const chunks = splitMarkdownMessage(text, 2000)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }

    const codeChunks = chunks.slice(0, -1)
    const lastChunk = chunks[chunks.length - 1]
    const lastWithoutOpener = lastChunk.replace(/^```(?:js)?\n/, '')
    expect(lastChunk).toContain(`x\n\`\`\`\n${prose}`)
    const reconstructedCode =
      codeChunks.map((chunk) => chunk.replace(/^```(?:js)?\n/, '').replace(/\n?```$/, '')).join('') +
      lastWithoutOpener.slice(0, lastWithoutOpener.indexOf('```'))
    expect(reconstructedCode).toBe(`${spaces}x\n`)
  })

  it('does not treat a mid-line split starting with backticks as a closing fence', () => {
    const longWord = 'a'.repeat(2010)
    const prose = 'trailing prose'
    const text = `\`\`\`text\n\`\`\` ${longWord}\nmore code\n\`\`\`\n${prose}`
    const chunks = splitMarkdownMessage(text, 2000)

    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }

    const longWordChunk = chunks.find((chunk) => chunk.includes('a'.repeat(100)))
    expect(longWordChunk).toMatch(/^```(?:text)?\n[\s\S]*\n```$/)

    const closingChunk = chunks[chunks.length - 1]
    expect(closingChunk).toMatch(/^```(?:text)?\n[\s\S]*more code\n```\ntrailing prose$/)
  })

  it('terminates without splitting surrogate pairs when fence overhead leaves fewer than two code units', () => {
    const text = '😀\n````\nx\n````'
    const chunks = splitMarkdownMessage(text, 11)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(11)
      expect(LONE_SURROGATE.test(chunk)).toBe(false)
    }
    expect(chunks.join('')).toBe(text)
  })
})

describe('redactChannelErrorText and formatChannelError', () => {
  it('redacts Telegram bot URL tokens, userinfo credentials, and known secret shapes', () => {
    const raw =
      'GET https://user:pass@api.telegram.org/file/bot123456:SECRET_TOKEN_abc/doc with Bearer sk-ant-1234567890123456789012345'
    const redacted = redactChannelErrorText(raw)
    expect(redacted).toContain('/file/bot<redacted>/doc')
    expect(redacted).toContain('https://<redacted>@api.telegram.org')
    expect(redacted).not.toContain('SECRET_TOKEN_abc')
    expect(redacted).not.toContain('user:pass')
    expect(redacted).not.toContain('1234567890123456789012345')
  })

  it('unwraps grammY HttpError and nested cause while preserving transport metadata', async () => {
    const { HttpError } = await vi.importActual<{ HttpError: typeof HttpErrorType }>('grammy')
    const socketErr = Object.assign(
      new Error('connect ECONNRESET https://api.telegram.org/bot999:TOP_SECRET/setMyCommands'),
      { code: 'ECONNRESET', errno: -54, syscall: 'read' }
    )
    const wrapped = new HttpError(
      "Network request for 'setMyCommands' failed!",
      new TypeError('fetch failed', { cause: socketErr })
    )

    const details = formatChannelError(wrapped)
    expect(details.errorName).toBe('HttpError')
    expect(details.errorCode).toBe('ECONNRESET')
    expect(details.errno).toBe(-54)
    expect(details.syscall).toBe('read')
    expect(details.error).toContain('ECONNRESET')
    expect(details.error).toContain('-54')
    expect(details.error).toContain('/bot<redacted>')
    expect(details.cause?.cause?.code).toBe('ECONNRESET')
    expect(JSON.stringify(details)).not.toContain('TOP_SECRET')
  })

  it('unwraps AggregateError.errors from Node fetch dual-stack failures while redacting secrets', async () => {
    const { HttpError } = await vi.importActual<{ HttpError: typeof HttpErrorType }>('grammy')
    const socketErr = Object.assign(
      new Error('connect ENETUNREACH https://api.telegram.org/bot999:TOP_SECRET/setMyCommands'),
      { code: 'ENETUNREACH', errno: -51, syscall: 'connect' }
    )
    const aggregateErr = new AggregateError([socketErr], '')
    const wrapped = new HttpError(
      "Network request for 'setMyCommands' failed!",
      new TypeError('fetch failed', { cause: aggregateErr })
    )

    const details = formatChannelError(wrapped)
    expect(details.errorName).toBe('HttpError')
    expect(details.errorCode).toBe('ENETUNREACH')
    expect(details.errno).toBe(-51)
    expect(details.syscall).toBe('connect')
    expect(details.error).toContain('ENETUNREACH')
    expect(details.error).toContain('-51')
    expect(details.error).toContain('syscall=connect')
    expect(details.error).toContain('/bot<redacted>')
    expect(details.cause?.cause?.cause?.code).toBe('ENETUNREACH')
    expect(JSON.stringify(details)).not.toContain('TOP_SECRET')
  })

  it('extracts error_code from GrammyError as statusCode', async () => {
    const { GrammyError } = await vi.importActual<{ GrammyError: typeof GrammyErrorType }>('grammy')
    const err = new GrammyError(
      "Call to 'setMyCommands' failed!",
      { ok: false, error_code: 401, description: 'Unauthorized' },
      'setMyCommands',
      {}
    )
    const details = formatChannelError(err)
    expect(details.errorName).toBe('GrammyError')
    expect(details.statusCode).toBe(401)
    expect(details.error).toContain('status=401')
  })

  it('guards against circular causes and excessive nesting depth', () => {
    const circular: Error & { cause?: unknown } = new Error('loop')
    circular.cause = circular
    const circularDetails = formatChannelError(circular)
    expect(circularDetails.cause?.message).toBe('[Circular]')

    let deep: Error & { cause?: unknown } = new Error('level-6')
    for (let i = 5; i >= 0; i--) {
      const parent: Error & { cause?: unknown } = new Error(`level-${i}`)
      parent.cause = deep
      deep = parent
    }
    const deepDetails = formatChannelError(deep)
    expect(deepDetails.cause?.cause?.cause?.cause?.message).toBe('[Truncated]')
  })
})
