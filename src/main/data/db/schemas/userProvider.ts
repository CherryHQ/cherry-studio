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
  /**
   * Main-only provenance marker for a co-hosted sibling `baseUrl` (#27221),
   * stamped when a write proves the surviving sibling explicit (typed change,
   * creation entry, or an echo of a pin diverged from the previous primary)
   * at the moment it leaves the sibling equal to the incoming primary —
   * not an inherited or frozen-snapshot echo. Without it, a stored sibling
   * that temporarily equals the primary row is indistinguishable from a
   * historical frozen snapshot mirroring that row, and a later primary move
   * would delete the explicit pin. Absent on legacy rows, whose intent is
   * still inferred from
   * divergence/mirroring against the previous primary at write time.
   */
  baseUrlExplicit?: boolean
}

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
