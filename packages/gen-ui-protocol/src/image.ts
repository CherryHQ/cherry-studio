/** Where an Image's `src` points. */
export type GenUiImageSource = { kind: 'url'; url: string } | { kind: 'file'; path: string }

/**
 * Classifies an Image's `src`, or returns undefined for one no reader may load: another scheme, or a network
 * path. Readers show the `alt` for those, and for a file they cannot reach.
 */
export function genUiImageSource(src: string): GenUiImageSource | undefined {
  if (/^https?:\/\/[^\s/?#]/i.test(src)) return { kind: 'url', url: src }
  // A single letter before the colon is a Windows drive.
  if (!src.trim() || /^\s*[a-z][a-z0-9+.-]+:/i.test(src)) return undefined
  // Windows sends the user's credentials to the host a network path names, so merely drawing one leaks them.
  if (/^[^\p{L}\p{N}.~]*[\\/]{2}/u.test(src)) return undefined
  return { kind: 'file', path: src }
}
