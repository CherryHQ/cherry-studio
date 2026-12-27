import { describe, expect, it } from 'vitest'

import { TerminalCapture } from '../TerminalCapture'

describe('TerminalCapture', () => {
  it('intersects a command with retained bytes without including later output or skipping unobserved bytes', () => {
    const capture = new TerminalCapture(65536)
    expect(capture.read(100, 1024, 200)).toMatchObject({ start: 100, next: 100, data: new Uint8Array() })
    capture.append(Buffer.alloc(65536, 65))
    capture.append(Buffer.alloc(8192, 66))
    const read = capture.read(0, 65536, 65536)
    expect(read).toMatchObject({ start: 8192, next: 65536, truncated: true })
    expect(read.data.length).toBe(57344)
    expect(read.data.every((byte) => byte === 65)).toBe(true)
  })

  it('reports exact byte gaps and retains a bounded suffix', () => {
    const capture = new TerminalCapture(5)
    capture.append(Buffer.from('abc'))
    capture.append(Buffer.from('defg'))
    const read = capture.read(0, 3)
    expect(read).toEqual({ start: 2, next: 5, end: 7, truncated: true, data: Uint8Array.from(Buffer.from('cde')) })
    expect(Buffer.from(capture.read(5, 8).data).toString()).toBe('fg')
    expect(() => capture.read(8, 1)).toThrow('cursor')
  })

  it('preserves per-byte stdout/stderr provenance across >4,096 alternating runs and wrap-around truncation', () => {
    const capture = new TerminalCapture(64)
    capture.append(Buffer.from('first'), 'stdout')
    expect(capture.readSourceRun(0, 64)).toMatchObject({
      start: 0,
      next: 5,
      source: 'stdout',
      truncated: false
    })

    // Wrap around a non-multiple-of-4 ring boundary with mixed stdout/stderr bytes.
    const small = new TerminalCapture(17)
    small.append(Buffer.from('aaaa'), 'stdout')
    small.append(Buffer.from('bbbbb'), 'stderr')
    small.append(Buffer.from('cccccccccccc'), 'stdout') // total 21 -> retains [4, 21)

    const r1 = small.readSourceRun(0, 64)
    expect(r1).toMatchObject({ start: 4, next: 9, truncated: true, source: 'stderr' })
    expect(Buffer.from(r1.data).toString()).toBe('bbbbb')

    const r2 = small.readSourceRun(r1.next, 64)
    expect(r2).toMatchObject({ start: 9, next: 21, truncated: false, source: 'stdout' })
    expect(Buffer.from(r2.data).toString()).toBe('cccccccccccc')

    // >4,096 alternating 1-byte runs within capacity remain individually tagged.
    const wide = new TerminalCapture(16_384)
    for (let i = 0; i < 4200; i++) {
      wide.append(Buffer.from([65 + (i % 26)]), i % 2 === 0 ? 'stdout' : 'stderr')
    }
    let cursor = 0
    let count = 0
    while (cursor < wide.cursor) {
      const run = wide.readSourceRun(cursor, 60 * 1024)
      expect(run.data.length).toBe(1)
      expect(run.source).toBe(count % 2 === 0 ? 'stdout' : 'stderr')
      expect(run.truncated).toBe(false)
      cursor = run.next
      count++
    }
    expect(count).toBe(4200)
  })

  it('releases the backing ring while keeping the cursor and bounded read semantics', () => {
    const capture = new TerminalCapture(8)
    capture.append(Buffer.from('abcdefghij'))
    capture.release()
    capture.append(Buffer.from('ignored'))
    expect(capture.read(0, 8)).toEqual({ start: 10, next: 10, end: 10, truncated: true, data: new Uint8Array() })
    expect(capture.read(10, 8)).toEqual({ start: 10, next: 10, end: 10, truncated: false, data: new Uint8Array() })
    expect(capture.readSourceRun(0, 8)).toEqual({
      start: 10,
      next: 10,
      end: 10,
      truncated: true,
      data: new Uint8Array(),
      source: 'terminal'
    })
  })
})
