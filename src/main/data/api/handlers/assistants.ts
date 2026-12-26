/**
 * Assistant API Handlers
 *
 * Implements all assistant-related API endpoints including:
 * - Assistant CRUD operations
 * - Listing with optional filters
 *
 * All input validation happens here at the system boundary.
 */

import type { DataApiCallContext } from '@data/api/core/callContext'
import { assistantDataService } from '@data/services/AssistantService'
import { OrderBatchRequestSchema, OrderRequestSchema } from '@shared/data/api/schemas/_endpointHelpers'
import type { AssistantSchemas } from '@shared/data/api/schemas/assistants'
import {
  CreateAssistantSchema,
  DeleteAssistantQuerySchema,
  DuplicateAssistantSchema,
  ImportAssistantSchema,
  ListAssistantsQuerySchema,
  UpdateAssistantSchema
} from '@shared/data/api/schemas/assistants'
import type { HandlersFor } from '@shared/data/api/types'

export const assistantHandlers: HandlersFor<AssistantSchemas, DataApiCallContext> = {
  '/assistants': {
    GET: async ({ query }) => {
      const parsed = ListAssistantsQuerySchema.parse(query ?? {})
      return assistantDataService.list(parsed)
    },

    POST: async ({ body, context }) => {
      const parsed = CreateAssistantSchema.parse(body)
      return assistantDataService.create(parsed, context)
    }
  },

  '/assistants:import': {
    POST: async ({ body }) => {
      const parsed = ImportAssistantSchema.parse(body)
      return assistantDataService.createFromImport(parsed)
    }
  },

  '/assistants/:id/duplicate': {
    POST: async ({ params, body, context }) => {
      const parsed = DuplicateAssistantSchema.parse(body)
      return assistantDataService.duplicate(params.id, parsed, context)
    }
  },

  '/assistants/:id': {
    GET: async ({ params }) => {
      return assistantDataService.getById(params.id)
    },

    PATCH: async ({ params, body, context }) => {
      const parsed = UpdateAssistantSchema.parse(body)
      // Entity schema fields like `prompt` / `emoji` / `settings` carry `.default()`,
      // and `.partial()` does not strip those — `.parse({ groupId: ... })` would inject
      // defaults for every omitted field and the service would overwrite the row with them.
      // Keep only keys actually present in the request body so PATCH stays partial.
      const bodyKeys = body && typeof body === 'object' ? new Set(Object.keys(body)) : new Set<string>()
      const patch = Object.fromEntries(Object.entries(parsed).filter(([key]) => bodyKeys.has(key)))
      return assistantDataService.update(params.id, patch, context)
    },

    DELETE: async ({ params, query }) => {
      DeleteAssistantQuerySchema.parse(query)
      return assistantDataService.delete(params.id, { permanent: true })
    }
  },

  '/assistants/:id/stats': {
    GET: async ({ params }) => assistantDataService.getStats(params.id)
  },

  '/assistants/:id/restore': {
    POST: async ({ params }) => assistantDataService.restore(params.id)
  },

  '/assistants/:id/order': {
    PATCH: async ({ params, body }) => {
      const parsed = OrderRequestSchema.parse(body)
      assistantDataService.reorder(params.id, parsed)
      return undefined
    }
  },

  '/assistants/order:batch': {
    PATCH: async ({ body }) => {
      const parsed = OrderBatchRequestSchema.parse(body)
      assistantDataService.reorderBatch(parsed.moves)
      return undefined
    }
  }
}
