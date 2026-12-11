import type { ChatMessageStyle } from '@shared/data/preference/preferenceTypes'

/**
 * Message chrome display options (Refs #12917, spec:
 * .agents/notes/proposed/feature/2026-11-28-message-chrome-display-options.md).
 */

export type MessageChromeSide = 'user' | 'assistant'

/**
 * Effective message background fill. `null` follows the current message style
 * (Plain: no fill on either side; Bubble: user fill only). An explicit
 * true/false wins across style changes until reset to `null`.
 */
export function resolveMessageBackgroundFill(
  preference: boolean | null,
  messageStyle: ChatMessageStyle,
  side: MessageChromeSide
): boolean {
  if (preference !== null) return preference
  return messageStyle === 'bubble' && side === 'user'
}

/**
 * Data attribute applied to the message root for explicit background choices.
 * Undefined when the preference inherits the style, so stylesheet defaults
 * (and custom CSS) stay untouched.
 */
export function messageBackgroundAttribute(
  preference: boolean | null,
  messageStyle: ChatMessageStyle,
  side: MessageChromeSide
): 'on' | 'off' | undefined {
  if (preference === null) return undefined
  return resolveMessageBackgroundFill(preference, messageStyle, side) ? 'on' : 'off'
}
