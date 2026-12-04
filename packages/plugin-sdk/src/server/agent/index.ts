import type { CallContext, PluginEntityWriteIntent } from '..'
import { defineProvider, type StandardSchemaV1 } from '../../shared'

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
  readonly completed?: number
  readonly total?: number
}

/**
 * Provisions an isolated execution environment from a user workspace (for
 * example an isolated copy) and owns releasing its directory. The host owns the
 * `agent_workspace_environment` row, session binding, and confirmation UI;
 * `state` is stored as plugin entity state on the `workspace_environment`
 * entity, validated with `stateSchema`, and passed back on every call.
 * `entityWrites` commit in the same transaction as the new environment and
 * Session. `ctx.signal` cancels `provision`; the host calls `rollback` when
 * the provisioned directory cannot be committed.
 */
export interface AgentWorkspaceProvisioner<TOptions = unknown, TState = unknown> {
  /** Unique per plugin; the host stores `(pluginId, id)` explicitly on the environment row. */
  readonly id: string
  readonly labelKey: string
  readonly optionsSchema: StandardSchemaV1<unknown, TOptions>
  readonly stateSchema: StandardSchemaV1<unknown, TState>
  isApplicable(input: { readonly parentPath: string }, ctx: CallContext): Promise<boolean>
  provision(
    input: {
      readonly parentPath: string
      readonly options: TOptions
      readonly onProgress: (progress: WorkspaceEnvironmentProgress) => void
    },
    ctx: CallContext
  ): Promise<{
    readonly path: string
    readonly name: string
    readonly state: TState
    readonly entityWrites?: readonly PluginEntityWriteIntent[]
  }>
  rollback(input: { readonly path: string; readonly state: TState }, ctx: CallContext): Promise<void>
  inspectRelease(
    input: { readonly path: string; readonly state: TState },
    ctx: CallContext
  ): Promise<{
    readonly risks: readonly WorkspaceEnvironmentReleaseRisk[]
    readonly options: readonly WorkspaceEnvironmentReleaseOption[]
  }>
  /** `force` is true only after the user confirmed the reported risks. */
  release(
    input: {
      readonly path: string
      readonly state: TState
      readonly force: boolean
      readonly options: Readonly<Record<string, boolean>>
    },
    ctx: CallContext
  ): Promise<void>
}

export const agentWorkspaceProvisionerToken = defineProvider<AgentWorkspaceProvisioner>('agent.workspace.provisioner')
