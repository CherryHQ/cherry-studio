import * as z from 'zod'

import { type DisposableStore, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { type AgentWindowCommands, createPluginApi, type PluginApi } from '@cherrystudio/plugin-sdk/api'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import type { PluginHostCaller } from '@shared/ipc/schemas/plugin'

import { createIpcHostApiTransport } from './hostApiTransport'

const NotificationInputSchema = z.strictObject({
  level: z.enum(['info', 'success', 'warn', 'error']),
  title: z.string().min(1).max(256),
  description: z.string().max(4096).optional()
})

const ExternalUrlSchema = z.url({ protocol: /^https?$/ }).max(8192)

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
    const transport = createIpcHostApiTransport(caller)
    return createPluginApi(transport, lifetime, {
      agent: {
        sessions: {
          open: (id) => this.requireWindow().sessions.open(id),
          requestDeletion: async (id) => this.requireWindow().sessions.requestDeletion(id)
        }
      },
      files: { pickDirectory: () => ipcApi.request('file.select_folder', {}) },
      window: {
        notify: (input) => {
          const parsed = NotificationInputSchema.safeParse(input)
          if (!parsed.success) {
            throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid notification input', {
              outcome: 'not-dispatched'
            })
          }
          const { level, title, description } = parsed.data
          if (level === 'error') toast.error({ title, description })
          else if (level === 'warn') toast.warning({ title, description })
          else if (level === 'success') toast.success({ title, description })
          else toast.info({ title, description })
        },
        openExternalUrl: async (url) => {
          const parsed = ExternalUrlSchema.safeParse(url)
          if (!parsed.success) {
            throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid external URL', {
              outcome: 'not-dispatched'
            })
          }
          await openExternalWebsite(parsed.data)
        }
      }
    })
  }
}

export const pluginApiService = new PluginApiService()
