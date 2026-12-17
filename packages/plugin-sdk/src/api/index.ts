import type { AgentApi } from './agent'
import type { UiApi } from './ui'
import type { WorkspaceApi } from './workspace'

export type { AgentApi, AgentPageContext, AgentSessionSummary, AgentSummary, CreateAgentSessionInput } from './agent'
export type { UiApi } from './ui'
export type {
  WorkspaceApi,
  WorkspaceEnvironmentProgress,
  WorkspaceOperationOptions,
  WorkspaceSummary
} from './workspace'

/** The host supplies this client. Consumers can request just the operations they use. */
export interface AgentClient extends AgentApi {
  readonly workspaces: WorkspaceApi
  readonly ui: UiApi
}
