import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'

import { MAX_PARTIAL_JSON_LENGTH } from '../model/textBudget'
import type { ToolCallView } from '../model/toolCallView'

export function isGenUiToolResponse(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  return isGenUiToolName(mcp?.toolName ?? wireName, mcp?.serverId)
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
