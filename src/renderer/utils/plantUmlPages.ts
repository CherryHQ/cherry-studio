// Match Java's horizontal Character.isWhitespace (excluding NBSP U+00A0, U+2007, U+202F) plus U+001C-U+001F.
const LEADING_DIRECTIVE_WS = '(?:[^\\S\\r\\n\\u00A0\\u2007\\u202F\\u2028\\u2029]|[\\x1C-\\x1F])*'
const TRAILING_DIRECTIVE_WS = '(?:[^\\S\\r\\n\\u00A0\\u2007\\u202F\\u2028\\u2029\\uFEFF]|[\\x1C-\\x1F])*'
const OPEN_DIRECTIVE = new RegExp(`^${LEADING_DIRECTIVE_WS}@start\\w+`)
const CLOSE_DIRECTIVE = new RegExp(`^${LEADING_DIRECTIVE_WS}[@\\\\]end\\w*\\b`)
const NEW_PAGE = /^[^\S\r\n]*newpage\b/i
const PAUSE_DIRECTIVE = new RegExp(`^${LEADING_DIRECTIVE_WS}(?:[@\\\\]pause|!exit${TRAILING_DIRECTIVE_WS}$)`)
const UNPAUSE_MARKER = /[@\\]unpause/g
const HTML_TAG = /<[^<>]*>/g
const NON_WORD_ONLY = /^[^\w\r\n]*$/

export interface PlantUmlPage {
  source: string
  /** Maps 1-based line numbers in `source` back to 1-based line numbers in the original input. */
  lineNumbers: number[]
}

interface DiagramLine {
  raw: string
  effective: string
  startLine: number
}

interface IndexedLine {
  text: string
  line: number
}

/** Matches PlantUML's UncommentReadLine prefix rule for `@unpause` without regex backtracking. */
function matchUnpausePrefix(line: string): string | null {
  UNPAUSE_MARKER.lastIndex = 0
  for (let match = UNPAUSE_MARKER.exec(line); match; match = UNPAUSE_MARKER.exec(line)) {
    const prefix = line.slice(0, match.index)
    if (NON_WORD_ONLY.test(prefix.replace(HTML_TAG, ''))) {
      return prefix
    }
  }
  return null
}

function stripCommentPrefix(line: string, prefix: string): string {
  if (!prefix) return line
  if (prefix.startsWith(line)) return ''
  return line.startsWith(prefix) ? line.slice(prefix.length) : line
}

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++
  }
  return count
}

function mapRawLineNumbers(rawSource: string, firstLine: number, trim: boolean): number[] {
  const leadingTrimmed = trim ? rawSource.length - rawSource.trimStart().length : 0
  const startLine = firstLine + countNewlines(rawSource.slice(0, leadingTrimmed))
  const source = trim ? rawSource.trim() : rawSource
  return Array.from({ length: countNewlines(source) + 1 }, (_, i) => startLine + i)
}

/** Matches Java's String.trim() leading bound (U+0000 through U+0020 only). */
function javaTrimStart(text: string): string {
  let start = 0
  while (start < text.length && text.charCodeAt(start) <= 0x20) start++
  return text.slice(start)
}

/** Matches Java's String.trim() trailing bound (U+0000 through U+0020 only). */
function javaTrimEnd(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) <= 0x20) end--
  return text.slice(0, end)
}

function isQuoteCommentLine(effective: string): boolean {
  return javaTrimStart(effective).startsWith("'")
}

function parseBlockCommentLine(effective: string): { closed: boolean; tail: string } | null {
  const trimmed = javaTrimStart(effective)
  if (!trimmed.startsWith("/'")) return null
  const rest = trimmed.slice(2)
  const closeIndex = rest.indexOf("'/")
  return closeIndex === -1 ? { closed: false, tail: '' } : { closed: true, tail: rest.slice(closeIndex + 2) }
}

function trimPageLines(pageLines: IndexedLine[]): IndexedLine[] {
  let start = 0
  while (start < pageLines.length && javaTrimStart(pageLines[start].text).length === 0) start++
  let end = pageLines.length
  while (end > start && javaTrimStart(pageLines[end - 1].text).length === 0) end--
  const sliced = pageLines.slice(start, end)
  if (sliced.length === 0) return sliced
  const result = sliced.slice()
  result[0] = { text: javaTrimStart(result[0].text), line: result[0].line }
  const last = result.length - 1
  result[last] = { text: javaTrimEnd(result[last].text), line: result[last].line }
  return result
}

function expandDiagramLine(entry: DiagramLine): IndexedLine[] {
  return entry.effective.split('\n').map((text, offset) => ({ text, line: entry.startLine + offset }))
}

