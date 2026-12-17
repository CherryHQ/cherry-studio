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
})
