export interface AgentSessionScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly isStreaming: boolean
}
