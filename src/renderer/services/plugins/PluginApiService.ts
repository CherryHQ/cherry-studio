import { type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { createPluginApi, type PluginApi, type AgentSessionInteractions } from '@cherrystudio/plugin-sdk/api'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { createPluginCommands } from '@shared/ai/pluginCommands'

const logger = loggerService.withContext('AgentClient')

interface WindowBindings extends AgentSessionInteractions {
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
    return this.host(lifetime.signal)
  }

  host(lifetime = new AbortController().signal): PluginApi {
    const invalidate = (keys: string | string[]) => this.window?.invalidate(keys)
    const commands = createPluginCommands({
      async listAgents(limit) {
        return (await dataApiService.get('/agents', { query: { limit } })).items ?? []
      },
      getSession: (id) => dataApiService.get(`/agent-sessions/${id}`),
      async createSession(body) {
        const created = await dataApiService.post('/agent-sessions', { body })
        await invalidate('/agent-sessions')
        return created
      },
      provision(input, progress) {
        const off = ipcApi.on('agent.workspace.environment.progress', (event) => {
          if (event.operationId === input.operationId) progress(event.progress)
        })
        let listening = true
        const detach = () => {
          if (!listening) return false
          listening = false
          off()
          return true
        }
        async function provision() {
          try {
            return await ipcApi.request('agent.workspace.environment.create_session', input)
          } finally {
            detach()
          }
        }
        const result = provision().then(async (created) => {
          await invalidate(['/agent-sessions', '/agent-workspaces'])
          return created
        })
        return {
          result,
          cancel() {
            if (!detach()) return
            void ipcApi
              .request('agent.workspace.environment.cancel', { operationId: input.operationId })
              .catch((error) => logger.warn('Unable to cancel workspace creation', { error }))
          }
        }
      },
      listWorkspaces: () => dataApiService.get('/agent-workspaces'),
      async registerWorkspace(input) {
        const created = await ipcApi.request('ai.agent.workspace.register', input)
        await invalidate('/agent-workspaces')
        return created
      },
      streamTopic: (key) => cacheService.getShared(key),
      submit: (_, request) => ipcApi.request('ai.stream.open', request),
      async cancel(_, topicId) {
        await ipcApi.request('ai.stream.abort', { topicId })
      }
    })
    return createPluginApi(commands, lifetime, {
      sessions: {
        open: (id) => this.requireWindow().open(id),
        requestDeletion: async (id) => this.requireWindow().requestDeletion(id)
      },
      files: { pickDirectory: () => ipcApi.request('file.select_folder', {}) }
    })
  }
}

export const pluginApiService = new PluginApiService()
