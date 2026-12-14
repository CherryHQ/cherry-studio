import { describe, expect, it } from 'vitest'

import { TerminalCapture } from '../TerminalCapture'

describe('TerminalCapture', () => {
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
