import type { RedactionCategory } from '@shared/data/types/redaction'

import type { RedactionNerEntity } from './protocol'

export interface TextWindow {
  text: string
  offset: number
}

const DEFAULT_SPECIAL_TOKENS = new Set([
  '<s>',
  '</s>',
  '<pad>',
  '<unk>',
  '<mask>',
  '[CLS]',
  '[SEP]',
  '[PAD]',
  '[UNK]',
  '[MASK]'
])

const NER_LABEL_TO_CATEGORY: Record<string, RedactionCategory> = {
  email: 'email',
  phone: 'phone',
  account: 'account',
  payment_card: 'bank_card',
  ip_address: 'ip_address',
  url: 'url',
  common_secret: 'token',
  private_address: 'address',
  private_date: 'date',
  private_person: 'person'
}

export function mapNerLabelToRedactionCategory(label: string): RedactionCategory | null {
  return NER_LABEL_TO_CATEGORY[label] ?? null
}

/**
 * Splits long text into overlapping windows along natural whitespace/newline boundaries
 * and caps the total window count so local inference latency remains bounded.
 */
export function splitTextIntoWindows(text: string, maxChars = 1000, overlapChars = 200, maxWindows = 6): TextWindow[] {
  if (!text) return []
  if (text.length <= maxChars) return [{ text, offset: 0 }]

  const windows: TextWindow[] = []
  let start = 0

  while (start < text.length && windows.length < maxWindows) {
    let end = Math.min(text.length, start + maxChars)
    if (end < text.length) {
      const searchStart = Math.max(start + Math.floor(maxChars * 0.6), start + 1)
      const slice = text.slice(searchStart, end)
      const lastNewline = slice.lastIndexOf('\n')
      const lastSpace = slice.lastIndexOf(' ')
      const breakOffset = lastNewline >= 0 ? lastNewline + 1 : lastSpace >= 0 ? lastSpace + 1 : -1
      if (breakOffset > 0) {
        end = searchStart + breakOffset
      }
    }

    windows.push({ text: text.slice(start, end), offset: start })
    if (end >= text.length) break
    start = Math.max(end - overlapChars, start + 1)
  }

  return windows
}

function normalizeSubwordToken(token: string): string {
  if (token.startsWith('\u2581')) return token.slice(1)
  if (token.startsWith('##')) return token.slice(2)
  return token
}

/**
 * Aligns SentencePiece / WordPiece token strings back to UTF-16 character spans in `text`.
 * Transformers.js 4.2 does not expose `return_offsets_mapping`, so we walk a forward cursor.
 */
export function alignTokenOffsets(
  text: string,
  tokens: readonly string[],
  specialTokens: ReadonlySet<string> = DEFAULT_SPECIAL_TOKENS
): Array<[number, number] | null> {
  const offsets: Array<[number, number] | null> = []
  const lowerText = text.toLowerCase()
  let cursor = 0

  for (const rawToken of tokens) {
    if (!rawToken || specialTokens.has(rawToken)) {
      offsets.push(null)
      continue
    }

    const piece = normalizeSubwordToken(rawToken)
    if (!piece) {
      offsets.push(null)
      continue
    }

    // Advance past whitespace before matching a new word piece.
    while (cursor < text.length && /\s/.test(text[cursor])) {
      cursor += 1
    }

    const exactIdx = text.indexOf(piece, cursor)
    if (exactIdx !== -1 && exactIdx - cursor <= 64) {
      offsets.push([exactIdx, exactIdx + piece.length])
      cursor = exactIdx + piece.length
      continue
    }

    const lowerPiece = piece.toLowerCase()
    const lowerIdx = lowerText.indexOf(lowerPiece, cursor)
    if (lowerIdx !== -1 && lowerIdx - cursor <= 64) {
      offsets.push([lowerIdx, lowerIdx + lowerPiece.length])
      cursor = lowerIdx + lowerPiece.length
      continue
    }

    offsets.push(null)
  }

  return offsets
}

