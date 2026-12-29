import type {
  WorkspaceEnvironmentProgress,
  WorkspaceEnvironmentReleaseRisk,
  WorkspaceEnvironmentReleaseOption
} from '@cherrystudio/protocol/domain/agent-session'

import { type CallContext, defineCollectorHook, defineObserverHook, type PluginEntityWriteIntent } from '..'
import { defineProvider, type StandardSchemaV1 } from '../../shared'

export type { WorkspaceEnvironmentProgress, WorkspaceEnvironmentReleaseRisk, WorkspaceEnvironmentReleaseOption }

/**
 * Provisions an isolated execution environment from a user workspace (for
 * example an isolated copy) and owns releasing its directory. The host owns the
 * `agent_workspace_environment` row (including `provisioner_state_json`),
 * session binding, and confirmation UI; `state` is persisted on the host row,
 * validated with `stateSchema`, survives plugin Clear Data until release, and is
 * passed back on every call. Optional `entityWrites` (`'created-environment'` on
 * `'workspace_environment'`) commit in `plugin_entity_state` in the same
 * transaction as the new environment and Session and are purged on Clear Data or
 * row deletion. `ctx.signal` cancels `provision`; the host calls `rollback` when
 * the provisioned directory cannot be committed.
 */
export interface AgentWorkspaceProvisioner<TOptions = unknown, TState = unknown> {
  /** Unique per plugin; the host stores `(pluginId, id)` explicitly on the environment row. */
  readonly id: string
  readonly labelKey: string
  readonly optionsSchema: StandardSchemaV1<unknown, TOptions>
  readonly stateSchema: StandardSchemaV1<unknown, TState>
  isApplicable(input: { readonly parentPath: string }, ctx: CallContext): Promise<boolean>
  /**
   * Optional project-level default for new sessions in this workspace. Return the
   * provisioner options to preselect this provisioner, or `null` for current checkout.
   */
  getSessionDefault?(
    input: { readonly workspaceId: string; readonly parentPath: string },
    ctx: CallContext
  ): Promise<TOptions | null>
  /** Persists the project-level default for new sessions; `null` selects current checkout. */
  setSessionDefault?(
    input: { readonly workspaceId: string; readonly parentPath: string; readonly options: TOptions | null },
    ctx: CallContext
  ): Promise<void>
  provision(
    input: {
      readonly workspaceId?: string
      readonly parentPath: string
      readonly options: TOptions
      /** The source session's current code baseline, independent of the history checkpoint. */
      readonly source?: {
        readonly kind: 'fork'
        readonly workingDirectory: string
        readonly environmentState?: TState
        /**
         * Await before provisioning any resources. The host journals rollback state, exclusively creates
         * the requested empty directory, then records its identity. Use the returned checkpoint to record
         * additional resource ownership. The host also compensates a failed or interrupted provision.
         */
        prepareDirectory(path: string, state: TState): Promise<{ checkpoint(state: TState): Promise<void> }>
      }
      /**
       * Optional host reservation hook for ordinary (non-fork) provisioning.
       * Call before creating the destination directory so concurrent cleanup
       * cannot delete it before the database row is published or rolled back.
       */
      readonly reserveDirectory?: (path: string) => void
      readonly onProgress: (progress: WorkspaceEnvironmentProgress) => void
    },
    ctx: CallContext
  ): Promise<{
    readonly path: string
    readonly name: string
    readonly state: TState
    readonly entityWrites?: readonly PluginEntityWriteIntent[]
  }>
  /** Idempotent: recovery may retry after a crash between rollback and journal removal. */
  rollback(
    input: {
      readonly path: string
      readonly state: TState
      /** Only clean up other checkpointed resources. Never remove a replacement at this path. */
      readonly directoryMissing?: boolean
    },
    ctx: CallContext
  ): Promise<void>
  /** Opt in only if release protects ignored files, checks provider activity and revalidates before dispatch. */
  readonly supportsUnattendedRelease?: true
  inspectRelease(
    input: {
      readonly path: string
      readonly state: TState
    },
    ctx: CallContext
  ): Promise<{
    readonly risks: readonly WorkspaceEnvironmentReleaseRisk[]
    readonly options: readonly WorkspaceEnvironmentReleaseOption[]
  }>
  /** Optional host-safe display metadata extracted by the provisioner from its validated state. */
  describeState?(state: TState): { readonly label?: string | null }
  /** `force` is true only after the user confirmed the reported risks. */
  release(
    input: {
      readonly path: string
      readonly state: TState
      /** Call after asynchronous preparation immediately before deleting files. Throws if the host revoked release. */
      readonly assertCurrent?: () => void
      /** Reject recent or unknown activity and preserve local files, including ignored files. */
      readonly unattended?: { readonly cutoffMs: number }
      readonly force: boolean
      readonly options: Readonly<Record<string, boolean>>
    },
    ctx: CallContext
  ): Promise<void>
}

