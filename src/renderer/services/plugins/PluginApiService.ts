import { type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type AgentWindowCommands,
  createPluginApi,
  type HostApiContract,
  type PluginApi
} from '@cherrystudio/plugin-sdk/api'
import { ipcApi } from '@renderer/ipc'
import type { PluginHostCaller } from '@shared/ipc/schemas/plugin'

import { createIpcHostApiTransport } from './hostApiTransport'

class PluginApiService {
  private window?: AgentWindowCommands

  attach(bindings: AgentWindowCommands) {
    this.window = bindings
    return () => {
      if (this.window === bindings) this.window = undefined
    }
  }

  private requireWindow() {
    if (!this.window) throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Agent window is unavailable')
    return this.window
  }

  activate(pluginId: string, generation: number, store: DisposableStore): PluginApi {
    const lifetime = new AbortController()
    store.addCleanup(() => lifetime.abort())
    return this.create(lifetime.signal, { kind: 'plugin', pluginId, generation })
  }

  host(lifetime = new AbortController().signal): PluginApi {
    return this.create(lifetime, { kind: 'host' })
  }

  private create(lifetime: AbortSignal, caller: PluginHostCaller): PluginApi {
    const transport = createIpcHostApiTransport<HostApiContract>(caller)
    return createPluginApi(transport, lifetime, {
      agent: {
        sessions: {
          open: (id) => this.requireWindow().sessions.open(id),
          requestDeletion: async (id) => this.requireWindow().sessions.requestDeletion(id)
        }
      },
      files: { pickDirectory: () => ipcApi.request('file.select_folder', {}) }
    })
  }
}

export const pluginApiService = new PluginApiService()
