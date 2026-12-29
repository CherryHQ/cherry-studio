import type { Nodes } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

import { buildKeywordRegexes, type KeywordMatchMode } from '@shared/utils/keywordSearch'
import { remarkLatexMath } from '@shared/utils/remarkLatexMath'
import { clampSurrogateBoundary } from '@shared/utils/text'

const SEARCH_SNIPPET_CONTEXT_LINES = 1
const SEARCH_SNIPPET_MAX_LINES = 12
const SEARCH_SNIPPET_MAX_LINE_LENGTH = 160
const SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS = 40
const SEARCH_SNIPPET_MAX_LINE_FRAGMENTS = 3
// Format only digit-leading autolinks, which survive tag stripping, to preserve existing search matches.
const EMAIL_AUTOLINK_REGEX =
  /<([0-9][\w.#$%&'*+/=?^`{|}~-]*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)>/gi
const EMAIL_AUTOLINK_SOURCE_REGEX =
  /^<[0-9][\w.#$%&'*+/=?^`{|}~-]*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*>$/i

const MARKDOWN_SYNTAX_CHAR_REGEX = /[`[*#<]|~~~/
const CODE_FENCE =
  /^ {0,3}(?:> ?)?(?<fence>(?<fenceChar>[`~])\k<fenceChar>{2,})[^\r\n`~]*\r?\n([\s\S]*?)^ {0,3}(?:> ?)?\k<fence>\k<fenceChar>*[ \t]*$/
const CODE_SPAN = /(?<!`)(?<ticks>`+)(?!`)(.+?)(?<!`)\k<ticks>(?!`)/
// Only an odd-length backslash run escapes a backtick.
const ESCAPED_BACKTICK = /(?<!\\)(?:\\\\)*\\`/
// Protect literal marker characters in the same pass so user text cannot reference a code slot.
const CODE_OR_MARKER = new RegExp(`${CODE_FENCE.source}|${ESCAPED_BACKTICK.source}|${CODE_SPAN.source}|\uE000`, 'gms')
const PLACEHOLDER_REGEX = /\uE000(\d+)\uE001/g
const HTML_TAG_REGEX = /<(?:\/?[A-Za-z]|!|\?)[^>]*>/g

// Mirror the chat renderer's Markdown parser: GFM, `remarkLatexMath`, then `remark-math`
// with single-dollar math enabled by default in `AppMarkdown`.
const snippetMarkdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkLatexMath)
  .use(remarkMath, { singleDollarTextMath: true })
  .freeze()

type LiteralStore = { literals: string[]; store: (value: string) => string }

function createLiteralStore(): LiteralStore {
  const literals: string[] = []
  return {
    literals,
    store: (value: string) => {
      const index = literals.length
      literals.push(value)
      return `\uE000${index}\uE001`
    }
  }
}

function restoreLiterals(text: string, literals: readonly string[]) {
  if (literals.length === 0) return text
  return text.replace(PLACEHOLDER_REGEX, (_, index: string) => literals[Number(index)] ?? '')
}

function stripMarkdownDelimiters(text: string) {
  return text
    .replace(/!\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/^#{1,6}\s/gm, '')
    .replace(/<(?:\/?[A-Za-z]|!|\?)[^>]*>/g, '')
}

/**
 * Candidate-filter text normalization. This runs in the SQLite `search_regexp` UDF and
 * FTS candidate checks as well as legacy snippet callers, so it stays a cheap literal-preserving
 * filter and intentionally does not unescape prose or parse the Markdown AST.
 */
export function stripMarkdownFormatting(text: string) {
  if (!MARKDOWN_SYNTAX_CHAR_REGEX.test(text)) return text
  // Keep code literal while stripping surrounding markup, including links with code labels.
  const { literals, store } = createLiteralStore()
  const protectedText = text.replace(CODE_OR_MARKER, (match, _fence, _fenceChar, block, _ticks, inline) =>
    store(block ?? inline ?? match)
  )
  return restoreLiterals(stripMarkdownDelimiters(protectedText), literals)
}

function sourceSlice(node: Nodes, source: string) {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  return start !== undefined && end !== undefined ? source.slice(start, end) : undefined
}

function stripHtmlTags(value: string) {
  return value.replace(HTML_TAG_REGEX, '')
}

function renderMarkdownNode(node: Nodes, source: string, preserveEscapes: boolean): string {
  const renderChildren = (children: readonly Nodes[], separator: string) =>
    children
      .map((child) => renderMarkdownNode(child, source, preserveEscapes))
      .filter((part) => part.length > 0)
      .join(separator)

  switch (node.type) {
    case 'text':
      // mdast resolves CommonMark escapes in prose. Keep the source spelling only when the
      // query itself contains a backslash, so literal paths still match what was typed.
      return (preserveEscapes ? sourceSlice(node, source) : undefined) ?? node.value
    case 'code':
    case 'inlineCode':
      // Rendered code excludes its fence or backticks and stays literal.
      return node.value
    case 'inlineMath':
    case 'math':
      // Keep the full formula, including delimiters, exactly as written.
      return sourceSlice(node, source) ?? node.value
    case 'html':
      return stripHtmlTags(sourceSlice(node, source) ?? node.value)
    case 'image':
    case 'imageReference':
      return node.alt ?? ''
    case 'break':
      return '\n'
    case 'thematicBreak':
    case 'definition':
      return ''
    case 'link': {
      // Preserve digit-leading autolinks for the existing query-aware bracket handling below.
      const raw = sourceSlice(node, source)
      if (raw && EMAIL_AUTOLINK_SOURCE_REGEX.test(raw)) return raw
      return renderChildren(node.children, '')
    }
    case 'root':
    case 'blockquote':
    case 'list':
    case 'listItem':
    case 'table':
    case 'footnoteDefinition':
      return renderChildren(node.children, '\n')
    case 'tableRow':
      return renderChildren(node.children, ' ')
    case 'paragraph':
    case 'heading':
    case 'strong':
    case 'emphasis':
    case 'delete':
    case 'linkReference':
    case 'tableCell':
      return renderChildren(node.children, '')
    default:
      if ('children' in node && Array.isArray(node.children)) {
        return renderChildren(node.children as readonly Nodes[], '')
      }
      if ('value' in node && typeof node.value === 'string') {
        // Unknown leaf nodes stay verbatim so an unmodelled construct cannot lose backslashes.
        return sourceSlice(node, source) ?? node.value
      }
      return sourceSlice(node, source) ?? ''
  }
}

function formatMarkdownForSnippet(source: string, preserveEscapes: boolean) {
  const tree = snippetMarkdownParser.parse(source)
  return renderMarkdownNode(tree, source, preserveEscapes)
}

const normalizeText = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

export type SearchSnippetPartMode = 'markdown' | 'plain' | 'literal'

export interface SearchSnippetPart {
  text: string
  /** How the UI renders this part: Markdown, plain-text input, or verbatim code/error content. */
  mode: SearchSnippetPartMode
}

export interface SearchSnippetOptions {
  /**
   * Render the source as Markdown: unwrap CommonMark backslash escapes in prose
   * while keeping code spans, blocks and math literal. Opt in only for content
   * the UI renders as Markdown, so plain-text messages keep their backslashes.
   */
  markdown?: boolean
  /** Keep Markdown escapes because the query itself contains a backslash. */
  preserveMarkdownEscapes?: boolean
}

function formatSnippetPart(part: SearchSnippetPart, preserveEscapes: boolean) {
  const source = normalizeText(part.text)
  if (part.mode === 'literal') return source
  if (part.mode === 'markdown') return formatMarkdownForSnippet(source, preserveEscapes)
  // Plain text is not rendered as Markdown, so escapes stay literal while existing
  // markup/code stripping in search snippets still applies to plain user messages.
  return stripMarkdownFormatting(source)
}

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

function buildSnippetFromFormattedText(text: string, terms: string[], matchMode: KeywordMatchMode) {
  const normalized = normalizeText(text)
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

function shouldPreserveMarkdownEscapes(terms: readonly string[], options: SearchSnippetOptions) {
  return options.preserveMarkdownEscapes === true || terms.some((term) => term.includes('\\'))
}

export function buildSearchSnippet(
  text: string,
  terms: string[],
  matchMode: KeywordMatchMode,
  options: SearchSnippetOptions = {}
) {
  const preserveEscapes = shouldPreserveMarkdownEscapes(terms, options)
  const formatted = formatSnippetPart({ text, mode: options.markdown ? 'markdown' : 'plain' }, preserveEscapes)
  return buildSnippetFromFormattedText(formatted, terms, matchMode)
}

/**
 * Build a snippet from already-isolated message parts. Each part is formatted with the
 * semantics its renderer uses before the parts are joined, so Markdown constructs such as
 * an unclosed code fence cannot bleed into a neighboring part.
 */
export function buildSearchSnippetFromParts(
  parts: readonly SearchSnippetPart[],
  terms: string[],
  matchMode: KeywordMatchMode,
  options: SearchSnippetOptions = {}
) {
  const preserveEscapes = shouldPreserveMarkdownEscapes(terms, options)
  const formatted = parts
    .filter((part) => part.text.trim().length > 0)
    .map((part) => formatSnippetPart(part, preserveEscapes))
    .filter((part) => part.length > 0)
    .join('\n')
  return buildSnippetFromFormattedText(formatted, terms, matchMode)
}
