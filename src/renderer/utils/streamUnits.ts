export type RevealUnit = 'letter' | 'word' | 'phrase'
export const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u
const closing = /^[，。、；：！？…）】」』》”’.,;:!?]+/u
const technical = /(?:https?:\/\/|www\.|\b\d+(?:[.,]\d+)+|\b[\w-]+\.[\w-]+)\S*/gu
export const phraseBoundary = /[,.;:!?،؛؟，。；：！？、\n]/u

export type Continuation = 'inline' | 'token' | undefined

export interface RevealChunk {
  text: string
  size: number
}

// An opening fence may have an info string. A closer allows only spaces or tabs after the marker.
export function streamFenceMarker(line: string, open: string) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
  if (!match) return
  const [, marker, suffix] = match
  if (open && (!marker.startsWith(open) || /[^ \t]/.test(suffix))) return
  return marker
}

// Only the unfinished unit crosses arrivals. Keep Markdown delimiters in the source.
export function splitStream(
  source: string,
  unit: RevealUnit,
  done: boolean,
  inFence = '',
  markdown = false,
  continuation?: Continuation
) {
  const chunks: RevealChunk[] = []
  let start = 0
  let fence = inFence
  let cursor = 0
  function emit(end: number, letters = false) {
    if (end <= start) return
    const text = source.slice(start, end)
    let size = 0
    for (const { segment } of graphemes.segment(text)) {
      if (letters) chunks.push({ text: segment, size: 1 })
      size++
    }
    if (!letters) chunks.push({ text, size })
    start = end
  }
  if (continuation && source) {
    const boundary = continuation === 'inline' ? /[`\n]/.exec(source) : /\s/.exec(source)
    cursor = boundary ? boundary.index + Number(boundary[0] === '`') : source.length
    emit(cursor, true)
    if (boundary) continuation = undefined
  }
  while (cursor < source.length) {
    const newline = source.indexOf('\n', cursor)
    const end = newline < 0 ? source.length : newline + 1
    const line = source.slice(cursor, end)
    if (markdown && newline < 0 && !done && /^ {0,3}(`{1,2}|~{1,2})$/.test(line)) break
    const marker = markdown && streamFenceMarker(line, fence)
    if (marker) {
      if (!done && (newline < 0 || (!fence && source.indexOf('\n', end) < 0))) break
      emit(end)
      fence = fence ? '' : marker
      cursor = end
      continue
    }
    if (fence) emit(end, true)
    else if (markdown && /^\s*\|/.test(line)) {
      if (newline < 0 && !done) break
      emit(end)
    } else if (unit === 'letter') emit(end, true)
    else {
      const pattern = markdown ? /`[^`\n]*`?|(?:https?:\/\/|www\.|\b\d+(?:[.,]\d+)+|\b[\w-]+\.[\w-]+)\S*/gu : technical
      const spans = Array.from(line.matchAll(pattern))
      let index = 0
      for (const { segment, index: offset } of graphemes.segment(line)) {
        const pos = cursor + offset
        if (pos < start) continue
        const span = spans[index]
        if (span && offset === span.index) {
          emit(pos)
          const value = span[0]
          emit(pos + value.length, true)
          if (!done && pos + value.length === source.length) {
            if (!value.startsWith('`')) continuation = 'token'
            else if (value.length === 1 || !value.endsWith('`')) continuation = 'inline'
          }
          index++
          continue
        }
        if (unit === 'phrase') {
          if (!done && pos === source.length - 1 && /(?:\d[.,]|https?:|\b[a-z]\.)$/i.test(line)) break
          if (phraseBoundary.test(segment)) emit(pos + segment.length)
        } else if (cjk.test(segment)) {
          emit(pos)
          const after = pos + segment.length
          if (!done && after === source.length) break
          emit(after + (closing.exec(source.slice(after))?.[0].length ?? 0))
        } else if (/\s/u.test(segment)) emit(pos + segment.length)
      }
    }
    cursor = end
  }
  if (done) emit(source.length)
  return { chunks, rest: source.slice(start), fence, continuation }
}
