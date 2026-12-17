import { type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { createPluginApi, type PluginApi, type UiApi, type AgentSessionSummary } from '@cherrystudio/plugin-sdk/api'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { agentTurns } from '@renderer/services/agentTurns'
import { summarizeAgents, toSessionSummary, toWorkspaceSummary, sessionInput } from '@shared/ai/pluginAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('AgentClient')

interface WindowBindings extends Pick<UiApi, 'openSession' | 'confirmSessionDeletion'> {
  invalidate(keys: string | string[]): Promise<void>
}

class PluginApiService {
  private window?: WindowBindings

  attach(bindings: WindowBindings) {
    this.window = bindings
    return () => {
      if (this.window === bindings) this.window = undefined
    }
  }

  private requireWindow() {
    if (!this.window) throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Agent window is unavailable')
    return this.window
  }

  activate(store: DisposableStore) {
    const lifetime = new AbortController()
    store.addCleanup(() => lifetime.abort())
    return createPluginApi(this.host(lifetime.signal), () => {
      if (store.isDisposed) throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Plugin has been disabled')
    })
  }

  host(lifetime?: AbortSignal): PluginApi {
    const invalidate = (keys: string | string[]) => this.window?.invalidate(keys)
    return {
      agent: {
        turns: agentTurns,
        async list() {
          const res = await dataApiService.get('/agents', { query: { limit: AGENTS_MAX_LIMIT } })
          return summarizeAgents(res.items ?? [])
        },
        sessions: {
          async get(sessionId: string): Promise<AgentSessionSummary | null> {
            try {
              const session = await dataApiService.get(`/agent-sessions/${sessionId}`)
              return toSessionSummary(session)
            } catch (err) {
              if (isDataApiNotFoundError(err)) return null
              throw err
            }
          },

          async create(input, options): Promise<AgentSessionSummary> {
            options?.signal?.throwIfAborted()
            if (input.provisioner) {
              const operationId = crypto.randomUUID()
              const off = ipcApi.on('agent.workspace.environment.progress', (event) => {
                if (!lifetime?.aborted && event.operationId === operationId) options?.onProgress?.(event.progress)
              })
              let listening = true
              const cleanup = () => {
                if (!listening) return
                listening = false
                off()
                lifetime?.removeEventListener('abort', cancel)
                options?.signal?.removeEventListener('abort', cancel)
              }
              const cancel = () => {
                cleanup()
                void ipcApi
                  .request('agent.workspace.environment.cancel', { operationId })
                  .catch((error) => logger.warn('Unable to cancel workspace creation', { error }))
              }
              lifetime?.addEventListener('abort', cancel, { once: true })
              options?.signal?.addEventListener('abort', cancel, { once: true })
              try {
                const created = await ipcApi.request('agent.workspace.environment.create_session', {
                  operationId,
                  agentId: input.agentId,
                  name: input.name,
                  workspaceId: input.workspaceId,
                  pluginId: input.provisioner.pluginId,
                  provisionerId: input.provisioner.provisionerId,
                  options: input.provisioner.options
                })
                cleanup()
                await invalidate(['/agent-sessions', '/agent-workspaces'])
                return toSessionSummary(created)
              } finally {
                cleanup()
              }
            }

            const created = await dataApiService.post('/agent-sessions', {
              body: sessionInput(input)
            })
            await invalidate('/agent-sessions')
            return toSessionSummary(created)
          }
        }
      },
      workspace: {
        async list() {
          const workspaces = await dataApiService.get('/agent-workspaces')
          return workspaces.filter((w) => w.type === AGENT_WORKSPACE_TYPE.USER).map(toWorkspaceSummary)
        },

        async register(workspacePath: string, name?: string) {
          const created = await ipcApi.request('ai.agent.workspace.register', {
            path: AbsoluteFilePathSchema.parse(workspacePath),
            ...(name ? { name } : {})
          })
          await invalidate('/agent-workspaces')
          return toWorkspaceSummary(created)
        }
      },

      ui: {
        pickDirectory: () => ipcApi.request('file.select_folder', {}),
        openSession: (id) => this.requireWindow().openSession(id),
        confirmSessionDeletion: async (id) => this.requireWindow().confirmSessionDeletion(id)
      }
    }
  }
}

export const pluginApiService = new PluginApiService()
