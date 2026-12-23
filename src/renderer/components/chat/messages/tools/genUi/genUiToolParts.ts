import { getToolName, isToolUIPart } from 'ai'

import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { getGenUiText } from '@renderer/utils/message/genUiText'
import type { CherryMessagePart } from '@shared/data/types/message'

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
  if (view.execution.phase === 'streaming-input' && view.execution.partialInput) {
    return parsePartialToolInput(view.execution.partialInput)
  }
  return view.input
}

export function projectGenUiPartForCopy(part: CherryMessagePart): CherryMessagePart {
  if (!isToolUIPart(part) || part.state === 'output-error' || !isGenUiToolName(getToolName(part))) return part

  const text = getGenUiText(part.input, 'text')
  return text ? { type: 'text', text } : part
}
