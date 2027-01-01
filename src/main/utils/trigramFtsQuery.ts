/**
 * Free-text → FTS query helpers for trigram-tokenized FTS5 tables.
 *
 * The `trigram` tokenizer indexes 3-character windows, which drives how a query
 * is compiled:
 *
 *  - A quoted multi-character string is a *phrase* of trigrams, i.e. a contiguous
 *    substring demand. Space-delimited tokens are already words, but a CJK run
 *    carries no spaces — `extractFtsTokens` returns a whole clause as one token,
 *    and quoting that would demand the entire clause verbatim. CJK runs are
 *    therefore windowed into overlapping trigrams ({@link extractMatchTerms}),
 *    the tokenizer's own unit.
 *  - Indexable terms are OR-ed, not AND-ed: a natural-language question
 *    ("公司的报销流程是什么", "how to configure proxy timeout") carries filler its
 *    target chunk does not contain, so requiring every term returns nothing. OR
 *    lets bm25() rank by how many and how rare the matched terms are.
 *  - Terms shorter than 3 characters produce no trigram and can never MATCH, but
 *    they are often the query's content words — 2-character words dominate
 *    Chinese (「系统」「年假」) — so they must not vanish from the query's
 *    semantics. Callers can AND a `LIKE '%term%'` filter per short term onto the
 *    ranked MATCH ({@link extractShortTerms}), relaxing the filters when they
 *    eliminate every candidate. Only when *nothing* in the query is indexable
 *    (a bare 「天气」) should callers fall back to a pure LIKE scan
 *    ({@link needsLikeFallback} / {@link toFtsLikePattern}).
 *
 * Known tradeoffs, accepted until a real CJK tokenizer replaces trigram in v2.x:
 *
 *  - OR has no minimum-should-match and no stopword handling, so rows sharing
 *    only filler trigrams (「是什么」) enter the candidate set. bm25() usually ranks
 *    the real answer above them, but not reliably; consumers that need a hard
 *    relevance boundary must add one explicitly.
 *  - Windowing covers Han/Hiragana/Katakana only. Thai, Lao, Khmer and Myanmar
 *    are space-less too but are NOT windowed — their clauses keep the
 *    exact-substring semantics; supporting them is deferred with the tokenizer.
 */
import { loggerService } from '@logger'

const logger = loggerService.withContext('TrigramFtsQuery')

/** Minimum token length the trigram tokenizer can index. */
const TRIGRAM_MIN_TOKEN_LENGTH = 3

/**
 * Characters of the scripts windowed into trigrams: Han, Hiragana, Katakana.
 * `Script_Extensions`, not `Script`: ー (U+30FC), ｰ (U+FF70) and 〆 (U+3006) are
 * `Script=Common` despite being used mid-word, so plain `Script=` terminated a run
 * at every ー, splitting サーバー into fragments too short to index. (々 U+3005,
 * ヽ U+30FD and ゝ U+309D are already `Script=Han`/`Katakana`/`Hiragana` and were
 * never affected — `Script_Extensions` keeps them matching too.)
 */
const UNSEGMENTED_SCRIPT_PATTERN =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u

/**
 * Cap on MATCH terms per query. Bounds the term *count* a long CJK question can
 * contribute (each character past the second adds a trigram), not the size of
 * any one term. Whole words rank ahead of trigram windows in
 * {@link extractMatchTerms}, so the cap sheds the tail of a long clause rather
 * than a rare word ("Kubernetes") sitting at the end of the question.
 */
const MAX_MATCH_TERMS = 64

/** Count of Unicode code points (what the trigram tokenizer windows over). */
const charCount = (term: string): number => [...term].length

