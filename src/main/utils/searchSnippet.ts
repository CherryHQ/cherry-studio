import { buildKeywordRegexes, type KeywordMatchMode } from '@shared/utils/keywordSearch'
import { clampSurrogateBoundary } from '@shared/utils/text'

const SEARCH_SNIPPET_CONTEXT_LINES = 1
const SEARCH_SNIPPET_MAX_LINES = 12
const SEARCH_SNIPPET_MAX_LINE_LENGTH = 160
const SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS = 40
const SEARCH_SNIPPET_MAX_LINE_FRAGMENTS = 3
// Format only digit-leading autolinks, which survive tag stripping, to preserve existing search matches.
const EMAIL_AUTOLINK_REGEX =
  /<([0-9][\w.#$%&'*+/=?^`{|}~-]*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)>/gi

const MARKDOWN_SYNTAX_CHAR_REGEX = /[`[*#<]|~~~/
const CODE_FENCE = /^(?:(?<quote> {0,3}>(?: {0,4}>)*) ?)? {0,3}(?<fence>`{3,}|~{3,})[^\r\n`~]*\r?\n/
const QUOTE_PREFIX = /^(?: {0,3}>(?: {0,4}>)* ?)?/
const CODE_SPAN = /(?<!`)(?<ticks>`+)(?!`)(?<inline>.+?)(?<!`)\k<ticks>(?!`)/
// Only an odd-length backslash run escapes a backtick.
const ESCAPED_BACKTICK = /(?<!\\)(?:\\\\)*\\`/
// Protect literal marker characters in the same pass so user text cannot reference a code slot.
const CODE_OR_MARKER = new RegExp(`${CODE_FENCE.source}|${ESCAPED_BACKTICK.source}|${CODE_SPAN.source}|\uE000`, 'gms')

function protectCodeLiterals(text: string, literals: string[]) {
  const chunks: string[] = []
  let offset = 0
  CODE_OR_MARKER.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CODE_OR_MARKER.exec(text)) !== null) {
    const { quote = '', fence, inline } = match.groups ?? {}
    let literal = inline ?? match[0]
    let end = CODE_OR_MARKER.lastIndex
    if (fence) {
      const depth = quote.split('>').length - 1
      const closingFence = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`)
      let contentEnd = end
      // Quote spacing can vary between lines; only leaving the opening depth ends an unclosed block.
      while (contentEnd < text.length) {
        const newline = text.indexOf('\n', contentEnd)
        const lineEnd = newline === -1 ? text.length : newline
        const line = text.slice(contentEnd, lineEnd).replace(/\r$/, '')
        const prefix = line.match(QUOTE_PREFIX)![0]
        const lineDepth = prefix.split('>').length - 1
        if (lineDepth < depth) break
        if (lineDepth === depth && closingFence.test(line.slice(prefix.length))) {
          end = lineEnd
          break
        }
        contentEnd = newline === -1 ? text.length : newline + 1
        end = contentEnd
      }
      literal = text.slice(CODE_OR_MARKER.lastIndex, contentEnd)
    }
    literals.push(literal)
    chunks.push(text.slice(offset, match.index), `\uE000${literals.length - 1}\uE001`)
    offset = CODE_OR_MARKER.lastIndex = end
  }
  chunks.push(text.slice(offset))
  return chunks.join('')
}

export function stripMarkdownFormatting(text: string) {
  if (!MARKDOWN_SYNTAX_CHAR_REGEX.test(text)) return text
  // Keep code literal while stripping surrounding markup, including links with code labels.
  const literals: string[] = []
  const stripped = protectCodeLiterals(text, literals)
    .replace(/!\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/^#{1,6}\s/gm, '')
    .replace(/<(?:\/?[A-Za-z]|!|\?)[^>]*>/g, '')
  return literals.length ? stripped.replace(/\uE000(\d+)\uE001/g, (_, index) => literals[Number(index)]) : stripped
}

const normalizeText = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

function mergeRanges(ranges: Array<[number, number]>) {
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (!last || range[0] > last[1] + 1) {
      merged.push([range[0], range[1]])
      continue
    }
    last[1] = Math.max(last[1], range[1])
  }
  return merged
}

