import { type SQL, sql } from 'drizzle-orm'

import { loggerService } from '@logger'
import { stripMarkdownFormatting } from '@main/utils/searchSnippet'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import { buildKeywordRegexes, type KeywordMatchMode, splitKeywordsToTerms } from '@shared/utils/keywordSearch'

import { asNumericKey, encodeCursor, parseCursor } from './keysetCursor'

const DEFAULT_FTS_SEARCH_LIMIT = 500
const FTS_SEARCH_CHUNK_SIZE = 200
const FTS_SEARCH_MAX_CANDIDATES = 5_000

const logger = loggerService.withContext('FtsSearch')

export type SearchCursor = {
  id: string
  createdAt: number
}

export type SearchFetchContext = {
  /** Whether at least one term has an indexable FTS5 MATCH fragment. When false, callers can skip joining the FTS table. */
  hasIndexedFts: boolean
  /** Builds the combined SQL filter predicates against the caller's searchable_text column (and optional FTS alias). */
  buildConditions: (textColumn: SQL, ftsColumn?: SQL) => SQL[]
  /** Legacy compatibility array targeting `fts.searchable_text`. */
  ftsConditions: SQL[]
  usesFts: boolean
  cursor: SearchCursor | undefined
  createdAtFromMs: number | undefined
  offset: number
  chunkSize: number
}

export type SearchMapContext = {
  terms: string[]
  matchMode: KeywordMatchMode
  snippet: string
}

type CursorConfig = {
  fieldMessage: string
  errorMessage: string
}

type BuildSnippet = (text: string, terms: string[], matchMode: KeywordMatchMode) => string

type SearchMappedItem<PublicItem> = {
  item: PublicItem
  sort: SearchCursor
}

type SearchWithCursorOptions<Row, PublicItem> = {
  q: string
  limit?: number
  cursor?: string
  createdAtFrom?: string
  maxCandidates?: number
  nonFtsTextColumn?: SQL
  cursorConfig: CursorConfig
  fetchRows: (context: SearchFetchContext) => Row[]
  /** When supplied, advances the keyset cursor between chunks instead of re-running with growing OFFSET. */
  getRowCursor?: (row: Row) => SearchCursor
  getSearchableText: (row: Row) => string
  buildSnippet: BuildSnippet
  mapRow: (row: Row, context: SearchMapContext) => SearchMappedItem<PublicItem>
}

function invalidCursor(config: CursorConfig) {
  return DataApiErrorFactory.validation({ cursor: [config.fieldMessage] }, config.errorMessage)
}

// Search decode policy: a malformed cursor is a client contract violation and
// throws 422 (unlike list browsing, which warns and falls back to first page).
// The `<key>:<id>` parsing itself is shared via `parseCursor`.
export function decodeSearchCursor(raw: string, config: CursorConfig): SearchCursor {
  const parsed = parseCursor(raw, asNumericKey)
  if (!parsed) {
    throw invalidCursor(config)
  }
  return { createdAt: parsed.key, id: parsed.id }
}

export function encodeSearchCursor(createdAt: number, id: string): string {
  return encodeCursor(createdAt, id)
}

type CompiledTermCondition = {
  indexedFragment?: string
  wildcard?: string
  regexSource?: string
}

function compileTermCondition(term: string, regex: RegExp): CompiledTermCondition {
  // FTS5 uses older Unicode case tables. Only use a literal fragment whose case it can match reliably.
  const fragment = term.split(/[\p{Cased}--\p{ASCII}]|\0/v).find((part) => [...part].length >= 3)
  const wildcard = term.match(/[%_]/)?.[0]
  if (wildcard) {
    // Markdown can split the visible term. The literal wildcard must still occur in the source.
    return { wildcard, regexSource: regex.source }
  }
  if (!fragment) return { regexSource: regex.source }
  return fragment === term ? { indexedFragment: fragment } : { indexedFragment: fragment, regexSource: regex.source }
}

function buildSearchConditions(
  compiledTerms: readonly CompiledTermCondition[],
  textColumn: SQL,
  ftsColumn: SQL = sql`fts.searchable_text`
): SQL[] {
  const conditions: SQL[] = []
  const fragments = compiledTerms.flatMap((t) => (t.indexedFragment ? [t.indexedFragment] : []))
  if (fragments.length > 0) {
    // Combine all indexable fragments into a single FTS5 MATCH expression instead of multiple MATCH clauses.
    const combinedMatch = fragments.map((f) => `"${f.replaceAll('"', '""')}"`).join(' ')
    conditions.push(sql`${ftsColumn} MATCH ${combinedMatch}`)
  }
  for (const term of compiledTerms) {
    if (term.wildcard && term.regexSource) {
      conditions.push(
        sql`(instr(${textColumn}, ${term.wildcard}) > 0 AND search_regexp(${term.regexSource}, ${textColumn}))`
      )
    } else if (term.regexSource) {
      conditions.push(sql`search_regexp(${term.regexSource}, ${textColumn})`)
    }
  }
  return conditions
}

