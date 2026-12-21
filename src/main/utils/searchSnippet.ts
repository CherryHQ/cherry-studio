import { HTML_TAG_RE } from 'markdown-it/lib/common/html_re.mjs'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { visit } from 'unist-util-visit'

import { buildKeywordRegexes, type KeywordMatchMode } from '@shared/utils/keywordSearch'

const SEARCH_SNIPPET_CONTEXT_LINES = 1
const SEARCH_SNIPPET_MAX_LINES = 12
const SEARCH_SNIPPET_MAX_LINE_LENGTH = 160
const SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS = 40
const SEARCH_SNIPPET_MAX_LINE_FRAGMENTS = 3
// markdown-it matches a tag at the parser cursor. Scan the entire snippet with the same grammar.
const HTML_TAG_REGEX = new RegExp(HTML_TAG_RE.source.replace(/^\^/, ''), 'g')
// Keep bracketed email addresses intact for literal queries.
const EMAIL_AUTOLINK_REGEX =
  /<([\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)>/gi

const ESCAPED_EMAIL_AUTOLINK_REGEX = /\\(<[^<>\s]+@[^<>\s\\]+)\\?>/g

const MARKDOWN_SYNTAX_CHAR_REGEX = /[`[*#<]/

function stripMarkdownSyntax(text: string) {
  if (!MARKDOWN_SYNTAX_CHAR_REGEX.test(text)) return text
  return text
    .replace(/```(?:[^\n]*\n)?([\s\S]*?)```/g, '$1')
    .replace(/!\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`(.*?)`/g, '$1')
    .replace(/^#{1,6}\s/gm, '')
}

export function stripMarkdownFormatting(text: string) {
  return formatSnippetText(text, true)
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
    return `${line.slice(0, SEARCH_SNIPPET_MAX_LINE_LENGTH)}...`
  }

  const expandedRanges: Array<[number, number]> = matchRanges.map(([start, end]) => [
    Math.max(0, start - SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS),
    Math.min(line.length, end + SEARCH_SNIPPET_LINE_FRAGMENT_RADIUS)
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
    result = `${result.slice(0, SEARCH_SNIPPET_MAX_LINE_LENGTH)}...`
  }
  return result
}

function formatSnippetText(text: string, preserveAngleBrackets: boolean, literalEmail = false) {
  if (text.search(EMAIL_AUTOLINK_REGEX) === -1 && text.search(ESCAPED_EMAIL_AUTOLINK_REGEX) === -1) {
    return stripMarkdownSyntax(text).replace(HTML_TAG_REGEX, '')
  }
  const visible = text.replace(HTML_TAG_REGEX, '')
  return stripMarkdownSyntax(literalEmail ? visible : formatEmailAutolinks(visible, preserveAngleBrackets))
}

function formatEmailAutolinks(text: string, preserveAngleBrackets: boolean) {
  if (
    text.search(ESCAPED_EMAIL_AUTOLINK_REGEX) === -1 &&
    (preserveAngleBrackets || text.search(EMAIL_AUTOLINK_REGEX) === -1)
  )
    return text

  let result = ''
  let cursor = 0
  visit(fromMarkdown(text), ['link', 'text'], (node) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || start < cursor) return

    const raw = text.slice(start, end)
    let replacement = raw
    if (node.type === 'link' && raw.startsWith('<') && node.url === `mailto:${raw.slice(1, -1)}`) {
      if (!preserveAngleBrackets) replacement = raw.slice(1, -1)
    } else if (node.type === 'text') {
      replacement = raw.replace(ESCAPED_EMAIL_AUTOLINK_REGEX, '$1>')
    }
    if (replacement === raw) return

    result += text.slice(cursor, start) + replacement
    cursor = end
  })
  return result + text.slice(cursor)
}

export function buildSearchSnippet(
  text: string,
  terms: string[],
  matchMode: KeywordMatchMode,
  options?: { role?: string; query?: string }
) {
  const nonEmptyTerms = terms.filter((term) => term.length > 0)
  const preserveAngleBrackets =
    options?.query !== undefined ? /[<>]/.test(options.query) : nonEmptyTerms.some((term) => /[<>]/.test(term))
  const lines = normalizeText(formatSnippetText(text, preserveAngleBrackets, options?.role === 'user')).split('\n')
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
      const line = lines[i]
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
