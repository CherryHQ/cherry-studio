import { getToolName, isToolUIPart } from 'ai'
import { parse as parsePartialJson } from 'partial-json'

import { buildGenUiView, isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import type { CherryMessagePart } from '@shared/data/types/message'

export function isGenUiToolResponse(response: McpToolResponse | NormalToolResponse): boolean {
  const { tool } = response
  return isGenUiToolName(tool.name, tool.type === 'mcp' && 'serverId' in tool ? tool.serverId : undefined)
}

/** A `render_ui` part the reply shows inline; a failed call stays with the other tool calls. */
export function isGenUiResultPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && part.state !== 'output-error' && isGenUiToolName(getToolName(part))
}

/** The tool input as far as it has arrived; the renderer reads it leniently. */
export function readGenUiInput(response: McpToolResponse | NormalToolResponse): unknown {
  if (!response.partialArguments) return response.arguments
  try {
    return parsePartialJson(response.partialArguments)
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