function buildLineSnippet(line: string, regexes: RegExp[]) {
  if (line.length <= SEARCH_SNIPPET_MAX_LINE_LENGTH) {
    return line
  }

  const matchRanges: Array<[number, number]> = []
  for (const regex of regexes) {
    regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(line)) !== null) {
      matchRanges.push([match.index, match.index + match[0].length])
      if (match[0].length === 0) {
        regex.lastIndex += 1
      }
    }
  }

  if (matchRanges.length === 0) {
    return `${line.slice(0, clampSurrogateBoundary(line, SEARCH_SNIPPET_MAX_LINE_LENGTH))}...`
  }

  const expandedRanges: Array<[number, number]> = matchRanges.map(([start, end]) => [
    clampSurrogateBoundary(line, Math.max(0, start - SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS)),
    clampSurrogateBoundary(line, Math.min(line.length, end + SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS))
  ])
  const mergedRanges = mergeRanges(expandedRanges)
  const limitedRanges = mergedRanges.slice(0, SEARCH_SNIPPET_MAX_LINE_FRAGMENTS)

  let result = limitedRanges.map(([start, end]) => line.slice(start, end)).join(' ... ')
  if (limitedRanges[0][0] > 0) {
    result = `...${result}`
  }
  if (limitedRanges[limitedRanges.length - 1][1] < line.length) {
    result = `${result}...`
  }
  if (mergedRanges.length > SEARCH_SNIPPET_MAX_LINE_FRAGMENTS) {
    result = `${result}...`
  }
  if (result.length > SEARCH_SNIPPET_MAX_LINE_LENGTH) {
    result = `${result.slice(0, clampSurrogateBoundary(result, SEARCH_SNIPPET_MAX_LINE_LENGTH))}...`
  }
  return result
}

export function buildSearchSnippet(text: string, terms: string[], matchMode: KeywordMatchMode) {
  const normalized = normalizeText(stripMarkdownFormatting(text))
  const lines = normalized.split('\n')
  if (lines.length === 0) {
    return ''
  }

  const nonEmptyTerms = terms.filter((term) => term.length > 0)
  const loweredTerms = nonEmptyTerms.map((term) => term.toLowerCase())
  // Preserve brackets for an address queried with a bracket on either side; a comparison
  // operator in an unrelated term must not block unwrapping other autolinks.
  const isBracketedInQuery = (email: string) => {
    const loweredEmail = email.toLowerCase()
    return loweredTerms.some((term) => term.includes(`<${loweredEmail}`) || term.includes(`${loweredEmail}>`))
  }
  const regexes = buildKeywordRegexes(nonEmptyTerms, { matchMode, flags: 'gi' })
  const matchedLineIndexes: number[] = []

  if (regexes.length > 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const isMatch = regexes.some((regex) => {
        regex.lastIndex = 0
        return regex.test(line)
      })
      if (isMatch) {
        matchedLineIndexes.push(i)
      }
    }
  }

  const ranges: Array<[number, number]> =
    matchedLineIndexes.length > 0
      ? mergeRanges(
          matchedLineIndexes.map((index) => [
            Math.max(0, index - SEARCH_SNIPPET_CONTEXT_LINES),
            Math.min(lines.length - 1, index + SEARCH_SNIPPET_CONTEXT_LINES)
          ])
        )
      : [[0, Math.min(lines.length - 1, SEARCH_SNIPPET_MAX_LINES - 1)]]

  const outputLines: string[] = []
  let truncated = false

  if (ranges[0][0] > 0) {
    outputLines.push('...')
  }

  for (const [start, end] of ranges) {
    if (outputLines.length >= SEARCH_SNIPPET_MAX_LINES) {
      truncated = true
      break
    }
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '...') {
      outputLines.push('...')
    }
    for (let i = start; i <= end; i += 1) {
      if (outputLines.length >= SEARCH_SNIPPET_MAX_LINES) {
        truncated = true
        break
      }
      const line = lines[i].replace(EMAIL_AUTOLINK_REGEX, (autolink: string, email: string) =>
        isBracketedInQuery(email) ? autolink : email
      )
      outputLines.push(buildLineSnippet(line, regexes))
    }
    if (truncated) {
      break
    }
  }

  if ((truncated || ranges[ranges.length - 1][1] < lines.length - 1) && outputLines.at(-1) !== '...') {
    outputLines.push('...')
  }

  return outputLines.join('\n')
}
