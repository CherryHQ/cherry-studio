/**
 * Provider API Handlers
 *
 * Implements all provider-related API endpoints including:
 * - Provider CRUD operations
 * - Listing with filters
 */

import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { OrderBatchRequestSchema, OrderRequestSchema } from '@shared/data/api/schemas/_endpointHelpers'
import {
  AddProviderApiKeySchema,
  ApplyProviderEndpointReviewSchema,
  ApplyProviderSettingReviewSchema,
  CreateProviderSchema,
  DeleteProviderQuerySchema,
  ListProviderApiKeysQuerySchema,
  ListProvidersQuerySchema,
  ProviderPresetQuerySchema,
  type ProviderSchemas,
  ReplaceProviderApiKeysSchema,
  ResolveProviderSyncConflictSchema,
  RestoreProviderSchema,
  UpdateApiKeySchema,
  UpdateProviderSchema
} from '@shared/data/api/schemas/providers'
import type { HandlersFor } from '@shared/data/api/types'

export const providerHandlers: HandlersFor<ProviderSchemas> = {
  '/providers': {
    GET: async ({ query }) => {
      const parsed = ListProvidersQuerySchema.parse(query ?? {})
      return providerService.list(parsed)
    },

    POST: async ({ body }) => {
      const parsed = CreateProviderSchema.parse(body)
      return providerService.create(parsed)
    }
  },

  '/providers/:providerId': {
    GET: async ({ params }) => {
      return providerService.getByProviderId(params.providerId)
    },

    PATCH: async ({ params, body }) => {
      const parsed = UpdateProviderSchema.parse(body)
      return providerService.update(params.providerId, parsed)
    },

    DELETE: async ({ params, query }) => {
      providerService.delete(params.providerId, DeleteProviderQuerySchema.parse(query ?? {}))
      return undefined
    }
  },

  '/providers/:providerId/restore': {
    POST: async ({ params, body }) => {
      return providerService.restore(params.providerId, RestoreProviderSchema.parse(body ?? {}))
    }
  },

  '/providers/:providerId/endpoint-review': {
    GET: async ({ params }) => providerService.listEndpointReviews(params.providerId),
    POST: async ({ params, body }) => {
      providerService.applyEndpointReview(params.providerId, ApplyProviderEndpointReviewSchema.parse(body))
    }
  },

  '/providers/:providerId/settings-review': {
    GET: async ({ params }) => providerService.listSettingReviews(params.providerId),
    POST: async ({ params, body }) => {
      providerService.applySettingReview(params.providerId, ApplyProviderSettingReviewSchema.parse(body))
    }
  },

  '/providers/:providerId/sync-conflict': {
    GET: async ({ params }) => providerService.getSyncConflict(params.providerId),
    POST: async ({ params, body }) => {
      providerService.resolveSyncConflict(params.providerId, ResolveProviderSyncConflictSchema.parse(body))
    }
  },

  '/providers/:providerId/api-keys': {
    GET: async ({ params, query }) => {
      const parsed = ListProviderApiKeysQuerySchema.parse(query ?? {})
      const keys = providerService.listApiKeyMetadata(params.providerId, parsed)
      return { keys }
    },

    POST: async ({ params, body }) => {
      const parsed = AddProviderApiKeySchema.parse(body)
      return providerService.addApiKey(params.providerId, parsed.key, parsed.label)
    },

    PUT: async ({ params, body }) => {
      const parsed = ReplaceProviderApiKeysSchema.parse(body)
      return providerService.replaceApiKeys(params.providerId, parsed.keys)
    }
  },

  '/providers/:providerId/auth-config': {
    GET: async ({ params }) => providerService.getAuthConfigMetadata(params.providerId)
  },

  '/providers/:providerId/preset': {
    GET: async ({ params, query }) => {
      const parsed = ProviderPresetQuerySchema.parse(query ?? {})
      const provider = providerService.getByProviderId(params.providerId)
      const fields = Array.isArray(parsed.fields) ? parsed.fields : [parsed.fields]
      return providerRegistryService.getProviderPreset(provider.id, fields, provider.presetProviderId ?? null)
    }
  },

  '/providers/:providerId/api-keys/:keyId': {
    PATCH: async ({ params, body }) => {
      const parsed = UpdateApiKeySchema.parse(body)
      return providerService.updateApiKey(params.providerId, params.keyId, parsed)
    },

    DELETE: async ({ params }) => {
      return providerService.deleteApiKey(params.providerId, params.keyId)
    }
  },

  '/providers/:id/order': {
    PATCH: async ({ params, body }) => {
      const parsed = OrderRequestSchema.parse(body)
      providerService.move(params.id, parsed)
      return undefined
    }
  },

  '/providers/order:batch': {
    PATCH: async ({ body }) => {
      const parsed = OrderBatchRequestSchema.parse(body)
      providerService.reorder(parsed.moves)
      return undefined
    }
  }
}
