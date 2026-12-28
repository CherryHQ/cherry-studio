import { describe, expect, it } from 'vitest'

import { hasImageTransport, resolveImageTransport } from '../imageTransportRegistry'

describe('imageTransportRegistry', () => {
  it('recognizes registered providers and rejects unknown ids', () => {
    expect(hasImageTransport('dashscope', 'qwen-image')).toBe(true)
    expect(hasImageTransport('unknown-provider', 'qwen-image')).toBe(false)
  })

  it('treats Object.prototype keys as unknown providers instead of throwing', () => {
    for (const providerId of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(hasImageTransport(providerId, 'qwen-image')).toBe(false)
      expect(resolveImageTransport(providerId, 'qwen-image', {})).toBeNull()
    }
  })
})
