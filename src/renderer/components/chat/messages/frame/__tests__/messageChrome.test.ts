import { describe, expect, it } from 'vitest'

import { messageBackgroundAttribute, resolveMessageBackgroundFill } from '../messageChrome'

/**
 * Background inheritance contract from the message chrome spec (Refs #12917):
 * null follows the message style, explicit true/false overrides it, and the
 * attribute stays absent while the preference inherits.
 */
describe('resolveMessageBackgroundFill', () => {
  it('follows the message style while the preference is null', () => {
    expect(resolveMessageBackgroundFill(null, 'plain', 'user')).toBe(false)
    expect(resolveMessageBackgroundFill(null, 'plain', 'assistant')).toBe(false)
    expect(resolveMessageBackgroundFill(null, 'bubble', 'user')).toBe(true)
    expect(resolveMessageBackgroundFill(null, 'bubble', 'assistant')).toBe(false)
  })

  it('lets an explicit choice win over the style on both sides', () => {
    expect(resolveMessageBackgroundFill(true, 'plain', 'user')).toBe(true)
    expect(resolveMessageBackgroundFill(true, 'plain', 'assistant')).toBe(true)
    expect(resolveMessageBackgroundFill(true, 'bubble', 'assistant')).toBe(true)
    expect(resolveMessageBackgroundFill(false, 'bubble', 'user')).toBe(false)
    expect(resolveMessageBackgroundFill(false, 'plain', 'user')).toBe(false)
  })
})

describe('messageBackgroundAttribute', () => {
  it('stays absent while the preference follows the style', () => {
    expect(messageBackgroundAttribute(null, 'bubble', 'user')).toBeUndefined()
    expect(messageBackgroundAttribute(null, 'plain', 'assistant')).toBeUndefined()
  })

  it('marks explicit fill and removal', () => {
    expect(messageBackgroundAttribute(true, 'plain', 'assistant')).toBe('on')
    expect(messageBackgroundAttribute(false, 'bubble', 'user')).toBe('off')
  })
})
