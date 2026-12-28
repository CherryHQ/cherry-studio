import type { RedactionCategory } from '@shared/data/types/redaction'

import type { RedactionNerEntity } from './protocol'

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

// AstrLink Guard assigns each category a B/I pair in this classifier order, after O.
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

export function isRedactionLabelMap(labels: unknown): labels is Record<string, string> {
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return false
  const expected = ['O', ...Object.keys(NER_LABEL_TO_CATEGORY).flatMap((label) => [`B-${label}`, `I-${label}`])]
  const entries = Object.entries(labels)
  return (
    entries.length === expected.length &&
    entries.every(([id, tag], index) => id === String(index) && tag === expected[index])
  )
}

function normalizeSubwordToken(token: string): string {
  if (token.startsWith('\u2581')) return token.slice(1)
  if (token.startsWith('##')) return token.slice(2)
  return token
}

// A single source grapheme can expand into several tokens or contract to one code unit under NFKC.
function normalizedSourceOffsets(text: string): Array<[number, number]> {
  const offsets: Array<[number, number]> = []
  for (const { segment, index } of new Intl.Segmenter().segment(text)) {
    const normalized = segment.normalize('NFKC')
    for (let i = 0; i < normalized.length; i += 1) {
      offsets.push(segment === normalized ? [index + i, index + i + 1] : [index, index + segment.length])
    }
  }
  return offsets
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
  const normalized = text.normalize('NFKC')
  const sourceOffsets = normalized === text ? null : normalizedSourceOffsets(text)
  let cursor = 0

  for (const [index, rawToken] of tokens.entries()) {
    if (!rawToken || ((index === 0 || index === tokens.length - 1) && specialTokens.has(rawToken))) {
      offsets.push(null)
      continue
    }
    while (cursor < normalized.length && /\s/.test(normalized[cursor])) cursor += 1

    // Markdown headings and literal special tokens can be part of the user text.
    const piece = normalized.startsWith(rawToken, cursor) ? rawToken : normalizeSubwordToken(rawToken).trim()
    if (!piece) {
      offsets.push(null)
      continue
    }
    if (!normalized.startsWith(piece, cursor)) throw new Error('Incomplete redaction token alignment')
    const end = cursor + piece.length
    offsets.push(sourceOffsets ? [sourceOffsets[cursor][0], sourceOffsets[end - 1][1]] : [cursor, end])
    cursor = end
  }

  if (normalized.slice(cursor).trim()) throw new Error('Incomplete redaction token coverage')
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

  if (offsets.length !== seqLen || logits.length !== seqLen * numLabels || !logits.every(Number.isFinite)) {
    throw new Error('Invalid redaction logits')
  }
  for (let idx = 0; idx < seqLen; idx += 1) {
    const offset = offsets[idx]
    // SentencePiece can encode internal whitespace separately. The next source token decides BIO continuity.
    if (!offset) continue

    const { labelId, score } = bestSoftmaxLabel(logits, idx * numLabels, numLabels)
    const tag = id2label[String(labelId)]
    if (!tag) throw new Error('Missing redaction label')

    if (tag === 'O') {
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

/** Keep distinct candidates until category filtering and layer/length priority have run downstream. */
export function mergeWindowEntities(
  windowEntities: ReadonlyArray<readonly RedactionNerEntity[]>
): RedactionNerEntity[] {
  const unique = new Map<string, RedactionNerEntity>()
  for (const entities of windowEntities) {
    for (const entity of entities) {
      const key = `${entity.start}:${entity.end}:${entity.label}`
      const previous = unique.get(key)
      if (!previous || entity.score > previous.score) unique.set(key, entity)
    }
  }
  return [...unique.values()].sort((a, b) => a.start - b.start)
}
