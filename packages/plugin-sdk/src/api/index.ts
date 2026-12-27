import type { AbortSignalLike } from '../shared'
import { createActivation } from './activation'
import {
  createAgentApi,
  type AgentApi,
  type AgentHostContract,
  type AgentWindowCommands,
  type RendererAgentApi
} from './agent'
import type { HostApiTransport } from './contract'
import { createFilesApi, type FilesApi } from './files'
import { createWindowApi, type WindowApi } from './window'
import { createWorkspaceApi, type WorkspaceApi, type WorkspaceHostContract } from './workspace'

export type {
  AnyHostOperation,
  HostApiTransport,
  HostCallOptions,
  HostOperation,
  HostOperationAt,
  HostOperationCallArgs,
  HostOperationHandler,
  HostOperationInput,
  HostOperationOutput,
  HostOperationPath,
  HostOperationProgress,
  HostOperationTree
} from './contract'
export type {
  AgentApi,
  AgentHostContract,
  AgentPageContext,
  AgentSessionInteractions,
  AgentSessionSummary,
  AgentSummary,
  AgentWindowCommands,
  CreateAgentSessionInput,
  RendererAgentApi
} from './agent'
export type { FilesApi } from './files'
export type { PluginNotificationInput, WindowApi } from './window'
export type {
  WorkspaceApi,
  WorkspaceEnvironmentProgress,
  WorkspaceHostContract,
  WorkspaceOperationOptions,
  WorkspaceSummary
} from './workspace'

export type HostApiContract = {
  readonly agent: AgentHostContract
  readonly workspace: WorkspaceHostContract
}

export interface ServerPluginApi {
  readonly agent: AgentApi
  readonly workspace: WorkspaceApi
}

export interface PluginApi extends ServerPluginApi {
  readonly agent: RendererAgentApi
  readonly files: FilesApi
  readonly window: WindowApi
}

export interface PluginWindowCommands {
  readonly agent: AgentWindowCommands
  readonly files: FilesApi
  readonly window: WindowApi
}

/** The window adapter grants domain interaction commands only to renderer activations. */
export function createPluginApi(
  transport: HostApiTransport<HostApiContract>,
  lifetime: AbortSignalLike
): ServerPluginApi
export function createPluginApi(
  transport: HostApiTransport<HostApiContract>,
  lifetime: AbortSignalLike,
  window: PluginWindowCommands
): PluginApi
export function createPluginApi(
  transport: HostApiTransport<HostApiContract>,
  lifetime: AbortSignalLike,
  window?: PluginWindowCommands
): ServerPluginApi | PluginApi {
  const activation = createActivation(lifetime)
  const workspace = createWorkspaceApi(transport, activation)
  if (!window) return { agent: createAgentApi(transport, activation), workspace }
  return {
    agent: createAgentApi(transport, activation, window.agent),
    workspace,
    files: createFilesApi(window.files, activation),
    window: createWindowApi(window.window, activation)
  }
}
