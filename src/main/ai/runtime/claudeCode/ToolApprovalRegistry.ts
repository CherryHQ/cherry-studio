import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk'

import type { DispatchDecision } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { withUserDenialFeedback } from '@shared/ai/toolDenialFeedback'

/**
 * Map a neutral `DispatchDecision` to the Claude Agent SDK `PermissionResult`
 * the `canUseTool` promise must resolve with. `originalInput` is the fallback
 * when an approval carries no edited input.
 */
export function decisionToPermissionResult(
  decision: DispatchDecision,
  originalInput: Record<string, unknown>
): PermissionResult {
  return decision.approved
    ? { behavior: 'allow', updatedInput: decision.updatedInput ?? originalInput }
    : {
        behavior: 'deny',
        message:
          decision.reasonSource === 'user'
            ? withUserDenialFeedback(decision.reason)
            : decision.reasonSource === 'delegation-parent'
              ? decision.reason
                ? `The delegating parent agent denied this tool call: ${decision.reason}`
                : 'The delegating parent agent denied permission for this tool'
              : (decision.reason ?? 'User denied permission for this tool')
      }
}