const INDIC_SCRIPTS = [
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala'
]
const INDIC_CLASS = `[${INDIC_SCRIPTS.map((script) => String.raw`\p{Script=${script}}`).join('')}]`
const INDIC_PATTERN = new RegExp(INDIC_CLASS, 'u')
const INDIC_MARK_PATTERN = String.raw`(?=${INDIC_CLASS})\p{M}`
/** ZWNJ/ZWJ (U+200C/U+200D) inside an Indic word, where they shape a consonant cluster. */
const INDIC_JOINER_PATTERN = String.raw`(?<=${INDIC_CLASS})[\u200C\u200D](?=${INDIC_CLASS})`
const FTS_TOKEN_REGEX = new RegExp(
  String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}_]|${INDIC_MARK_PATTERN}|${INDIC_JOINER_PATTERN})*`,
  'gu'
)

/**
 * Extract word/number tokens (Unicode letters, numbers, underscore) from free user text.
 *
 * Indic scripts spell most vowels with combining marks, so those stay in the token: without
 * them 「रिपोर्ट」 breaks into single letters that match almost any Hindi text. The invisible
 * joiners between two Indic characters stay for the same reason. Marks of other scripts still
 * split, being optional (Arabic, Hebrew) or the only break in a space-less clause (Thai).
 */
export function extractFtsTokens(query: string): string[] {
  return query.match(FTS_TOKEN_REGEX) ?? []
}

/**
 * Indic letters that NFC takes apart (Unicode's composition exclusions, e.g. Hindi 「ड़」 and
 * Bengali 「য়」), keyed by their parts. Many keyboards still type the single letter.
 */
const NFC_SPLIT_LETTERS = new Map<string, string>()
for (let code = 0x0900; code <= 0x0dff; code += 1) {
  const letter = String.fromCodePoint(code)
  const parts = letter.normalize('NFC')
  if (parts !== letter) NFC_SPLIT_LETTERS.set(parts, letter)
}

/**
 * The ways Unicode allows an Indic word to be stored: as typed, composed (NFC) or decomposed
 * (NFD), and each of those with the letters NFC takes apart kept single. They look the same, but
 * the index holds the document's own code points, so a search has to try each. A word that
 * encodes two vowel signs, or two such letters, differently is only found as typed. Words of
 * other scripts have one spelling here.
 */
export function ftsTermSpellings(term: string): string[] {
  if (!INDIC_PATTERN.test(term)) return [term]
  const forms = [term.normalize('NFC'), term.normalize('NFD')]
  const withSingleLetters = forms.map((form) =>
    [...NFC_SPLIT_LETTERS].reduce((text, [parts, letter]) => text.replaceAll(parts, letter), form)
  )
  return [...new Set([term, ...forms, ...withSingleLetters])]
}

/** True when every spelling of the word is long enough for the trigram index. */
const isIndexable = (word: string): boolean =>
  ftsTermSpellings(word).every((spelling) => charCount(spelling) >= TRIGRAM_MIN_TOKEN_LENGTH)

/**
 * Split the query's tokens into the units MATCH can quote: space-delimited runs
 * stay whole in `words` (they are already words, as are CJK runs at or below
 * trigram length), while longer unsegmented (CJK) runs are windowed into
 * overlapping trigrams.
 */
function splitQuery(query: string): { words: string[]; trigrams: string[] } {
  const words: string[] = []
  const trigrams: string[] = []

  for (const token of extractFtsTokens(query)) {
    const chars = [...token]
    let cursor = 0

    while (cursor < chars.length) {
      const isUnsegmented = UNSEGMENTED_SCRIPT_PATTERN.test(chars[cursor])
      let end = cursor + 1
      while (end < chars.length && UNSEGMENTED_SCRIPT_PATTERN.test(chars[end]) === isUnsegmented) {
        end += 1
      }

      const run = chars.slice(cursor, end)
      if (!isUnsegmented || run.length <= TRIGRAM_MIN_TOKEN_LENGTH) {
        words.push(run.join(''))
      } else {
        for (let start = 0; start + TRIGRAM_MIN_TOKEN_LENGTH <= run.length; start += 1) {
          trigrams.push(run.slice(start, start + TRIGRAM_MIN_TOKEN_LENGTH).join(''))
        }
      }

      cursor = end
    }
  }

  return { words, trigrams }
}

/**
 * The distinct trigram-indexable terms a free-text query contributes to MATCH —
 * whole words first, then trigram windows, capped at {@link MAX_MATCH_TERMS}. The words' other
 * {@link ftsTermSpellings} come last, so they never push out a term of the query itself; in a
 * query of dozens of Indic words the last ones are then searched only as typed.
 * Empty when nothing in the query can be indexed.
 */
export function extractMatchTerms(query: string): string[] {
  const { words, trigrams } = splitQuery(query)
  const indexable = words.filter(isIndexable)
  const distinct = [...new Set([...indexable, ...trigrams, ...indexable.flatMap(ftsTermSpellings)])]
  if (distinct.length > MAX_MATCH_TERMS) {
    logger.warn('Trigram FTS query exceeds the MATCH term cap; shedding the tail', {
      terms: distinct.length,
      cap: MAX_MATCH_TERMS
    })
  }
  return distinct.slice(0, MAX_MATCH_TERMS)
}

/**
 * The distinct terms of 1–2 characters, which produce no trigram (an Indic word counts by its
 * shortest {@link ftsTermSpellings}). MATCH can never see them, and at 2 characters they are often the query's content words — dropping
 * 「系统」 from 「系统 architecture」 would silently turn the query into a bare
 * `MATCH "architecture"`. Callers can AND a `LIKE '%term%'` filter per short term
 * onto the MATCH query instead ({@link toFtsLikePatterns}), relaxed when the filters
 * leave no candidate at all.
 *
 * Two sharp edges the relaxation does not cover: 1-character terms ("a", 「的」) are
 * included and are rarely content-bearing, and the filters are plain substrings, so
 * a short Latin term also matches inside longer words ("Go" hits "algorithm"). Both
 * only bite when the filter eliminates the target chunk while some other chunk
 * survives, since relaxation triggers on an empty result rather than a short one.
 */
export function extractShortTerms(query: string): string[] {
  const { words } = splitQuery(query)
  return [...new Set(words.filter((word) => !isIndexable(word)))]
}

/**
 * Build an FTS5 MATCH query: quote each term (escaping embedded quotes) and OR
 * them together. Returns null when the text yields no indexable term — the caller
 * then routes to the LIKE fallback (see {@link needsLikeFallback}).
 */
export function toFtsMatchQuery(query: string): string | null {
  const terms = extractMatchTerms(query)
  if (terms.length === 0) {
    return null
  }
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ')
}

/**
 * True when the query has tokens but none of them survives as a trigram-indexable
 * term, so MATCH would silently return nothing. Only then does the store pay for a
 * LIKE substring scan — a query with at least one indexable term takes the ranked
 * MATCH path, keeping its short terms as LIKE filters ({@link extractShortTerms}).
 */
export function needsLikeFallback(query: string): boolean {
  const { words, trigrams } = splitQuery(query)
  if (words.length === 0 && trigrams.length === 0) {
    return false
  }
  return trigrams.length === 0 && !words.some(isIndexable)
}

/**
 * `%`-wrapped LIKE pattern matching `token` as a literal substring. Escapes the
 * LIKE wildcards (`%`, `_`) and the escape char itself; use with `ESCAPE '\'`.
 */
export function toFtsLikePattern(token: string): string {
  const escaped = token.replace(/[\\%_]/g, (ch) => `\\${ch}`)
  return `%${escaped}%`
}

/** One {@link toFtsLikePattern} per spelling of `token`; a row matches the token if any of them matches. */
export function toFtsLikePatterns(token: string): string[] {
  return ftsTermSpellings(token).map(toFtsLikePattern)
}
