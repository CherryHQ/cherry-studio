/**
 * Provider API Schema definitions
 *
 * Contains all provider-related endpoints for CRUD operations.
 */

import * as z from 'zod'

import { ENDPOINT_TYPE, type EndpointType, type Model, objectValues } from '../../types/model'
import {
  type ApiKeyEntry,
  ApiKeyEntrySchema,
  type AuthConfig,
  AuthConfigSchema,
  type EndpointConfig,
  type EndpointConfigOverride,
  EndpointConfigOverrideSchema,
  type Provider,
  type ProviderSettings,
  ProviderSettingsSchema
} from '../../types/provider'
import { ProviderBillingSchema } from '../../types/providerBilling'
import type { OrderEndpoints } from './_endpointHelpers'
import { CreateLogoSchema } from './logo'

// ============================================================================
// Field atoms
// ============================================================================

/**
 * Per-endpoint-type configuration map. Keys are kebab-case `EndpointType`
 * strings; we keep the TS cast so `endpointConfigs` stays typed without
 * reaching for the full `provider-registry` enum in this file.
 */
const EndpointTypeSchema = z.enum(objectValues(ENDPOINT_TYPE))

// `z.record(enum, value)` in zod 4 requires every enum key to be present —
// `partialRecord` keeps keys optional so PATCH bodies can carry just the
// endpoints actually configured (e.g. cherryin only sets `openai-chat-completions`
// and `anthropic-messages`, not the full EndpointType set).
//
// Values are the persisted OVERRIDE shape, not the full runtime EndpointConfig:
// registry-owned fields (`modelsApiUrls`) are silently stripped here so a
// renderer echoing a merged runtime snapshot can't re-freeze registry data
// into the row (#17096).
const ProviderEndpointConfigsSchema = z.partialRecord(EndpointTypeSchema, EndpointConfigOverrideSchema) as z.ZodType<
  Partial<Record<EndpointType, EndpointConfigOverride>>
>

/** Provider settings accepted while creating a provider. */
const ProviderSettingsCreateSchema = ProviderSettingsSchema.partial()

/** RFC 7396 merge patch accepted while updating an existing provider. */
const ProviderSettingsMergePatchSchema = z.object({
  billing: z
    .strictObject({
      defaultMultiplier: ProviderBillingSchema.shape.defaultMultiplier.nullable().optional(),
      scheduleEnabled: ProviderBillingSchema.shape.scheduleEnabled.nullable().optional(),
      calendar: ProviderBillingSchema.shape.calendar.nullable(),
      source: ProviderBillingSchema.shape.source.nullable(),
      timeZone: ProviderBillingSchema.shape.timeZone.nullable().optional(),
      periods: ProviderBillingSchema.shape.periods.nullable().optional()
    })
    .nullable()
    .optional(),
  streamOptions: z
    .object({
      includeUsage: ProviderSettingsSchema.shape.streamOptions.unwrap().shape.includeUsage.nullable().optional()
    })
    .nullable()
    .optional(),
  apiVersion: ProviderSettingsSchema.shape.apiVersion.nullable().optional(),
  cacheControl: z
    .object({
      enabled: z.boolean().nullable().optional(),
      tokenThreshold: z.number().nullable().optional(),
      cacheSystemMessage: z.boolean().nullable().optional(),
      cacheLastNMessages: z.number().nullable().optional(),
      ttl: ProviderSettingsSchema.shape.cacheControl.unwrap().shape.ttl.nullable().optional()
    })
    .nullable()
    .optional(),
  keepAliveTime: ProviderSettingsSchema.shape.keepAliveTime.nullable().optional(),
  rateLimit: ProviderSettingsSchema.shape.rateLimit.nullable().optional(),
  timeout: ProviderSettingsSchema.shape.timeout.nullable().optional(),
  extraHeaders: z.record(z.string(), z.string().nullable()).nullable().optional(),
  notes: ProviderSettingsSchema.shape.notes.nullable().optional(),
  isAuthed: ProviderSettingsSchema.shape.isAuthed.nullable().optional(),
  oauthUsername: ProviderSettingsSchema.shape.oauthUsername.nullable().optional(),
  oauthAvatar: ProviderSettingsSchema.shape.oauthAvatar.nullable().optional()
})

