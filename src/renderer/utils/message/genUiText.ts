import { getToolName, isToolUIPart } from 'ai'

import { GEN_UI_FENCE_LANGUAGE, genUiToMarkdown, isGenUiToolName, readGenUi } from '@cherrystudio/gen-ui-protocol'
import type { CherryMessagePart } from '@shared/data/types/message'

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/

/** A `render_ui` part the reply shows inline; a failed call stays with the other tool calls. */
export function isGenUiResultPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && part.state !== 'output-error' && isGenUiToolName(getToolName(part))
}

/** A stored `render_ui` part as Markdown, or undefined for any other part. */
export function genUiPartToMarkdown(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part) || !isGenUiResultPart(part)) return undefined
  const document = readGenUi(part.input)
  return document ? genUiToMarkdown(document) : ''
}

function closesFence(line: string, marker: string): boolean {
  const trimmed = line.replace(/^ {0,3}/, '').trimEnd()
  return trimmed.length >= marker.length && [...trimmed].every((char) => char === marker[0])
}

/**
 * Replaces each closed `gen-ui` fence that reads as a UI with its Markdown. Other fences are copied
 * whole, so a `gen-ui` example quoted inside them stays code; a fence that does not read stays as written.
 */
export function genUiFencesToMarkdown(text: string): string {
  if (!text.includes(GEN_UI_FENCE_LANGUAGE)) return text
  const lines = text.split('\n')
  const output: string[] = []
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE_OPEN.exec(lines[index])
    if (!open) {
      output.push(lines[index])
      continue
    }
    const [, marker, language] = open
    let close = index + 1
    while (close < lines.length && !closesFence(lines[close], marker)) close++
    const document =
      language === GEN_UI_FENCE_LANGUAGE && close < lines.length
        ? readGenUi(lines.slice(index + 1, close).join('\n'))
        : undefined
    output.push(...(document ? [genUiToMarkdown(document)] : lines.slice(index, close + 1)))
    index = close
  }
  return output.join('\n')
}