export const agentWorkspaceProvisionerToken = defineProvider<AgentWorkspaceProvisioner>('agent.workspace.provisioner')

export interface AgentWorkspaceStorageRoots {
  readonly activeEnvironmentsRoot: string
  readonly defaultEnvironmentsRoot: string
}

/** Discover and remove empty provisioning leftovers only under the managed default root. */
export interface AgentWorkspaceStorageProvider {
  readonly id: string
  getRoots(ctx: CallContext): Promise<AgentWorkspaceStorageRoots>
  scanOrphanDirectories(
    input: { readonly excludedPaths: readonly string[] },
    ctx: CallContext
  ): Promise<readonly string[]>
  removeOrphanDirectory(
    input: {
      readonly path: string
      readonly protectedPaths: readonly string[]
      /** Recheck live claims and provider identity immediately before removal. */
      readonly assertCurrent?: () => void
    },
    ctx: CallContext
  ): Promise<void>
}

export const agentWorkspaceStorageProviderToken =
  defineProvider<AgentWorkspaceStorageProvider>('agent.workspace.storage')

export interface AgentManagedRepository {
  readonly name: string
  readonly displayPath: string
  readonly path: string
  readonly hasLocalWork: boolean
  readonly hasActiveCloneLock: boolean
  readonly inUse: boolean
}

/** Repository dependencies and removal are independent of environment provisioning. */
export interface AgentRepositoryStorageProvider {
  readonly id: string
  getRoot(ctx: CallContext): Promise<string>
  listRepos(ctx: CallContext): Promise<readonly AgentManagedRepository[]>
  removeRepo(
    input: {
      readonly path: string
      readonly protectedPaths: readonly string[]
      readonly confirmLocalWork?: boolean
      /** Recheck live claims and provider identity immediately before removal. */
      readonly assertCurrent?: () => void
    },
    ctx: CallContext
  ): Promise<void>
}

export const agentRepositoryStorageProviderToken =
  defineProvider<AgentRepositoryStorageProvider>('agent.repository.storage')

export interface AgentContextInput {
  /** The Agent's working directory for this runtime connection. */
  readonly workspacePath: string
}

export interface AgentContextItem {
  /** Stable key; the host orders items by it so the prompt stays cache-friendly. */
  readonly id: string
  /** Markdown the Agent should know about this workspace, kept short. */
  readonly content: string
}

/**
 * Collected whenever the host builds or refreshes an Agent system prompt.
 * Return `null` when the plugin has nothing to add. Slow handlers are
 * skipped after the host's time budget.
 */
export const agentContextProviderHook = defineCollectorHook<AgentContextInput, AgentContextItem>(
  'agent.context.provide'
)
/**
 * Input passed when an Agent session turn starts executing in a workspace.
 * User prompt text is intentionally omitted so observer hooks do not receive
 * raw user input by default.
 */
export interface AgentTurnBeforeInput {
  /** Runtime-initiated work may have edited the workspace before the host learned of the turn. */
  timing: 'before-send' | 'already-running'
  sessionId: string
  workspacePath?: string
  assistantMessageId: string
}

/**
 * Input passed when an Agent session turn reaches a terminal boundary (`turn`).
 */
export interface AgentTurnAfterInput {
  sessionId: string
  workspacePath?: string
  assistantMessageId: string
  status: 'completed' | 'failed' | 'stopped'
}

/**
 * Check `timing` before using this observation as a pre-edit baseline.
 */
export const agentTurnBeforeHook = defineObserverHook<AgentTurnBeforeInput>('agent.turn.before')

/**
 * Observed when an Agent turn finishes (`boundary === 'turn'`).
 */
export const agentTurnAfterHook = defineObserverHook<AgentTurnAfterInput>('agent.turn.after')
