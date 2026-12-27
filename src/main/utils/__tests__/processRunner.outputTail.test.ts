import { describe, expect, it } from 'vitest'

import { createOutputTail } from '../processRunner'

describe('createOutputTail', () => {
  it('keeps only the most recent bytes of a long stream', () => {
    const tail = createOutputTail(64)

    for (let i = 0; i < 10_000; i++) tail.append(Buffer.from(`line ${i}\n`))

    const text = tail.read()
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64)
    expect(text.endsWith('line 9999\n')).toBe(true)
    expect(text).not.toContain('line 9000\n')
  })

  it('decodes a multi-byte character split across chunks', () => {
    const tail = createOutputTail(64)
    const bytes = Buffer.from('错误：配置缺失')

    tail.append(bytes.subarray(0, 4))
    tail.append(bytes.subarray(4))

    expect(tail.read()).toBe('错误：配置缺失')
  })

  it('drops a partial character instead of garbling the start of the tail', () => {
    const tail = createOutputTail(7)

    tail.append(Buffer.from('ab错误中'))

    expect(tail.read()).toBe('误中')
  })
})
