import { getToolName, isToolUIPart } from 'ai'

import { genUiToPlainText, isGenUiToolName, readGenUi } from '@cherrystudio/gen-ui-protocol'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MAX_PARTIAL_JSON_LENGTH } from '../model/textBudget'
import type { ToolCallView } from '../model/toolCallView'

export function isGenUiToolResponse(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  return isGenUiToolName(mcp?.toolName ?? wireName, mcp?.serverId)
}

/** A `render_ui` part the reply shows inline; a failed call stays with the other tool calls. */
export function isGenUiResultPart(part: CherryMessagePart): boolean {
  return isToolUIPart(part) && part.state !== 'output-error' && isGenUiToolName(getToolName(part))
}

/** The tool input, as text while it is still arriving; the renderer reads it leniently. */
export function genUiSource(view: ToolCallView): unknown {
  const { execution } = view
  if (execution.phase === 'streaming-input' && execution.partialInput) {
    // Past this budget, re-reading the growing text on every delta would stall the stream.
    return execution.partialInput.length > MAX_PARTIAL_JSON_LENGTH ? undefined : execution.partialInput
  }
  return view.input
}

export function projectGenUiPartForCopy(part: CherryMessagePart): CherryMessagePart {
  if (!isToolUIPart(part) || part.state === 'output-error' || !isGenUiToolName(getToolName(part))) return part

  const document = readGenUi(part.input)
  if (!document) return part

  const text = genUiToPlainText(document)
  return text ? { type: 'text', text } : part
}
