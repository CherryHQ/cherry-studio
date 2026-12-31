const OPEN_DIRECTIVE = /^[^\S\r\n]*@start\w+/
const CLOSE_DIRECTIVE = /^[^\S\r\n]*[@\\]end\w*\b/
const NEW_PAGE = /^[^\S\r\n]*newpage\b/i
const PAUSE_DIRECTIVE = /^[^\S\r\n]*(?:[@\\]pause|!exit[^\S\r\n]*$)/
const UNPAUSE_MARKER = /[@\\]unpause/g
const HTML_TAG = /<[^<>]*>/g
const NON_WORD_ONLY = /^[^\w\r\n]*$/

interface DiagramLine {
  raw: string
  effective: string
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

/** The offline engine renders only the first page of a diagram containing `newpage`. */
function splitDiagramPages(diagram: DiagramLine[], trim: boolean): string[] {
  const rawSource = diagram.map((line) => line.raw).join('')
  const source = trim ? rawSource.trim() : rawSource
  const lines = diagram.map((line) => line.effective)

  const openIndex = lines.findIndex((line) => OPEN_DIRECTIVE.test(line))
  if (openIndex === -1) return [source]

  let closeIndex = -1
  for (let i = lines.length - 1; i > openIndex; i--) {
    if (CLOSE_DIRECTIVE.test(lines[i])) {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) return [source]

  const open = lines[openIndex]
  const close = lines[closeIndex]

  const pages: string[] = []
  let current: string[] = []
  let sawNewpage = false
  for (const line of lines.slice(openIndex + 1, closeIndex)) {
    if (NEW_PAGE.test(line)) {
      sawNewpage = true
      pages.push(current.join('\n'))
      current = []
    } else {
      current.push(line)
    }
  }
  if (!sawNewpage) {
    return trim && !OPEN_DIRECTIVE.test(source) ? [lines.slice(openIndex, closeIndex + 1).join('\n')] : [source]
  }
  pages.push(current.join('\n'))

  return pages
    .map((page) => page.trim())
    .filter((page) => page.length > 0)
    .map((page) => `${open}\n${page}\n${close}`)
}

/** The engine accepts one diagram per render. A source can contain several, each with its own pages. */
export function splitPlantUmlPages(source: string): string[] {
  const diagrams: DiagramLine[][] = []
  let lines: DiagramLine[] = []
  let diagramEnded = false
  let nextStart = -1
  let continued = false
  let inComment = false
  let paused = false
  let commentPrefix = ''
  for (const line of source.split(/(?<=\n)/)) {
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
    if (!continued && effective.trimStart().startsWith("/'")) {
      inComment = !effective.trimStart().slice(2).includes("'/")
      lines.push({ raw: line, effective })
      continue
    }
    if (!continued && PAUSE_DIRECTIVE.test(effective)) {
      lines.push({ raw: line, effective })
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
      lines.push({ raw: line, effective })
    }
    // PlantUML continues a line ending in one backslash, but treats doubled backslashes as literal text.
    continued = /(?<!\\)\\\r?\n$/.test(line)
  }
  diagrams.push(lines)
  return diagrams.flatMap((diagram) => splitDiagramPages(diagram, diagrams.length > 1))
}
