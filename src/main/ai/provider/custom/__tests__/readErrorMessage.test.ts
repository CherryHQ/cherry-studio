import { describe, expect, it } from 'vitest'

import { readErrorMessage } from '../readErrorMessage'

const endsWithLoneHighSurrogate = (value: string) => {
  const last = value.charCodeAt(value.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

describe('readErrorMessage', () => {
  it('keeps a surrogate pair intact when truncating a long non-JSON body', async () => {
    const body = 'a'.repeat(299) + '😀' + 'tail'
    const message = await readErrorMessage(new Response(body, { status: 502 }))

    expect(endsWithLoneHighSurrogate(message)).toBe(false)
    expect(message).toBe('a'.repeat(299))
  })

  it('still truncates a non-JSON body to 300 code units', async () => {
    const body = 'a'.repeat(299) + 'b' + 'tail'
    const message = await readErrorMessage(new Response(body, { status: 502 }))

    expect(message).toBe('a'.repeat(299) + 'b')
  })
})