// ============================================================================
// DTOs
// ============================================================================

/** DTO for creating a new provider */
export const CreateProviderSchema = z.strictObject({
  /** User-defined unique ID (required) */
  providerId: z.string().min(1),
  /** Associated preset provider ID */
  presetProviderId: z.string().optional(),
  /** Display name (required on create) */
  name: z.string().min(1),
  /**
   * Custom logo for a user-defined provider — a preset key only
   * (`{ kind: 'key', key }`). Uploaded images go through the `provider.set_logo`
   * IpcApi command (bytes → file_entry main-side), not this DTO.
   */
  logo: CreateLogoSchema.optional(),
  /** Per-endpoint-type configuration */
  endpointConfigs: ProviderEndpointConfigsSchema.optional(),
  /** Default text generation endpoint (kebab-case `EndpointType` value) */
  defaultChatEndpoint: EndpointTypeSchema.optional(),
  /** API keys */
  apiKeys: z.array(ApiKeyEntrySchema).optional(),
  /** Authentication configuration */
  authConfig: AuthConfigSchema.optional(),
  /** Provider-specific settings */
  providerSettings: ProviderSettingsCreateSchema.optional()
})
export type CreateProviderDto = z.infer<typeof CreateProviderSchema>

/**
 * DTO for updating an existing provider.
 *
 * Keep this pick-list default-free: PATCH schemas must not inherit create-time
 * defaults. If CreateProviderSchema adds defaults, move this to ProviderSchema.pick(...).
 */
const ProviderMutableFieldsSchema = CreateProviderSchema.pick({
  name: true,
  endpointConfigs: true,
  defaultChatEndpoint: true,
  authConfig: true
})

export const UpdateProviderSchema = ProviderMutableFieldsSchema.partial().extend({
  /** Replace the IAM configuration without retaining the previous credentials. */
  clearAuthCredentials: z.boolean().optional(),
  defaultChatEndpoint: EndpointTypeSchema.nullable().optional(),
  /** RFC 7396 merge patch; null removes a stored setting. */
  providerSettings: ProviderSettingsMergePatchSchema.optional(),
  /**
   * Whether this provider is enabled. Enabling or disabling an existing
   * provider preserves its current order; only creation inserts first.
   * Explicit order endpoints remain the ordering mechanism.
   */
  isEnabled: z.boolean().optional()
  // Logo edits (preset key / image upload / clear) go through the
  // `provider.set_logo` IpcApi command, not this PATCH body.
})
export type UpdateProviderDto = z.infer<typeof UpdateProviderSchema>

export const ApplyProviderEndpointReviewSchema = z.strictObject({
  endpoint: EndpointTypeSchema,
  revision: z.number().int().positive(),
  localUpdatedAt: z.number().int().nonnegative()
})
export type ApplyProviderEndpointReviewDto = z.infer<typeof ApplyProviderEndpointReviewSchema>
export type ProviderEndpointReview = ApplyProviderEndpointReviewDto & { baseUrl: string | null; canApply: boolean }

export const ProviderSyncSettingSchema = z.enum(['default-endpoint', 'enabled'])
export type ProviderSyncSetting = z.infer<typeof ProviderSyncSettingSchema>
export const ApplyProviderSettingReviewSchema = z.strictObject({
  setting: ProviderSyncSettingSchema,
  revision: z.number().int().positive(),
  localUpdatedAt: z.number().int().nonnegative()
})
export type ApplyProviderSettingReviewDto = z.infer<typeof ApplyProviderSettingReviewSchema>
export type ProviderSettingReview = Omit<ApplyProviderSettingReviewDto, 'setting'> & { canApply: boolean } & (
    | { setting: 'default-endpoint'; value: EndpointType | null }
    | { setting: 'enabled'; value: boolean }
  )

export type ProviderSyncConflictField = 'name' | 'lifecycle'

export interface ProviderSyncConflict {
  version: string
  canResolve: boolean
  identityConflict?: true
  changes: Array<{ field: ProviderSyncConflictField; local: string | null; remote: string | null }>
}

export const ResolveProviderSyncConflictSchema = z.strictObject({
  version: z.string().regex(/^[0-9a-f]{64}$/),
  choice: z.enum(['local', 'remote', 'both'])
})
export type ResolveProviderSyncConflictDto = z.infer<typeof ResolveProviderSyncConflictSchema>

