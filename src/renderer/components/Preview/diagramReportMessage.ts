/**
 * Source-free summaries of diagram render failures. The parsers quote the diagram source in their
 * messages: Details shows the original on this device, while logs and exported or uploaded
 * diagnostics carry only the category and position returned here.
 */

const MERMAID_PARSE_ERROR = /^Diagram parse error \([\w-]+\)/
const MERMAID_SOURCE_FREE_MESSAGES = [
  /^Diagram parse error \([\w-]+\): Unexpected character at \d+$/,
  /^No Mermaid diagram type detected$/,
  /^Diagram took longer than \d+ s to render$/,
  /^Diagram renderer stopped unexpectedly$/
]
const GRAPHVIZ_SYNTAX_ERROR = /syntax error in line \d+(?: scanning a quoted string)?/
const PLANTUML_LINE = /^(\d+): /
const PLANTUML_SYNTAX_ERROR = /^(?:\d+: )?Syntax Error\?(?: \(Assumed diagram type: [\w ]+\))?$/

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : ''
}

/** Keeps Merman's diagram family, its lexer offset, and the renderer's own fixed messages. */
export function mermaidReportMessage(error: unknown): string {
  const message = messageOf(error).trim()
  if (MERMAID_SOURCE_FREE_MESSAGES.some((pattern) => pattern.test(message))) return message
  return MERMAID_PARSE_ERROR.exec(message)?.[0] ?? 'Mermaid could not render the diagram'
}

/** Keeps Graphviz's syntax-error line and whether it was scanning a quoted string. */
export function graphvizReportMessage(error: unknown): string {
  return GRAPHVIZ_SYNTAX_ERROR.exec(messageOf(error))?.[0] ?? 'Graphviz could not render the diagram'
}

/** Keeps PlantUML's line and plain syntax errors; include targets and assertions quote the source. */
export function plantUmlReportMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return error.message
  const message = messageOf(error).trim()
  if (PLANTUML_SYNTAX_ERROR.test(message)) return message
  return `${PLANTUML_LINE.exec(message)?.[0] ?? ''}PlantUML could not render the diagram`
}
