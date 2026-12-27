import { describe, expect, it } from 'vitest'

import { isWebSearchEffortUnsupported, supportsServerToolFunctionMixing } from '../patterns/serverToolConstraints'

describe('server tool constraints', () => {
  it('ignores inherited Object.prototype keys', () => {
    expect(isWebSearchEffortUnsupported('constructor', 'minimal')).toBe(false)
    expect(isWebSearchEffortUnsupported('__proto__', 'minimal')).toBe(false)
    expect(supportsServerToolFunctionMixing('constructor')).toBe(false)
  })

  it.each(['gemini-4-carbon', 'gemini-helium', 'gemini-4-helium', 'google/gemini-4-helium'])(
    'allows provider-native tools alongside function calls for %s',
    (id) => {
      expect(supportsServerToolFunctionMixing(id)).toBe(true)
    }
  )

  it('rejects pre-3 Gemini and unlisted models', () => {
    expect(supportsServerToolFunctionMixing('gemini-2.5-pro')).toBe(false)
    expect(supportsServerToolFunctionMixing('gemini-4-unlisted')).toBe(false)
  })
})