/** Query parameters for GET /providers */
export const ListProvidersQuerySchema = z.strictObject({
  /** Filter by enabled status */
  enabled: z.boolean().optional(),
  /** List providers in the Recycle Bin instead of active providers */
  inTrash: z.boolean().optional()
})
export type ListProvidersQuery = z.infer<typeof ListProvidersQuerySchema>

/** Query parameters for DELETE /providers/:providerId */
export const DeleteProviderQuerySchema = z.strictObject({
  /** Permanently remove a trashed provider and its dependent data */
  permanent: z.literal(true).optional(),
  archivedAt: z.number().int().nonnegative().optional()
})
export type DeleteProviderQuery = z.infer<typeof DeleteProviderQuerySchema>

/** Body for POST /providers/:providerId/restore */
export const RestoreProviderSchema = z.strictObject({
  /** Confirmed sync deletion revision when restoring a synced provider */
  deletedRevision: z.number().int().positive().optional(),
  archivedAt: z.number().int().nonnegative().optional()
})
export type RestoreProviderDto = z.infer<typeof RestoreProviderSchema>

/** Query parameters for GET /providers/:providerId/api-keys */
export const ListProviderApiKeysQuerySchema = z.strictObject({
  /** When `true`, only enabled keys are returned. */
  enabled: z.boolean().optional()
})
export type ListProviderApiKeysQuery = z.infer<typeof ListProviderApiKeysQuerySchema>

export const PROVIDER_PRESET_FIELDS = ['endpointConfigs', 'models'] as const
export const ProviderPresetFieldSchema = z.enum(PROVIDER_PRESET_FIELDS)
export type ProviderPresetField = z.infer<typeof ProviderPresetFieldSchema>

/** Query parameters for the sparse provider preset projection. */
export const ProviderPresetQuerySchema = z.strictObject({
  fields: z.union([ProviderPresetFieldSchema, z.array(ProviderPresetFieldSchema).min(1)])
})
export type ProviderPresetQuery = z.infer<typeof ProviderPresetQuerySchema>

/**
 * Sparse provider-level registry projection. Only requested fields are present.
 * A requested unavailable endpoint config is `null`; unavailable models are `[]`.
 */
export interface ProviderPreset {
  endpointConfigs?: Partial<Record<EndpointType, EndpointConfig>> | null
  models?: Model[]
}

/** POST /providers/:providerId/api-keys body */
export const AddProviderApiKeySchema = z.strictObject({
  key: z.string().trim().min(1),
  label: z.string().optional()
})
export type AddProviderApiKeyDto = z.infer<typeof AddProviderApiKeySchema>

/** PUT /providers/:providerId/api-keys body */
export const ReplaceProviderApiKeysSchema = z.strictObject({
  keys: z.array(ApiKeyEntrySchema.extend({ key: z.string().trim() }))
})
export type ReplaceProviderApiKeysDto = z.infer<typeof ReplaceProviderApiKeysSchema>

/** PATCH /providers/:providerId/api-keys/:keyId body */
export const UpdateApiKeySchema = z.strictObject({
  key: z.string().trim().optional(),
  label: z.string().optional(),
  isEnabled: z.boolean().optional()
})
export type UpdateApiKeyDto = z.infer<typeof UpdateApiKeySchema>

// Re-exported for handler-side re-use
export type { ApiKeyEntry, AuthConfig, EndpointConfig, ProviderSettings }

/**
 * Provider API Schema definitions
 */
