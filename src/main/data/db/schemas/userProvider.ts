/**
 * User Provider table schema
 *
 * Core principle: One Provider instance = One apiHost (1:1 relationship)
 * One apiHost can have multiple API Keys (1:N relationship)
 *
 * Relationship with preset providers:
 * - presetProviderId links to catalog preset provider for inherited config
 * - If presetProviderId is null, this is a fully custom provider
 *
 */

import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { EndpointType } from '@shared/data/types/model'
import type { ApiKeyEntry, AuthConfig, EndpointConfigOverride, ProviderSettings } from '@shared/data/types/provider'

import { createUpdateTimestamps, orderKeyColumns, orderKeyIndex } from './_columnHelpers'

/**
 * Main-only persisted provider endpoint delta.
 *
 * `adapterFamily` is legacy migration provenance for custom v1 relay
 * providers. It is deliberately absent from the shared renderer write DTO so
 * ordinary settings PATCHes cannot create, replace, or clear the routing hint.
 */
export type StoredEndpointConfigOverride = EndpointConfigOverride & {
  adapterFamily?: string
}

/**
 * Durable revision per endpoint configuration, keyed by endpoint type.
 *
 * Deliberately separate from `endpointConfigs`: that map is endpoint *membership* plus the user's
 * deltas, and an endpoint can lose its entry (a reset to the preset deletes the key) while the
 * configuration it falls back to is still a different one that evidence must stop trusting. Keeping
 * the revision here lets a reset mint a new revision without recreating membership, and lets an
 * endpoint the registry declares - one that never needed an override - carry its own identity.
 */
export type EndpointRevisions = Partial<Record<EndpointType, string>>

export const userProviderTable = sqliteTable(
  'user_provider',
  {
    providerId: text().primaryKey(),

    /** Associated preset provider ID (optional)
     * Links to catalog provider for inherited API format and defaults
     * If null, this is a fully custom provider requiring manual endpoint config
     */
    presetProviderId: text(),

    name: text().notNull(),

    /**
     * Preset/bundled logo reference (`icon:<providerId>` ref), or null for
     * preset providers that render a bundled icon by id. Holds an icon key /
     * ref only — never a remote URL or data URL. A user-uploaded custom logo
     * has no key here: it lives solely in the `provider_logo_file_ref` table
     * (the single source of truth), resolved back via `getSingleFileRefId`.
     */
    logoKey: text('logo_key'),

    /** User endpoint overrides plus the legacy adapter-family hint. Registry facts resolve at read time. */
    endpointConfigs: text('endpoint_configs', { mode: 'json' }).$type<
      Partial<Record<EndpointType, StoredEndpointConfigOverride>>
    >(),

    /**
     * Durable revision per endpoint configuration. Rotated whenever the effective configuration of
     * that endpoint changes - its URL or dialect - and kept across unrelated edits. Never derived
     * from the URL or its secrets: model-check evidence compares it to decide whether a past result
     * still describes the current endpoint.
     */
    endpointRevisions: text('endpoint_revisions', { mode: 'json' }).$type<EndpointRevisions>(),

    /** Default text generation endpoint (when supporting multiple) */
    defaultChatEndpoint: text().$type<EndpointType>(),

    /** API Keys array */
    apiKeys: text({ mode: 'json' }).$type<ApiKeyEntry[]>().default([]),

    /** Unified auth configuration for different auth methods */
    authConfig: text({ mode: 'json' }).$type<AuthConfig>(),

    /** Provider-specific settings as JSON */
    providerSettings: text({ mode: 'json' }).$type<ProviderSettings>(),

    /** Whether this provider is enabled */
    isEnabled: integer({ mode: 'boolean' }).notNull().default(false),

    /** Fractional-indexing order key used by standard reorder endpoints */
    ...orderKeyColumns,

    ...createUpdateTimestamps
  },
  (t) => [
    index('user_provider_preset_idx').on(t.presetProviderId),
    index('user_provider_enabled_idx').on(t.isEnabled),
    orderKeyIndex('user_provider')(t)
  ]
)

// Export table type
export type UserProviderRow = typeof userProviderTable.$inferSelect
export type InsertUserProviderRow = typeof userProviderTable.$inferInsert