function bestSoftmaxLabel(
  logits: Float32Array | readonly number[],
  rowOffset: number,
  numLabels: number
): { labelId: number; score: number } {
  let maxLogit = -Infinity
  let bestId = 0

  for (let i = 0; i < numLabels; i += 1) {
    const value = logits[rowOffset + i]
    if (value > maxLogit) {
      maxLogit = value
      bestId = i
    }
  }

  let expSum = 0
  for (let i = 0; i < numLabels; i += 1) {
    expSum += Math.exp(logits[rowOffset + i] - maxLogit)
  }

  return { labelId: bestId, score: expSum > 0 ? 1 / expSum : 0 }
}

function finalizeEntity(
  text: string,
  start: number,
  end: number,
  label: string,
  scoreSum: number,
  tokenCount: number,
  minScore: number
): RedactionNerEntity | null {
  if (tokenCount <= 0) return null
  const score = scoreSum / tokenCount
  if (score < minScore) return null

  let trimmedStart = start
  let trimmedEnd = end
  while (trimmedStart < trimmedEnd && /\s/.test(text[trimmedStart])) trimmedStart += 1
  while (trimmedEnd > trimmedStart && /\s/.test(text[trimmedEnd - 1])) trimmedEnd -= 1
  if (trimmedEnd <= trimmedStart) return null

  return {
    start: trimmedStart,
    end: trimmedEnd,
    value: text.slice(trimmedStart, trimmedEnd),
    label,
    score
  }
}

/**
 * Decodes `[1, seqLen, numLabels]` BIO token-classification logits into exact character spans.
 */
export function decodeBioLogits(
  text: string,
  offsets: ReadonlyArray<[number, number] | null>,
  logits: Float32Array | readonly number[],
  seqLen: number,
  numLabels: number,
  id2label: Record<string, string>,
  minScore = 0.5
): RedactionNerEntity[] {
  const entities: RedactionNerEntity[] = []
  let active: { label: string; start: number; end: number; scoreSum: number; count: number } | null = null

  const flushActive = () => {
    if (!active) return
    const entity = finalizeEntity(text, active.start, active.end, active.label, active.scoreSum, active.count, minScore)
    if (entity) entities.push(entity)
    active = null
  }

  const limit = Math.min(seqLen, offsets.length)
  for (let idx = 0; idx < limit; idx += 1) {
    const offset = offsets[idx]
    if (!offset) {
      flushActive()
      continue
    }

    const { labelId, score } = bestSoftmaxLabel(logits, idx * numLabels, numLabels)
    const tag = id2label[String(labelId)] ?? 'O'

    if (tag === 'O' || tag.length < 3 || (tag[1] !== '-' && tag[1] !== '_')) {
      flushActive()
      continue
    }

    const prefix = tag[0]
    const label = tag.slice(2)

    if (prefix === 'B') {
      flushActive()
      active = { label, start: offset[0], end: offset[1], scoreSum: score, count: 1 }
    } else if (prefix === 'I') {
      if (active && active.label === label) {
        active.end = Math.max(active.end, offset[1])
        active.scoreSum += score
        active.count += 1
      } else {
        // Treat an orphan I-<label> defensively as a span start.
        flushActive()
        active = { label, start: offset[0], end: offset[1], scoreSum: score, count: 1 }
      }
    } else {
      flushActive()
    }
  }

  flushActive()
  return entities
}

/**
 * Merges entity spans emitted across overlapping sliding windows, keeping the
 * highest-scoring (then longest) span when two candidates overlap.
 */
export function mergeWindowEntities(
  windowEntities: ReadonlyArray<readonly RedactionNerEntity[]>
): RedactionNerEntity[] {
  const all = windowEntities.flat()
  if (all.length <= 1) return [...all]

  const sorted = [...all].sort((a, b) => {
    const scoreDiff = b.score - a.score
    if (Math.abs(scoreDiff) > 1e-6) return scoreDiff
    const lenDiff = b.end - b.start - (a.end - a.start)
    if (lenDiff !== 0) return lenDiff
    return a.start - b.start
  })

  const accepted: RedactionNerEntity[] = []
  for (const candidate of sorted) {
    const overlaps = accepted.some((existing) => candidate.start < existing.end && candidate.end > existing.start)
    if (!overlaps) accepted.push(candidate)
  }

  return accepted.sort((a, b) => a.start - b.start)
}