export type ProviderSchemas = {
  /**
   * Providers collection endpoint
   * @example GET /providers?enabled=true
   * @example POST /providers { "providerId": "openai-main", "name": "OpenAI" }
   */
  '/providers': {
    /** List providers with optional filters */
    GET: {
      query: ListProvidersQuery
      response: Provider[]
    }
    /** Create a new provider */
    POST: {
      body: CreateProviderDto
      response: Provider
    }
  }

  /**
   * Individual provider endpoint
   * @example GET /providers/openai-main
   * @example PATCH /providers/openai-main { "isEnabled": false }
   * @example DELETE /providers/openai-main
   */
  '/providers/:providerId': {
    /** Get a provider by ID */
    GET: {
      params: { providerId: string }
      response: Provider
    }
    /** Update a provider */
    PATCH: {
      params: { providerId: string }
      body: UpdateProviderDto
      response: Provider
    }
    /** Delete a provider (or permanently remove a trashed provider) */
    DELETE: {
      params: { providerId: string }
      query: DeleteProviderQuery
      response: void
    }
  }

  '/providers/:providerId/restore': {
    /** Restore a provider from the Recycle Bin */
    POST: {
      params: { providerId: string }
      body: RestoreProviderDto
      response: Provider
    }
  }

  '/providers/:providerId/endpoint-review': {
    GET: { params: { providerId: string }; response: ProviderEndpointReview[] }
    POST: { params: { providerId: string }; body: ApplyProviderEndpointReviewDto; response: void }
  }

  '/providers/:providerId/settings-review': {
    GET: { params: { providerId: string }; response: ProviderSettingReview[] }
    POST: { params: { providerId: string }; body: ApplyProviderSettingReviewDto; response: void }
  }

  '/providers/:providerId/sync-conflict': {
    GET: { params: { providerId: string }; response: ProviderSyncConflict | null }
    POST: { params: { providerId: string }; body: ResolveProviderSyncConflictDto; response: void }
  }

  /**
   * Get masked key metadata. Set enabled=true to exclude disabled keys.
   * @example GET /providers/openai-main/api-keys
   * @example GET /providers/openai-main/api-keys?enabled=true
   * @example POST /providers/openai-main/api-keys { "key": "sk-xxx", "label": "From URL import" }
   */
  '/providers/:providerId/api-keys': {
    GET: {
      params: { providerId: string }
      query: ListProviderApiKeysQuery
      response: { keys: MaskedApiKey[] }
    }
    /**
     * Add an API key to a provider.
     * Intentional: returns parent Provider so callers refresh the full provider in one round-trip
     * (api-design-guidelines.md § Handler Status Code Behavior treats POST→created entity as the default).
     */
    POST: {
      params: { providerId: string }
      body: AddProviderApiKeyDto
      response: Provider
    }
    /**
     * Replace API key entries for settings edits.
     * Intentional: returns parent Provider so callers refresh the full provider in one round-trip.
     */
    PUT: {
      params: { providerId: string }
      body: ReplaceProviderApiKeysDto
      response: Provider
    }
  }

  /**
   * Get settings metadata without credentials or OAuth tokens.
   * @example GET /providers/vertexai/auth-config
   */
  '/providers/:providerId/auth-config': {
    GET: {
      params: { providerId: string }
      response: AuthConfigMetadata | null
    }
  }

  /**
   * Sparse provider-level projection of the effective registry preset.
   * Unrequested fields are omitted.
   * @example GET /providers/openai/preset?fields=endpointConfigs&fields=models
   */
  '/providers/:providerId/preset': {
    GET: {
      params: { providerId: string }
      query: ProviderPresetQuery
      response: ProviderPreset
    }
  }

  /**
   * Manage a specific API key by ID
   * @example PATCH /providers/openai/api-keys/abc-123 { "label": "Primary" }
   * @example DELETE /providers/openai/api-keys/abc-123
   */
  '/providers/:providerId/api-keys/:keyId': {
    /**
     * Patch a specific API key entry.
     * Intentional: returns parent Provider so callers refresh the full provider in one round-trip.
     */
    PATCH: {
      params: { providerId: string; keyId: string }
      body: UpdateApiKeyDto
      response: Provider
    }
    /**
     * Delete a specific API key entry.
     * Intentional: returns parent Provider so callers refresh the full provider in one round-trip
     * (deviates from api-design-guidelines.md § Handler Status Code Behavior, which defaults DELETE→undefined/204).
     */
    DELETE: {
      params: { providerId: string; keyId: string }
      response: Provider
    }
  }
} & OrderEndpoints<'/providers'>

export type MaskedApiKey = Omit<ApiKeyEntry, 'key'> & { maskedKey: string; hasKey: true }
export type AuthConfigMetadata = {
  [K in AuthConfig['type']]: Omit<
    Extract<AuthConfig, { type: K }>,
    'accessToken' | 'refreshToken' | 'accessKeyId' | 'secretAccessKey' | 'credentials'
  > & { hasSecret: boolean }
}[AuthConfig['type']]
