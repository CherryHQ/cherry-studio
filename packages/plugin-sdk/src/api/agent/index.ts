import type {
  AgentPageContext,
  AgentSessionSummary,
  AgentSummary,
  CreateAgentSessionInput
} from '@cherrystudio/protocol/domain/agent-session'

import type { WorkspaceOperationOptions } from '../workspace'

export type { AgentPageContext, AgentSessionSummary, AgentSummary, CreateAgentSessionInput }

export interface AgentApi {
  readonly agents: { list(): Promise<readonly AgentSummary[]> }
  readonly sessions: {
    get(sessionId: string): Promise<AgentSessionSummary | null>
    create(input: CreateAgentSessionInput, options?: WorkspaceOperationOptions): Promise<AgentSessionSummary>
  }
  readonly turns: {
    /** Submit one context snapshot. The result reports acceptance, not completion. */
    submit(sessionId: string, text: string, context?: readonly AgentPageContext[]): Promise<boolean>
    cancel(sessionId: string): Promise<void>
  }
}
