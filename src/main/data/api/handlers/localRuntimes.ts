/**
 * Local Runtimes domain API Handlers
 *
 * Read-only DataApi endpoints for managed local CLI/SDK runtimes (`local_runtime`).
 * Mutations flow through IpcApi (`ai.local_runtimes.*`) because they encrypt credentials,
 * manage live CLI connections/WebUIs, and reconcile bound Agent schedules.
 */
import { agentProviderService } from '@data/services/AgentProviderService'
import { DataApiErrorFactory, toDataApiError } from '@shared/data/api/errors'
import { ListLocalRuntimesQuerySchema, type LocalRuntimeSchemas } from '@shared/data/api/schemas/localRuntimes'
import type { HandlersFor } from '@shared/data/api/types'

export const localRuntimeHandlers: HandlersFor<LocalRuntimeSchemas> = {
  '/local-runtimes': {
    GET: async ({ query }) => {
      const parsed = ListLocalRuntimesQuerySchema.safeParse(query ?? {})
      if (!parsed.success) throw toDataApiError(parsed.error)
      return { items: agentProviderService.listRuntimes(parsed.data) }
    }
  },

  '/local-runtimes/:runtimeId': {
    GET: async ({ params }) => {
      const runtime = agentProviderService.getRuntime(params.runtimeId)
      if (!runtime) throw DataApiErrorFactory.notFound('Local runtime', params.runtimeId)
      return runtime
    }
  }
}