export function getCreatedAtFromMs(createdAtFrom: string | undefined): number | undefined {
  if (!createdAtFrom) return undefined
  const value = Date.parse(createdAtFrom)
  return Number.isFinite(value) ? value : undefined
}

function matchesRegex(regex: RegExp, text: string): boolean {
  regex.lastIndex = 0
  return regex.test(text)
}

function matchesSearchTerms(searchableText: string, regexes: readonly RegExp[]): boolean {
  let plainText: string | undefined
  for (const regex of regexes) {
    if (matchesRegex(regex, searchableText)) continue
    plainText ??= stripMarkdownFormatting(searchableText)
    if (!matchesRegex(regex, plainText)) return false
  }
  return true
}

export function searchWithCursor<Row, PublicItem>({
  q,
  limit = DEFAULT_FTS_SEARCH_LIMIT,
  cursor: rawCursor,
  createdAtFrom,
  maxCandidates = FTS_SEARCH_MAX_CANDIDATES,
  nonFtsTextColumn,
  cursorConfig,
  fetchRows,
  getRowCursor,
  getSearchableText,
  buildSnippet,
  mapRow
}: SearchWithCursorOptions<Row, PublicItem>): CursorPaginationResponse<PublicItem> {
  const terms = splitKeywordsToTerms(q)
  if (terms.length === 0) return { items: [] }

  const matchMode: KeywordMatchMode = 'substring'
  const fetchLimit = limit + 1
  const regexes = buildKeywordRegexes(terms, { matchMode, flags: 'i' })
  const compiledTerms = terms.map((term, index) => compileTermCondition(term, regexes[index]))
  const hasIndexedFts = compiledTerms.some((t) => t.indexedFragment !== undefined)
  const usesFts = hasIndexedFts
  const textColumn = hasIndexedFts ? sql`fts.searchable_text` : (nonFtsTextColumn ?? sql`fts.searchable_text`)
  const buildConditions = (textCol: SQL, ftsCol?: SQL) => buildSearchConditions(compiledTerms, textCol, ftsCol)
  const ftsConditions = buildConditions(textColumn, sql`fts.searchable_text`)
  let scanCursor = rawCursor !== undefined ? decodeSearchCursor(rawCursor, cursorConfig) : undefined
  const createdAtFromMs = getCreatedAtFromMs(createdAtFrom)
  const results: Array<SearchMappedItem<PublicItem>> = []
  let offset = 0
  let scannedCandidates = 0
  // Only the first chunk fits the page. Each chunk can re-run the whole match, so small later ones
  // would multiply that cost when most candidates fail regex validation.
  let chunkSize = Math.min(FTS_SEARCH_CHUNK_SIZE, fetchLimit)

  while (results.length < fetchLimit) {
    const rows = fetchRows({
      hasIndexedFts,
      buildConditions,
      ftsConditions,
      usesFts,
      cursor: scanCursor,
      createdAtFromMs,
      offset,
      chunkSize
    })

    if (rows.length === 0) break
    scannedCandidates += rows.length
    if (getRowCursor) {
      scanCursor = getRowCursor(rows.at(-1)!)
    } else {
      offset += rows.length
    }

    for (const row of rows) {
      const searchableText = getSearchableText(row)
      if (!searchableText) continue

      if (!matchesSearchTerms(searchableText, regexes)) continue

      results.push(
        mapRow(row, {
          terms,
          matchMode,
          snippet: buildSnippet(searchableText, terms, matchMode)
        })
      )

      if (results.length >= fetchLimit) break
    }

    if (scannedCandidates >= maxCandidates && results.length < fetchLimit) {
      logger.warn('FTS search candidate scan limit reached', {
        scannedCandidates,
        limit,
        maxCandidates,
        termCount: terms.length
      })
      break
    }

    if (rows.length < chunkSize) break
    chunkSize = FTS_SEARCH_CHUNK_SIZE
  }

  const itemsWithCursor = results.slice(0, limit)
  const nextCursorBoundary = results.length > limit ? itemsWithCursor.at(-1) : undefined
  return {
    items: itemsWithCursor.map((result) => result.item),
    nextCursor: nextCursorBoundary
      ? encodeSearchCursor(nextCursorBoundary.sort.createdAt, nextCursorBoundary.sort.id)
      : undefined
  }
}
