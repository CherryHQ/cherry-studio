export interface AgentSessionEnvironmentScope {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly pluginId: string
  readonly provisionerId: string
}

export interface AgentSessionScope {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly environment?: AgentSessionEnvironmentScope | null
  readonly isStreaming: boolean
}

/** Why releasing a workspace environment may lose work. Keys resolve in the plugin's i18n namespace. */
export interface WorkspaceEnvironmentReleaseRisk {
  readonly messageKey: string
  readonly params?: Readonly<Record<string, string | number>>
}

/** A provisioner-specific choice shown with the release confirmation. */
export interface WorkspaceEnvironmentReleaseOption {
  readonly id: string
  readonly labelKey: string
  readonly defaultChecked: boolean
}

export interface WorkspaceEnvironmentProgress {
  readonly stageKey: string
  /** A sanitized diagnostic line for display only. Never include raw command arguments or credentials. */
  readonly logLine?: string
  readonly warningKey?: string
  readonly completed?: number
  readonly total?: number
}

export interface AgentSummary {
  readonly id: string
  readonly name: string
  readonly model?: string | null
}

export interface WorkspaceSummary {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly icon?: string | null
}

export interface AgentSessionSummary {
  readonly id: string
  readonly agentId: string | null
  readonly name: string
  readonly workspaceId: string | null
  readonly workspacePath: string | null
  readonly environmentId: string | null
  readonly environmentName: string | null
  readonly updatedAt: string
}

export type CreateAgentSessionInput = {
  readonly agentId: string
  readonly name: string
} & (
  | { readonly workspaceId?: never; readonly provisioner?: never }
  | {
      readonly workspaceId: string
      readonly provisioner?: {
        readonly pluginId: string
        readonly provisionerId: string
        readonly options: AgentEnvironmentOptions
      }
    }
)

export type AgentEnvironmentOptions =
  | string
  | number
  | boolean
  | null
  | AgentEnvironmentOptions[]
  | { [key: string]: AgentEnvironmentOptions }

export interface AgentPageContext {
  readonly id: string
  readonly content: string
}
