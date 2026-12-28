const MAX_TEXT_CACHE_ENTRIES = 2000
const textLayoutCache = new Map<string, readonly string[]>()
const ELLIPSIS = '…'

function setCachedLines(key: string, lines: readonly string[]): readonly string[] {
  if (textLayoutCache.size >= MAX_TEXT_CACHE_ENTRIES) {
    const oldestKey = textLayoutCache.keys().next().value
    if (oldestKey !== undefined) textLayoutCache.delete(oldestKey)
  }
  textLayoutCache.set(key, lines)
  return lines
}

function splitGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    return Array.from(segmenter.segment(text), (entry) => entry.segment)
  }
  return Array.from(text)
}

function fitWithEllipsis(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (ctx.measureText(text).width <= maxWidth) return text

  const ellipsisWidth = ctx.measureText(ELLIPSIS).width
  if (ellipsisWidth >= maxWidth) return ELLIPSIS

  const graphemes = splitGraphemes(text)
  let low = 0
  let high = graphemes.length

  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = graphemes.slice(0, mid).join('').trimEnd()
    if (ctx.measureText(candidate).width + ellipsisWidth <= maxWidth) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  return `${graphemes.slice(0, low).join('').trimEnd()}${ELLIPSIS}`
}

export function truncateSingleLine(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (!normalized || maxWidth <= 0) return ''

  const key = `${ctx.font}\0${Math.round(maxWidth)}\x011\0${normalized}`
  const cached = textLayoutCache.get(key)
  if (cached) return cached[0] ?? ''

  const fitted = fitWithEllipsis(ctx, normalized, maxWidth)
  setCachedLines(key, [fitted])
  return fitted
}

function isBreakableToken(char: string): boolean {
  return /\s|[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u.test(char)
}

export function wrapClampedLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): readonly string[] {
  if (!text || maxWidth <= 0 || maxLines <= 0) return []
  const normalized = text.replace(/\r\n/gu, '\n').trim()
  if (!normalized) return []

  const key = `${ctx.font}\0${Math.round(maxWidth)}\x01${maxLines}\0${normalized}`
  const cached = textLayoutCache.get(key)
  if (cached) return cached

  const lines: string[] = []
  const paragraphs = normalized.split('\n')

  for (let pIndex = 0; pIndex < paragraphs.length; pIndex += 1) {
    const paragraph = paragraphs[pIndex].trim()
    if (!paragraph) continue

    const graphemes = splitGraphemes(paragraph)
    let cursor = 0

    while (cursor < graphemes.length) {
      const isLastAllowedLine = lines.length === maxLines - 1
      if (isLastAllowedLine) {
        const remaining = [graphemes.slice(cursor).join(''), ...paragraphs.slice(pIndex + 1)]
          .filter(Boolean)
          .join(' ')
          .trim()
        lines.push(fitWithEllipsis(ctx, remaining, maxWidth))
        return setCachedLines(key, lines)
      }

      let end = cursor
      let current = ''
      let lastBreakIndex = -1

      while (end < graphemes.length) {
        const nextChar = graphemes[end]
        const candidate = current + nextChar
        if (ctx.measureText(candidate).width > maxWidth) {
          if (end === cursor) {
            end += 1
          } else if (lastBreakIndex > cursor) {
            end = lastBreakIndex
          }
          break
        }
        current = candidate
        if (isBreakableToken(nextChar)) {
          lastBreakIndex = end + 1
        }
        end += 1
      }

      const line = graphemes.slice(cursor, end).join('').trim()
      if (line) lines.push(line)
      cursor = end
      while (cursor < graphemes.length && /\s/u.test(graphemes[cursor])) {
        cursor += 1
      }
    }
  }

  return setCachedLines(key, lines)
}

export function clearTextLayoutCache(): void {
  textLayoutCache.clear()
}

export function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, r)
    return
  }
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + width, y, x + width, y + height, r)
  ctx.arcTo(x + width, y + height, x, y + height, r)
  ctx.arcTo(x, y + height, x, y, r)
  ctx.arcTo(x, y, x + width, y, r)
  ctx.closePath()
}
