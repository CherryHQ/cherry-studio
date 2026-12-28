import { clampSurrogateBoundary } from '@shared/utils/text'

import type { ChunkedKnowledgeContent, KnowledgeContentChunk } from './chunk'

export interface TokenLimitRefineOptions {
  maxTokens: number
  overlapTokens: number
  countTokens: (text: string) => Promise<number>
  countTokensBatch?: (texts: string[]) => Promise<number[]>
  signal?: AbortSignal
}

interface TextRange {
  start: number
  end: number
  text: string
}

const TOKEN_COUNT_BATCH_SIZE = 64
const BOUNDARY_MIN_RATIO = 0.5
const PREFERRED_BOUNDARIES = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', '，', ', ', ' ']

export async function refineChunksByTokenLimit(
  chunked: ChunkedKnowledgeContent,
  options: TokenLimitRefineOptions
): Promise<ChunkedKnowledgeContent> {
  options.signal?.throwIfAborted()
  const maxTokens = Math.max(1, Math.floor(options.maxTokens))
  const overlapTokens = Math.max(0, Math.min(Math.floor(options.overlapTokens), maxTokens - 1))
  const chunks: KnowledgeContentChunk[] = []

  const pushChunk = (range: TextRange) => {
    chunks.push({
      unitIndex: chunks.length,
      charStart: range.start,
      charEnd: range.end,
      text: range.text
    })
  }

  const appendOrRefineChunk = async (chunk: KnowledgeContentChunk, tokenCount: number) => {
    if (tokenCount <= maxTokens) {
      pushChunk({ start: chunk.charStart, end: chunk.charEnd, text: chunk.text })
      return
    }
    for (const range of await splitChunkByTokenLimit(
      chunked.contentText,
      chunk,
      maxTokens,
      overlapTokens,
      options.countTokens,
      options.signal
    )) {
      pushChunk(range)
    }
  }

  const batchSize = options.countTokensBatch ? TOKEN_COUNT_BATCH_SIZE : 1
  for (let i = 0; i < chunked.chunks.length; i += batchSize) {
    options.signal?.throwIfAborted()
    const batch = chunked.chunks.slice(i, i + batchSize)
    const counts = options.countTokensBatch
      ? await options.countTokensBatch(batch.map((chunk) => chunk.text))
      : [await options.countTokens(batch[0].text)]
    for (let j = 0; j < batch.length; j += 1) {
      options.signal?.throwIfAborted()
      await appendOrRefineChunk(batch[j], counts[j])
    }
  }

  return { contentText: chunked.contentText, chunks }
}

async function splitChunkByTokenLimit(
  contentText: string,
  chunk: KnowledgeContentChunk,
  maxTokens: number,
  overlapTokens: number,
  countTokens: (text: string) => Promise<number>,
  signal?: AbortSignal
): Promise<TextRange[]> {
  const ranges: TextRange[] = []
  let cursor = chunk.charStart

  while (cursor < chunk.charEnd) {
    signal?.throwIfAborted()
    const end = await findTokenLimitedEnd(contentText, cursor, chunk.charEnd, maxTokens, countTokens, signal)
    const range = trimRange(contentText, cursor, end)
    if (range) {
      ranges.push(range)
    }

    if (end >= chunk.charEnd) {
      break
    }

    const nextCursor =
      range && overlapTokens > 0
        ? await findOverlapStart(contentText, range.start, range.end, overlapTokens, countTokens, signal)
        : end
    cursor = nextCursor > cursor ? nextCursor : end
  }

  return ranges
}

async function findTokenLimitedEnd(
  contentText: string,
  start: number,
  limit: number,
  maxTokens: number,
  countTokens: (text: string) => Promise<number>,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted()
  const full = trimRange(contentText, start, limit)
  if (full && (await countTokens(full.text)) <= maxTokens) {
    return limit
  }

  let low = start + 1
  if (clampSurrogateBoundary(contentText, low) === start) low += 1
  let high = limit
  let best = low
  while (low <= high) {
    signal?.throwIfAborted()
    const mid = Math.floor((low + high) / 2)
    const end = clampSurrogateBoundary(contentText, mid)
    const candidate = trimRange(contentText, start, end)
    if (!candidate || (await countTokens(candidate.text)) <= maxTokens) {
      best = end
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  return findPreferredBoundary(contentText, start, best)
}

function findPreferredBoundary(contentText: string, start: number, hardEnd: number): number {
  const minEnd = start + Math.max(1, Math.floor((hardEnd - start) * BOUNDARY_MIN_RATIO))
  for (const boundary of PREFERRED_BOUNDARIES) {
    const index = contentText.lastIndexOf(boundary, hardEnd - boundary.length)
    if (index >= minEnd && index >= start) {
      return index + boundary.length
    }
  }
  return hardEnd
}

async function findOverlapStart(
  contentText: string,
  start: number,
  end: number,
  overlapTokens: number,
  countTokens: (text: string) => Promise<number>,
  signal?: AbortSignal
): Promise<number> {
  let low = start
  let high = end
  let best = end
  while (low <= high) {
    signal?.throwIfAborted()
    const mid = Math.floor((low + high) / 2)
    const overlapStart = clampSurrogateBoundary(contentText, mid)
    const candidate = trimRange(contentText, overlapStart, end)
    if (!candidate || (await countTokens(candidate.text)) <= overlapTokens) {
      best = overlapStart
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return best
}

function trimRange(contentText: string, start: number, end: number): TextRange | null {
  let trimmedStart = start
  let trimmedEnd = end
  while (trimmedStart < trimmedEnd && /\s/.test(contentText[trimmedStart])) {
    trimmedStart += 1
  }
  while (trimmedEnd > trimmedStart && /\s/.test(contentText[trimmedEnd - 1])) {
    trimmedEnd -= 1
  }
  if (trimmedStart >= trimmedEnd) {
    return null
  }
  return {
    start: trimmedStart,
    end: trimmedEnd,
    text: contentText.slice(trimmedStart, trimmedEnd)
  }
}
