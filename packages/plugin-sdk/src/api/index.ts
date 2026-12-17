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

/** Compatibility shape for existing useAgentClient consumers. */
export interface AgentClient extends AgentApi {
  readonly workspaces: WorkspaceApi
  readonly ui: UiApi
}

export interface ServerPluginApi {
  readonly agent: AgentApi['agents'] & Pick<AgentApi, 'sessions' | 'turns'>
  readonly workspace: WorkspaceApi
}

export interface PluginApi extends ServerPluginApi {
  readonly ui: UiApi
}

/** Bind commands to one activation. Capturing a method must not extend its lifetime. */
export function createPluginApi(host: PluginApi, assertActive: () => void): PluginApi
export function createPluginApi(host: ServerPluginApi, assertActive: () => void): ServerPluginApi
export function createPluginApi(
  host: ServerPluginApi | PluginApi,
  assertActive: () => void
): ServerPluginApi | PluginApi {
  function bind<Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      assertActive()
      return call(...args)
    }
  }

  const { agent, workspace } = host
  const api: ServerPluginApi = {
    agent: {
      list: bind(agent.list),
      sessions: { get: bind(agent.sessions.get), create: bind(agent.sessions.create) },
      turns: { submit: bind(agent.turns.submit), cancel: bind(agent.turns.cancel) }
    },
    workspace: { list: bind(workspace.list), register: bind(workspace.register) }
  }
  if (!('ui' in host)) return api
  const { ui } = host
  return {
    ...api,
    ui: {
      pickDirectory: bind(ui.pickDirectory),
      confirmSessionDeletion: bind(ui.confirmSessionDeletion),
      openSession(id) {
        assertActive()
        ui.openSession(id)
      }
    }
  }
}

/** Adapt the existing activation without opening another session or transport. */
export function asAgentClient({ agent, workspace, ui }: PluginApi): AgentClient {
  return { agents: { list: agent.list }, sessions: agent.sessions, turns: agent.turns, workspaces: workspace, ui }
}
