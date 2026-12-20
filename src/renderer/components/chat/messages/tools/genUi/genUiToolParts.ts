import { getToolName, isToolUIPart } from 'ai'
import { getNodeValue, type ParseError, parseTree, printParseErrorCode } from 'jsonc-parser'

import { buildGenUiView, isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import type { CherryMessagePart } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

import { parsePartialToolInput } from '../model/textBudget'
import type { ToolCallView } from '../model/toolCallView'

export function isGenUiToolResponse(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  return isGenUiToolName(mcp?.toolName ?? wireName, mcp?.serverId)
}

/** A `render_ui` part the reply shows inline; a failed call stays with the other tool calls. */
export function isGenUiResultPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && part.state !== 'output-error' && isGenUiToolName(getToolName(part))
}

/** The tool input as far as it has arrived; the renderer reads it leniently. */
export function readGenUiInput(view: ToolCallView): unknown {
  if (view.execution.phase !== 'streaming-input') return view.input
  const input = view.execution.partialInput ? parsePartialToolInput(view.execution.partialInput) : view.input
  if (!isPlainRecord(input) || typeof input.elements !== 'string') return input

  const elements = readEncodedElementsPrefix(input.elements)
  return elements ? { ...input, elements } : input
}

function readEncodedElementsPrefix(source: string): unknown[] | undefined {
  try {
    const errors: ParseError[] = []
    const tree = parseTree(source, errors, { disallowComments: true })
    if (tree?.type !== 'array' || errors.length === 0) return undefined

    let unfinishedString = source.length
    for (const { error, offset, length } of errors) {
      // Only missing syntax at EOF and unfinished tokens can be resolved by the next chunk.
      if (offset === source.length) continue
      if (offset + length !== source.length) return undefined
      const code = printParseErrorCode(error)
      if (code === 'UnexpectedEndOfString') {
        // Check that the last token can still become a JSON string, then leave it out until its quote arrives.
        const token = source.slice(offset)
        const escape = /(?:^|[^\\])(?:\\\\)*\\(?:u([\da-f]{0,3}))?$/i.exec(token)
        const padding = escape?.[1] !== undefined ? '0'.repeat(4 - escape[1].length) : escape ? '\\' : ''
        JSON.parse(token + padding + '"')
        unfinishedString = offset
      } else if (code !== 'UnexpectedEndOfNumber') {
        const token = source.slice(offset)
        if (
          code !== 'InvalidSymbol' ||
          (token !== '-' && !['true', 'false', 'null'].some((literal) => literal.startsWith(token)))
        ) {
          return undefined
        }
      }
    }

    const previewTree = unfinishedString === source.length ? tree : parseTree(source.slice(0, unfinishedString))
    const preview: unknown = previewTree && getNodeValue(previewTree)
    return Array.isArray(preview) ? preview : undefined
  } catch {
    return undefined
  }
}

export function projectGenUiPartForCopy(part: CherryMessagePart): CherryMessagePart {
  if (!isToolUIPart(part) || part.state === 'output-error' || !isGenUiToolName(getToolName(part))) return part

  const view = buildGenUiView(part.input)
  if (!view) return part

  const lines: string[] = []
  const visit = (id: string) => {
    const element = view.elements[id]
    switch (element.type) {
      case 'Card':
        if (element.props.title) lines.push(element.props.title)
        if (element.props.description) lines.push(element.props.description)
        break
      case 'Text':
        lines.push(element.props.text)
        break
      case 'Metric': {
        const { label, value, delta } = element.props
        lines.push(`${label}: ${value}${delta ? ` (${delta})` : ''}`)
        break
      }
      case 'Progress': {
        const { label, value } = element.props
        lines.push(`${label ? `${label}: ` : ''}${Math.round(value)}%`)
        break
      }
    }
    element.children.forEach(visit)
  }
  visit(view.root)
  return lines.length ? { type: 'text', text: lines.join('\n') } : part
}
