/** First letter or digit of a name, for icon-less tiles. */
export function getMonogram(name: string): string {
  return ([...name.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '?').toLocaleUpperCase()
}
