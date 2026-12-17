import { getToolName, isToolUIPart } from 'ai'

import { buildGenUiView, isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import type { CherryMessagePart } from '@shared/data/types/message'

import { parsePartialToolInput } from '../model/textBudget'
import type { ToolCallView } from '../model/toolCallView'

const TREND_ARROW = { up: '↑', down: '↓', flat: '→' } as const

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
  if (view.execution.phase === 'streaming-input' && view.execution.partialInput) {
    return parsePartialToolInput(view.execution.partialInput)
  }
  return view.input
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
        const { label, value, delta, trend } = element.props
        const direction = trend ? `${TREND_ARROW[trend]} ` : ''
        lines.push(`${label}: ${value}${delta ? ` (${direction}${delta})` : ''}`)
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
