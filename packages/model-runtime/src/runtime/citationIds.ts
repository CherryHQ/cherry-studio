function defaultRandomUUID(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  const hex = () =>
    Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, '0')
  return `${hex()}-${hex().slice(0, 4)}-4${hex().slice(1, 4)}-${((8 + Math.random() * 4) | 0).toString(16)}${hex().slice(1, 4)}-${hex()}${hex().slice(0, 4)}`
}

export function newCitePrefix(randomUUID: () => string = defaultRandomUUID): string {
  return randomUUID().slice(0, 8)
}

export function citeId(prefix: string, index: number): string {
  return `${prefix}-${index + 1}`
}

const MARKDOWN_CODE_PATTERN = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/gm
const CITATION_MARKER_PATTERN = /([ \t]?)\[cite:[\w-]+\]/g

/** Strip internal citation markers from prose while preserving literal examples in code. */
export function stripCitationMarkers(text: string): string {
  MARKDOWN_CODE_PATTERN.lastIndex = 0
  let cursor = 0
  let result = ''
  let match: RegExpExecArray | null

  while ((match = MARKDOWN_CODE_PATTERN.exec(text)) !== null) {
    result += text.slice(cursor, match.index).replace(CITATION_MARKER_PATTERN, '')
    result += match[0]
    cursor = match.index + match[0].length
  }

  return result + text.slice(cursor).replace(CITATION_MARKER_PATTERN, '')
}
