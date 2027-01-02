import type { SelectionActionItem } from '@shared/data/preference/preferenceTypes'
import { type AgentSelectionAction, isAgentSelectionAction, SelectionActionSchema } from '@shared/types/selection'

/** An open agent window follows the first valid binding with its ID, falling back to the launch action. */
export function resolveAgentSelectionAction(
  initial: AgentSelectionAction,
  items: readonly SelectionActionItem[]
): AgentSelectionAction {
  for (const item of items) {
    if (item.id !== initial.id) continue
    const current = SelectionActionSchema.safeParse(item).data
    if (current) return isAgentSelectionAction(current) ? current : initial
  }
  return initial
}
