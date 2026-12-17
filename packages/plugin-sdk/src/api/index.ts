import { type AbortSignalLike, PluginError, PluginErrorCode } from '../shared'
import type {
  AgentApi,
  AgentSessionInteractions,
  RendererAgentApi,
  CreateAgentSessionInput,
  AgentSessionSummary
} from './agent'
import type { FilesApi } from './files'
import type { WorkspaceApi, WorkspaceEnvironmentProgress } from './workspace'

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

interface PluginCommands {
  agent: Omit<AgentApi, 'sessions'> & {
    sessions: Pick<AgentApi['sessions'], 'get'> & {
      create(
        input: CreateAgentSessionInput,
        progress: (value: WorkspaceEnvironmentProgress) => void
      ): {
        result: Promise<AgentSessionSummary>
        cancel?: () => void
      }
    }
  }
  workspace: WorkspaceApi
}

/** Bind commands to one activation. Capturing a method must not extend its lifetime. */
export function createPluginApi(host: PluginCommands, lifetime: AbortSignalLike): ServerPluginApi
export function createPluginApi(host: PluginCommands, lifetime: AbortSignalLike, window: WindowCommands): PluginApi
export function createPluginApi(
  host: PluginCommands,
  lifetime: AbortSignalLike,
  window?: WindowCommands
): ServerPluginApi | PluginApi {
  function assertActive() {
    if (lifetime.aborted) throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Plugin has been disabled')
  }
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
      sessions: {
        get: bind(agent.sessions.get),
        async create(input, options) {
          assertActive()
          const signal = options?.signal
          signal?.throwIfAborted()
          const operation = agent.sessions.create(input, (progress) => {
            if (!lifetime.aborted && !signal?.aborted) options?.onProgress?.(progress)
          })
          if (!operation.cancel) return operation.result
          const cleanup = () => {
            lifetime.removeEventListener('abort', cancel)
            signal?.removeEventListener('abort', cancel)
          }
          const cancel = () => {
            cleanup()
            operation.cancel?.()
          }
          lifetime.addEventListener('abort', cancel, { once: true })
          signal?.addEventListener('abort', cancel, { once: true })
          if (lifetime.aborted || signal?.aborted) cancel()
          try {
            return await operation.result
          } finally {
            cleanup()
          }
        }
      },
      turns: { submit: bind(agent.turns.submit), cancel: bind(agent.turns.cancel) }
    },
    workspace: { list: bind(workspace.list), register: bind(workspace.register) }
  }
  if (!window) return api
  return {
    ...api,
    agent: {
      ...api.agent,
      sessions: {
        ...api.agent.sessions,
        requestDeletion: bind(window.sessions.requestDeletion),
        open(id) {
          assertActive()
          window.sessions.open(id)
        }
      }
    },
    files: { pickDirectory: bind(window.files.pickDirectory) }
  }
}

/** Compatibility adapter for useAgentClient. All operations use the same activation. */
export interface AgentClient {
  readonly agents: Pick<AgentApi, 'list'>
  readonly sessions: AgentApi['sessions']
  readonly turns: AgentApi['turns']
  readonly workspaces: WorkspaceApi
  readonly ui: FilesApi & {
    openSession: AgentSessionInteractions['open']
    confirmSessionDeletion: AgentSessionInteractions['requestDeletion']
  }
}

export function asAgentClient({ agent, workspace, files }: PluginApi): AgentClient {
  return {
    agents: { list: agent.list },
    sessions: agent.sessions,
    turns: agent.turns,
    workspaces: workspace,
    ui: {
      pickDirectory: files.pickDirectory,
      openSession: agent.sessions.open,
      confirmSessionDeletion: agent.sessions.requestDeletion
    }
  }
}
