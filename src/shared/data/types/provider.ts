/**
 * Provider - Merged runtime provider type
 *
 * Extends the canonical `@cherrystudio/model-runtime/types` contract with
 * Desktop persistence, edition gating, billing schedule, and UI fields.
 */

import * as z from 'zod'

import {
  ANTHROPIC_CACHE_TTL_OPTIONS,
  ApiKeyEntrySchema,
  AuthConfigSchema,
  AuthTypeSchema,
  EndpointConfigOverrideSchema,
  EndpointConfigSchema,
  EndpointDialectSchema,
  ModelsApiUrlsSchema,
  RuntimeApiKeySchema,
  RuntimeProviderSchema,
  RuntimeProviderSettingsSchema,
  type AnthropicCacheTtl,
  type ApiKeyEntry,
  type AuthConfig,
  type AuthType,
  type EndpointConfig,
  type EndpointConfigOverride,
  type EndpointDialect,
  type ModelsApiUrls,
  type OAuthAuthConfig,
  type RuntimeApiKey,
  type ServerTool,
  type ServerToolConfig
} from '@cherrystudio/model-runtime/types'
import { ProviderEditionSchema } from '@cherrystudio/provider-registry'

import { ProviderBillingSchema } from './providerBilling'

export {
  ANTHROPIC_CACHE_TTL_OPTIONS,
  ApiKeyEntrySchema,
  AuthConfigSchema,
  AuthTypeSchema,
  EndpointConfigOverrideSchema,
  EndpointConfigSchema,
  EndpointDialectSchema,
  ModelsApiUrlsSchema,
  RuntimeApiKeySchema
}

export type {
  AnthropicCacheTtl,
  ApiKeyEntry,
  AuthConfig,
  AuthType,
  EndpointConfig,
  EndpointConfigOverride,
  EndpointDialect,
  ModelsApiUrls,
  OAuthAuthConfig,
  RuntimeApiKey,
  ServerTool,
  ServerToolConfig
}

/** Provider website schema (type used for catalog ProviderWebsite type) */
const ProviderWebsiteSchema = z.object({
  website: z.object({
    billing: z.url().optional(),
    official: z.url().optional(),
    docs: z.url().optional(),
    apiKey: z.url().optional(),
    models: z.url().optional()
  })
})

export type ProviderWebsite = z.infer<typeof ProviderWebsiteSchema>

/** Flat website links schema for runtime Provider (without the catalog wrapper) */
export const ProviderWebsitesSchema = z.object({
  billing: z.string().optional(),
  official: z.string().optional(),
  apiKey: z.string().optional(),
  docs: z.string().optional(),
  models: z.string().optional()
})

export type ProviderWebsites = z.infer<typeof ProviderWebsitesSchema>

export const ProviderSettingsSchema = RuntimeProviderSettingsSchema.extend({
  billing: ProviderBillingSchema.optional(),

  // User notes
  notes: z.string().optional(),

  // GitHub Copilot auth state (stored here because v2 Provider has no isAuthed column)
  isAuthed: z.boolean().optional(),
  oauthUsername: z.string().optional(),
  oauthAvatar: z.string().optional()
})

export type ProviderSettings = z.infer<typeof ProviderSettingsSchema>

export const ProviderSchema = RuntimeProviderSchema.extend({
  /** Display name */
  name: z.string(),
  /**
   * Preset logo key — a `icon:<providerId>` brand-icon ref. Absent for preset
   * providers rendered by id, and for custom providers with an uploaded logo
   * (those carry {@link logoSrc} instead). Never a URL or data URL.
   */
  logo: z.string().optional(),
  /**
   * Ready-to-render URL for an uploaded logo, resolved main-side from the
   * `file_entry` (`file://…`). Mutually exclusive with {@link logo}. The
   * renderer renders it directly and never reconstructs a disk path — the file
   * storage layout stays a main-process detail.
   */
  logoSrc: z.string().optional(),
  /** Description */
  description: z.string().optional(),
  /** App editions where this provider is available. Omitted means all editions. */
  availableInEditions: z.array(ProviderEditionSchema).min(1).optional(),
  /** Preset provider website links */
  websites: ProviderWebsitesSchema.optional(),
  /** Where the model list comes from. */
  modelListSource: z.enum(['api', 'registry']).optional(),
  /** Registry-owned opt-in to append models missing from the API list. Absent means API-only. */
  supplementModelsFromRegistry: z.boolean().optional(),
  /** API Keys (without actual key values) */
  apiKeys: z.array(RuntimeApiKeySchema),
  /** Provider settings */
  settings: ProviderSettingsSchema,
  /** Whether this provider is enabled */
  isEnabled: z.boolean()
})

export type Provider = z.infer<typeof ProviderSchema>

export const DEFAULT_PROVIDER_SETTINGS: ProviderSettings = {}