/** The offline engine renders only the first page of a diagram containing `newpage`. */
function splitDiagramPages(diagram: DiagramLine[], trim: boolean): PlantUmlPage[] {
  const rawSource = diagram.map((line) => line.raw).join('')
  const source = trim ? rawSource.trim() : rawSource
  const firstLine = diagram[0]?.startLine ?? 1

  const openIndex = diagram.findIndex((entry) => OPEN_DIRECTIVE.test(entry.effective))
  if (openIndex === -1) return [{ source, lineNumbers: mapRawLineNumbers(rawSource, firstLine, trim) }]

  let closeIndex = -1
  for (let i = diagram.length - 1; i > openIndex; i--) {
    if (CLOSE_DIRECTIVE.test(diagram[i].effective)) {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) return [{ source, lineNumbers: mapRawLineNumbers(rawSource, firstLine, trim) }]

  const open = expandDiagramLine(diagram[openIndex])
  const close = expandDiagramLine(diagram[closeIndex])

  const pages: IndexedLine[][] = []
  let current: IndexedLine[] = []
  let sawNewpage = false
  for (const entry of diagram.slice(openIndex + 1, closeIndex)) {
    if (NEW_PAGE.test(entry.effective)) {
      sawNewpage = true
      pages.push(current)
      current = []
    } else {
      current.push(...expandDiagramLine(entry))
    }
  }
  if (!sawNewpage) {
    if (trim && !OPEN_DIRECTIVE.test(source)) {
      const sliced = diagram.slice(openIndex, closeIndex + 1).flatMap(expandDiagramLine)
      return [{ source: sliced.map((item) => item.text).join('\n'), lineNumbers: sliced.map((item) => item.line) }]
    }
    return [{ source, lineNumbers: mapRawLineNumbers(rawSource, firstLine, trim) }]
  }
  pages.push(current)

  return pages
    .map(trimPageLines)
    .filter((page) => page.length > 0)
    .map((page) => {
      const combined = [...open, ...page, ...close]
      return {
        source: combined.map((item) => item.text).join('\n'),
        lineNumbers: combined.map((item) => item.line)
      }
    })
}

/** The engine accepts one diagram per render. A source can contain several, each with its own pages and line maps. */
export function splitPlantUmlPageSources(source: string): PlantUmlPage[] {
  const diagrams: DiagramLine[][] = []
  let lines: DiagramLine[] = []
  let diagramEnded = false
  let nextStart = -1
  let continued = false
  let inComment = false
  let paused = false
  let commentPrefix = ''
  let lineNumber = 0
  for (const line of source.split(/(?<=\n)/)) {
    lineNumber++
    const body = line.replace(/\r?\n$/, '')
    const effective = stripCommentPrefix(body, commentPrefix)
    if (paused) {
      if (OPEN_DIRECTIVE.test(effective) || CLOSE_DIRECTIVE.test(effective)) {
        paused = false
      } else {
        const prev = lines[lines.length - 1]
        prev.raw += line
        prev.effective += `\n${body}`
        const unpausePrefix = matchUnpausePrefix(body)
        if (unpausePrefix !== null) {
          commentPrefix = unpausePrefix
          paused = false
        }
        continue
      }
    }
    if (inComment) {
      const prev = lines[lines.length - 1]
      prev.raw += line
      prev.effective += `\n${effective}`
      inComment = !effective.includes("'/")
      continue
    }
    const blockComment = parseBlockCommentLine(effective)
    if (blockComment) {
      if (continued) {
        const prev = lines[lines.length - 1]
        prev.raw += line
        prev.effective += `\n${effective}`
        inComment = !blockComment.closed
        if (blockComment.closed && javaTrimStart(blockComment.tail).length > 0) {
          continued = /(?<!\\)\\$/.test(blockComment.tail)
        }
      } else {
        inComment = !blockComment.closed
        lines.push({ raw: line, effective, startLine: lineNumber })
      }
      continue
    }
    // PlantUML skips quote comments while resolving an active continuation,
    // but a quote comment ending in a single backslash still initiates one.
    if (isQuoteCommentLine(effective)) {
      if (continued) {
        const prev = lines[lines.length - 1]
        prev.raw += line
        prev.effective += `\n${effective}`
      } else {
        lines.push({ raw: line, effective, startLine: lineNumber })
        continued = /(?<!\\)\\\r?\n$/.test(line)
      }
      continue
    }
    if (!continued && PAUSE_DIRECTIVE.test(effective)) {
      lines.push({ raw: line, effective, startLine: lineNumber })
      paused = true
      continue
    }
    if (continued) {
      const prev = lines[lines.length - 1]
      prev.raw += line
      prev.effective += `\n${effective}`
    } else {
      if (OPEN_DIRECTIVE.test(effective)) {
        if (!commentPrefix || !body.startsWith(commentPrefix)) {
          commentPrefix = ''
        }
        if (diagramEnded) {
          nextStart = lines.length
        }
      } else if (CLOSE_DIRECTIVE.test(effective)) {
        if (nextStart !== -1) {
          diagrams.push(lines.slice(0, nextStart))
          lines = lines.slice(nextStart)
          nextStart = -1
        }
        diagramEnded = true
      }
      lines.push({ raw: line, effective, startLine: lineNumber })
    }
    // PlantUML continues a line ending in one backslash, but treats doubled backslashes as literal text.
    continued = /(?<!\\)\\\r?\n$/.test(line)
  }
  diagrams.push(lines)
  return diagrams.flatMap((diagram) => splitDiagramPages(diagram, diagrams.length > 1))
}

/** The engine accepts one diagram per render. A source can contain several, each with its own pages. */
export function splitPlantUmlPages(source: string): string[] {
  return splitPlantUmlPageSources(source).map((page) => page.source)
}
