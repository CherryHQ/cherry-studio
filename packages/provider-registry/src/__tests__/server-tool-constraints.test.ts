import { describe, expect, it } from 'vitest'

import { isWebSearchEffortUnsupported, supportsServerToolFunctionMixing } from '../patterns/serverToolConstraints'

describe('server tool constraints', () => {
  it('ignores inherited Object.prototype keys', () => {
    expect(isWebSearchEffortUnsupported('constructor', 'minimal')).toBe(false)
    expect(isWebSearchEffortUnsupported('__proto__', 'minimal')).toBe(false)
    expect(supportsServerToolFunctionMixing('constructor')).toBe(false)
  })
})
