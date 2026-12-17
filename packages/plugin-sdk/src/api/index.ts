import type { AbortSignalLike } from '../shared'
import { createActivation } from './activation'
import {
  createAgentApi,
  type AgentHost,
  type AgentApi,
  type AgentSessionInteractions,
  type RendererAgentApi
} from './agent'
import { createFilesApi, type FilesApi } from './files'
import { createWorkspaceApi, type WorkspaceApi, type WorkspaceHost } from './workspace'

export type {
  AgentApi,
  AgentSessionInteractions,
  RendererAgentApi,
  AgentPageContext,
  AgentSessionSummary,
  AgentSummary,
  CreateAgentSessionInput
} from './agent'
export type { FilesApi } from './files'
export type {
  WorkspaceApi,
  WorkspaceEnvironmentProgress,
  WorkspaceOperationOptions,
  WorkspaceSummary
} from './workspace'

export interface ServerPluginApi {
  readonly agent: AgentApi
  readonly workspace: WorkspaceApi
}

export interface PluginApi extends ServerPluginApi {
  readonly agent: RendererAgentApi
  readonly files: FilesApi
}

interface WindowCommands {
  sessions: AgentSessionInteractions
  files: FilesApi
}

export type PluginHost = AgentHost & WorkspaceHost

/** The window adapter grants interaction commands only to renderer activations. */
export function createPluginApi(host: PluginHost, lifetime: AbortSignalLike): ServerPluginApi
export function createPluginApi(host: PluginHost, lifetime: AbortSignalLike, window: WindowCommands): PluginApi
export function createPluginApi(
  host: PluginHost,
  lifetime: AbortSignalLike,
  window?: WindowCommands
): ServerPluginApi | PluginApi {
  const activation = createActivation(lifetime)
  const workspace = createWorkspaceApi(host, activation)
  if (!window) return { agent: createAgentApi(host, activation), workspace }
  return {
    agent: createAgentApi(host, activation, window.sessions),
    workspace,
    files: createFilesApi(window.files, activation)
  }
}
