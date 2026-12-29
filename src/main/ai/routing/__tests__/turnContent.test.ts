import { describe, expect, it } from 'vitest'

import { measureTurnBody } from '../turnContent'

const IMAGE_BYTES = 'iVBORw0KGgo'.repeat(50_000)

function bodyWithImageUrl(url: string) {
  return {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this screenshot?' },
          { type: 'image_url', image_url: { url } }
        ]
      }
    ]
  }
}

describe('measureTurnBody', () => {
  it('counts a CSV in an ordinary text block even when it starts with Data:', () => {
    const text = 'Data: name,score\n' + 'Alice,42\n'.repeat(1000)
    const body = { messages: [{ role: 'user', content: [{ type: 'text', text }] }] }

    expect(measureTurnBody(body).inputTokens).toBeGreaterThan(1000)
  })

  it('leaves mixed-case data URL media bytes out of the token count', () => {
    const mixed = measureTurnBody(bodyWithImageUrl(`DaTa:IMAGE/PNG;BASE64,${IMAGE_BYTES}`))
    const lower = measureTurnBody(bodyWithImageUrl(`data:image/png;base64,${IMAGE_BYTES}`))

    expect(mixed.sendsImages).toBe(true)
    expect(mixed.inputTokens).toBe(lower.inputTokens)
    expect(mixed.inputTokens).toBeLessThan(200)
  })
})
