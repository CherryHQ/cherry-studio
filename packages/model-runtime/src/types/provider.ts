import * as z from 'zod'

import type { ServerTool, ServerToolConfig } from '@cherrystudio/provider-registry'
import {
  CURRENCY,
  ENDPOINT_TYPE,
  FastModeTransportSchema,
  objectValues,
  ServerToolConfigSchema
} from '@cherrystudio/provider-registry'

export type { ServerTool, ServerToolConfig }

const EndpointTypeSchema = z.enum(objectValues(ENDPOINT_TYPE))

/**
 * How a host deviates from one endpoint's dialect. Endpoint-scoped because a
 * provider serving both chat-completions and Responses may answer differently
 * for each.
 */
export const EndpointDialectSchema = z.object({
  /** Accepts chat-completions `stream_options` for usage data. Absent => true. */
  streamOptions: z.boolean().optional(),
  /** Accepts messages with `role: "developer"`. Absent => false. */
  developerRole: z.boolean().optional(),
  /** Accepts OpenAI Responses `reasoning.summary`. Absent => use the registry wire. */
  reasoningSummary: z.boolean().optional()
})

export type EndpointDialect = z.infer<typeof EndpointDialectSchema>

export const ApiKeyEntrySchema = z.object({
  /** UUID for referencing this key */
  id: z.string().min(1),
  /** Actual key value (trimmed; empty values are rejected) */
  key: z.string().trim().min(1),
  /** User-friendly label */
  label: z.string().optional(),
  /** Whether this key is enabled */
  isEnabled: z.boolean()
})

export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>
export const RuntimeApiKeySchema = ApiKeyEntrySchema.omit({ key: true })
export type RuntimeApiKey = z.infer<typeof RuntimeApiKeySchema>

export const AuthTypeSchema = z.enum(['api-key', 'oauth', 'iam-aws', 'api-key-aws', 'iam-gcp', 'iam-azure'])
export type AuthType = z.infer<typeof AuthTypeSchema>

const AuthConfigApiKey = z.object({
  type: z.literal('api-key'),
  headerName: z.string().optional(),
  prefix: z.string().optional(),
  /** Whether the provider requires an API key (false for local providers like Ollama) */
  required: z.boolean().optional()
})

const AuthConfigOAuth = z.object({
  type: z.literal('oauth'),
  clientId: z.string(),
  refreshToken: z.string().optional(),
  accessToken: z.string().optional(),
  expiresAt: z.number().optional(),
  accountId: z.string().optional()
})

const AuthConfigIamAws = z.object({
  type: z.literal('iam-aws'),
  region: z.string(),
  accessKeyId: z.string().optional(),
  secretAccessKey: z.string().optional()
})

const AuthConfigApiKeyAws = z.object({
  type: z.literal('api-key-aws'),
  region: z.string()
})

const AuthConfigIamGcp = z.object({
  type: z.literal('iam-gcp'),
  project: z.string(),
  location: z.string(),
  credentials: z.record(z.string(), z.unknown()).optional()
})

const AuthConfigIamAzure = z.object({
  type: z.literal('iam-azure'),
  apiVersion: z.string(),
  deploymentId: z.string().optional()
})

export const AuthConfigSchema = z.discriminatedUnion('type', [
  AuthConfigApiKey,
  AuthConfigOAuth,
  AuthConfigIamAws,
  AuthConfigApiKeyAws,
  AuthConfigIamGcp,
  AuthConfigIamAzure
])
export type AuthConfig = z.infer<typeof AuthConfigSchema>
/** The OAuth variant of {@link AuthConfig}, narrowed for token-bearing providers. */
export type OAuthAuthConfig = Extract<AuthConfig, { type: 'oauth' }>

export const ANTHROPIC_CACHE_TTL_OPTIONS = ['5m', '1h'] as const
export const AnthropicCacheTtlSchema = z.enum(ANTHROPIC_CACHE_TTL_OPTIONS)
export type AnthropicCacheTtl = z.infer<typeof AnthropicCacheTtlSchema>

export const RuntimeProviderSettingsSchema = z.object({
  streamOptions: z
    .object({
      includeUsage: z.boolean().optional()
    })
    .optional(),

  // Azure-specific
  apiVersion: z.string().optional(),

  // Anthropic
  cacheControl: z
    .object({
      enabled: z.boolean(),
      tokenThreshold: z.number().optional(),
      cacheSystemMessage: z.boolean().optional(),
      cacheLastNMessages: z.number().optional(),
      ttl: AnthropicCacheTtlSchema.optional()
    })
    .optional(),

  // Ollama / LMStudio / GPUStack
  keepAliveTime: z.number().optional(),

  // Common
  rateLimit: z.number().optional(),
  timeout: z.number().optional(),
  extraHeaders: z.record(z.string(), z.string()).optional()
})

export type RuntimeProviderSettings = z.infer<typeof RuntimeProviderSettingsSchema>

/** URLs for fetching available models, separated by model category */
export const ModelsApiUrlsSchema = z.object({
  default: z.string().optional(),
  embedding: z.string().optional(),
  image: z.string().optional(),
  reranker: z.string().optional()
})

export type ModelsApiUrls = z.infer<typeof ModelsApiUrlsSchema>

/** Per-endpoint-type configuration */
export const EndpointConfigSchema = z.object({
  /** Base URL for this endpoint type's API */
  baseUrl: z.string().optional(),
  /** URLs for fetching available models via this endpoint type */
  modelsApiUrls: ModelsApiUrlsSchema.optional(),
  /** AI SDK adapter family that handles this endpoint. Carried over from the catalog */
  adapterFamily: z.string().optional(),
  /** Dialect deviations of this host's implementation of the endpoint */
  dialect: EndpointDialectSchema.optional()
})

export type EndpointConfig = z.infer<typeof EndpointConfigSchema>

/** Row-persisted user-owned subset of {@link EndpointConfigSchema}. */
export const EndpointConfigOverrideSchema = z.object({
  baseUrl: z.string().optional(),
  dialect: EndpointDialectSchema.optional()
})

export type EndpointConfigOverride = z.infer<typeof EndpointConfigOverrideSchema>

/** Canonical runtime provider domain schema shared across Desktop and Mobile. */
export const RuntimeProviderSchema = z.object({
  id: z.string(),
  presetProviderId: z.string().optional(),
  endpointConfigs: z.partialRecord(EndpointTypeSchema, EndpointConfigSchema).optional(),
  defaultChatEndpoint: EndpointTypeSchema.optional(),
  serverTools: z.array(ServerToolConfigSchema).optional(),
  authMethods: z.array(z.enum(['api-key', 'oauth', 'external-cli'])).optional(),
  authOptional: z.boolean().optional(),
  reportedCostCurrency: z.enum(objectValues(CURRENCY)).optional(),
  reportsActualCost: z.boolean(),
  fastMode: z.object({ transport: FastModeTransportSchema, serviceTier: z.string().optional() }).optional(),
  authType: AuthTypeSchema,
  settings: RuntimeProviderSettingsSchema
})

export type RuntimeProvider = z.infer<typeof RuntimeProviderSchema>
