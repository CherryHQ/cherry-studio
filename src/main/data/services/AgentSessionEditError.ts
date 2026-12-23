import type { AgentSessionBusyDetail, AgentSessionEditFailureReason } from '@shared/ai/agentSessionEdit'

export class AgentSessionEditError extends Error {
  constructor(
    readonly reason: AgentSessionEditFailureReason,
    readonly detail?: AgentSessionBusyDetail
  ) {
    super(reason)
    this.name = 'AgentSessionEditError'
  }
}
