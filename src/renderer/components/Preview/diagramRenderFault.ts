/**
 * Source-free render faults for diagram previews. Merman and Graphviz quote the diagram source in
 * their parser messages, and a render cause reaches diagnostic exports and uploads through Details.
 * These keep only the parser category and positions, as `EChartsPreview` does for JSON.
 */

const MERMAID_PARSE_ERROR = /^Diagram parse error \(([\w-]+)\)/
const MERMAID_SOURCE_FREE_MESSAGES = [
  /^No Mermaid diagram type detected$/,
  /^Diagram took longer than \d+ s to render$/,
  /^Diagram renderer stopped unexpectedly$/
]
const GRAPHVIZ_SYNTAX_ERROR = /syntax error in line (\d+)( scanning a quoted string)?/

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : ''
}

/** Keeps Merman's diagram family and character offsets, and the renderer's own fixed messages. */
export function mermaidRenderFault(error: unknown): Error {
  const message = messageOf(error).trim()
  if (MERMAID_SOURCE_FREE_MESSAGES.some((pattern) => pattern.test(message))) return new Error(message)
  const family = MERMAID_PARSE_ERROR.exec(message)?.[1]
  if (!family) return new Error('Mermaid could not render the diagram')
  const offsets = [...message.matchAll(/\bat (\d+)\b/g)].map((match) => match[1])
  return new SyntaxError(`Diagram parse error (${family})${offsets.length ? ` at ${offsets.join(', ')}` : ''}`)
}

/** Keeps Graphviz's syntax-error line and whether it was scanning a quoted string. */
export function graphvizRenderFault(error: unknown): Error {
  const match = GRAPHVIZ_SYNTAX_ERROR.exec(messageOf(error))
  if (!match) return new Error('Graphviz could not render the diagram')
  return new SyntaxError(`syntax error in line ${match[1]}${match[2] ?? ''}`)
}
