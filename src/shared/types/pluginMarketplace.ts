import * as z from 'zod'

import type { BuiltinMcpServerName } from '@shared/utils/mcp'

export const PLUGIN_MARKETPLACE_CATEGORIES = [
  'dev-data',
  'notes-files',
  'creative-marketing',
  'search-research'
] as const
export type PluginMarketplaceCategory = (typeof PLUGIN_MARKETPLACE_CATEGORIES)[number]

/** Chinese is always present; English may be missing. */
export interface PluginMarketplaceText {
  readonly zh: string
  readonly en: string | null
}

export interface PluginMarketplaceParam {
  /** Where the value goes. For `args`, `key` is the zero-based position. */
  readonly in: 'query' | 'header' | 'env' | 'args'
  readonly key: string
  readonly label: string
  /** Locale key that replaces `label`; only entries shipped with the app have one. */
  readonly labelKey?: string
  /** Defaults to true. */
  readonly required?: boolean
}

/** One of several servers behind a single entry, such as a regional edition. */
export interface PluginMarketplaceVariant {
  readonly name: BuiltinMcpServerName
  readonly label: PluginMarketplaceText
  readonly labelKey?: string
}

const PLUGIN_MARKETPLACE_AUTH = ['oauth', 'key', 'none'] as const
export type PluginMarketplaceAuth = (typeof PLUGIN_MARKETPLACE_AUTH)[number]

export type PluginMarketplaceInstall =
  | {
      /** An MCP server on a public HTTPS address. */
      readonly kind: 'remote'
      readonly type: 'streamableHttp' | 'sse'
      readonly url: string
      readonly auth: PluginMarketplaceAuth
      readonly params: readonly PluginMarketplaceParam[]
    }
  | {
      /** A server preset the app already ships. */
      readonly kind: 'builtin'
      readonly name: BuiltinMcpServerName
      readonly auth: PluginMarketplaceAuth
      readonly params: readonly PluginMarketplaceParam[]
      readonly variants?: readonly PluginMarketplaceVariant[]
    }
  | {
      /** A code plugin that must be in the signed official catalog. */
      readonly kind: 'official'
      readonly pluginId: string
    }

export interface PluginMarketplaceItem {
  readonly id: string
  readonly name: PluginMarketplaceText
  readonly description: PluginMarketplaceText
  /** Artwork address; artwork bundled for the ID wins. */
  readonly icon: string | null
  /** Entries without a category are listed only under "All". */
  readonly category: PluginMarketplaceCategory | null
  readonly docUrl: string | null
  readonly install: PluginMarketplaceInstall
  /** Raw names of the tools that ask before every run; `*` stands for all of them. */
  readonly confirmTools: readonly string[]
  /** One-based slot that is set by hand and skips the popularity order. */
  readonly pinnedRank: number | null
  /** Calls in the last seven days, or null while there is no real count. */
  readonly calls7d: number | null
}

const hostedTextSchema = z.object({ zh: z.string(), en: z.string().nullish() })
const httpsUrlSchema = z.url({ protocol: /^https$/ }).max(4096)

/**
 * One entry as the catalog service sends it. Unknown fields are dropped. A field the page can do
 * without falls back to null; anything that decides what gets installed or confirmed must be valid.
 */
export const HostedPluginMarketplaceItemSchema = z.object({
  id: z.string().min(1).max(128),
  name: hostedTextSchema.extend({ zh: z.string().trim().min(1) }),
  description: hostedTextSchema,
  icon: httpsUrlSchema.nullable().catch(null),
  category: z.enum(PLUGIN_MARKETPLACE_CATEGORIES).nullable().catch(null),
  docUrl: httpsUrlSchema.nullable().catch(null),
  install: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('remote'),
      type: z.enum(['streamableHttp', 'sse']),
      url: httpsUrlSchema,
      auth: z.enum(PLUGIN_MARKETPLACE_AUTH),
      params: z
        .array(
          z.object({
            in: z.enum(['query', 'header']),
            key: z.string().min(1),
            label: z.string(),
            required: z.boolean()
          })
        )
        .default([])
    }),
    z.object({
      kind: z.literal('builtin'),
      name: z.string().min(1),
      auth: z.enum(PLUGIN_MARKETPLACE_AUTH),
      variants: z.array(z.object({ name: z.string().min(1), label: hostedTextSchema })).default([])
    }),
    z.object({ kind: z.literal('official'), pluginId: z.string().min(1).max(128) })
  ]),
  confirmTools: z.array(z.string().min(1)).default([]),
  pinnedRank: z.int().positive().nullable().catch(null),
  calls7d: z.int().nonnegative().nullable().catch(null)
})
export type HostedPluginMarketplaceItem = z.infer<typeof HostedPluginMarketplaceItemSchema>

/** Items stay unparsed so that one bad entry cannot hide the others. */
export const HostedPluginMarketplacePageSchema = z.object({
  items: z.array(z.unknown()),
  pagination: z.object({ hasMore: z.boolean() })
})
