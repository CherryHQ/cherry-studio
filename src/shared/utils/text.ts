/**
 * Adjust a UTF-16 slice boundary so it never falls between the two halves of a
 * surrogate pair. `slice(0, index)` with the returned value keeps astral
 * characters (emoji, extended CJK) whole instead of emitting a lone surrogate,
 * which chat APIs reject or render as a replacement character.
 *
 * Use this when a caller must keep an existing UTF-16 code-unit boundary: it
 * adjusts that boundary in place without shifting the budget to code points.
 * For a one-shot display truncation where the cap is soft, a code-point view
 * such as `[...text].slice(0, max).join('')` reads cleaner and is just as correct.
 */
export function clampSurrogateBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  const high = text.charCodeAt(index - 1)
  const low = text.charCodeAt(index)
  // A high surrogate at index-1 paired with a low surrogate at index means the
  // boundary cuts a code point in half; step back so the pair stays together.
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
    return index - 1
  }
  return index
}

// Only reverse Latin-1 decoding when C1 controls suggest mojibake and the entire byte sequence is valid UTF-8.
export function repairUtf8FromLatin1(text: string): string {
  if (!/[\u0080-\u009f]/u.test(text) || /[\u0100-\u{10ffff}]/u.test(text)) return text
  try {
    const bytes = Uint8Array.from(text, (character) => character.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return text
  }
}
