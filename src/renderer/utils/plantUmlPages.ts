const OPEN_DIRECTIVE = /^[ \t]*@start\w+/
const CLOSE_DIRECTIVE = /^[ \t]*@end\w*\b/
const NEW_PAGE = /^[ \t]*newpage\b/i

/** The offline engine renders only the first page of a diagram containing `newpage`. */
function splitDiagramPages(diagram: string[], trim: boolean): string[] {
  const source = trim ? diagram.join('').trim() : diagram.join('')
  const lines = diagram.map((line) => line.replace(/\r?\n$/, ''))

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
  if (!sawNewpage) return [source]
  pages.push(current.join('\n'))

  return pages
    .map((page) => page.trim())
    .filter((page) => page.length > 0)
    .map((page) => `${open}\n${page}\n${close}`)
}

/** The engine accepts one diagram per render. A source can contain several, each with its own pages. */
export function splitPlantUmlPages(source: string): string[] {
  const diagrams: string[][] = []
  let lines: string[] = []
  let diagramEnded = false
  let nextStart = -1
  let continued = false
  let inComment = false
  let paused = false
  for (const line of source.split(/(?<=\n)/)) {
    if (paused) {
      if (OPEN_DIRECTIVE.test(line) || CLOSE_DIRECTIVE.test(line)) {
        paused = false
      } else {
        lines[lines.length - 1] += line
        paused = !/^[ \t]*[@\\]unpause/.test(line)
        continue
      }
    }
    if (inComment) {
      lines[lines.length - 1] += line
      inComment = !line.includes("'/")
      continue
    }
    if (!continued && line.trimStart().startsWith("/'")) {
      inComment = !line.trimStart().slice(2).includes("'/")
      lines.push(line)
      continue
    }
    if (!continued && /^[ \t]*[@\\]pause/.test(line)) {
      lines.push(line)
      paused = true
      continue
    }
    if (continued) {
      lines[lines.length - 1] += line
    } else {
      if (OPEN_DIRECTIVE.test(line)) {
        if (diagramEnded) {
          nextStart = lines.length
        }
      } else if (CLOSE_DIRECTIVE.test(line)) {
        if (nextStart !== -1) {
          diagrams.push(lines.slice(0, nextStart))
          lines = lines.slice(nextStart)
          nextStart = -1
        }
        diagramEnded = true
      }
      lines.push(line)
    }
    // PlantUML continues a line ending in one backslash, but treats doubled backslashes as literal text.
    continued = /(?<!\\)\\\r?\n$/.test(line)
  }
  diagrams.push(lines)
  return diagrams.flatMap((diagram) => splitDiagramPages(diagram, diagrams.length > 1))
}
