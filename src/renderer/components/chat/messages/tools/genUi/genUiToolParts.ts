import { getToolName, isToolUIPart } from 'ai'
import { parse as parsePartialJson } from 'partial-json'

import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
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
