import { type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { createPluginApi, type PluginApi, type AgentSessionInteractions } from '@cherrystudio/plugin-sdk/api'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { cacheService } from '@renderer/data/CacheService'
import { ipcApi } from '@renderer/ipc'
import { resolveSessionStream } from '@shared/ai/agentSessionStreamTopic'
import {
  sessionInput,
  provisionInput,
  readSessionSummary,
  summarizeAgents,
  summarizeWorkspaces,
  toSessionSummary,
  toWorkspaceSummary,
  submissionRequest
} from '@shared/ai/pluginAgent'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { RegisterAgentWorkspaceSchema } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('PluginApiService')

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
    return createPluginApi(
      {
        async listAgents() {
          const page = await dataApiService.get('/agents', { query: { limit: AGENTS_MAX_LIMIT } })
          return summarizeAgents(page.items ?? [])
        },
        getSession: (id) => readSessionSummary(() => dataApiService.get(`/agent-sessions/${id}`)),
        async createSession(input) {
          const created = await dataApiService.post('/agent-sessions', { body: sessionInput(input) })
          await invalidate('/agent-sessions')
          return toSessionSummary(created)
        },
        provision(request, progress) {
          const input = provisionInput(request)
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
            return toSessionSummary(created)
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
        listWorkspaces: async () => summarizeWorkspaces(await dataApiService.get('/agent-workspaces')),
        async registerWorkspace(path, name) {
          const input = RegisterAgentWorkspaceSchema.parse({ path, name })
          const created = await ipcApi.request('ai.agent.workspace.register', input)
          await invalidate('/agent-workspaces')
          return toWorkspaceSummary(created)
        },
        submit: (id, text, context) => ipcApi.request('ai.stream.open', submissionRequest(id, text, context)),
        async cancel(id) {
          const topicId = resolveSessionStream(id, (key) => cacheService.getShared(key))
          await ipcApi.request('ai.stream.abort', { topicId })
        }
      },
      lifetime,
      {
        sessions: {
          open: (id) => this.requireWindow().open(id),
          requestDeletion: async (id) => this.requireWindow().requestDeletion(id)
        },
        files: { pickDirectory: () => ipcApi.request('file.select_folder', {}) }
      }
    )
  }
}

export const pluginApiService = new PluginApiService()
