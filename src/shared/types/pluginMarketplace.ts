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

export type PluginMarketplaceAuth = 'oauth' | 'key' | 'none'

export type PluginMarketplaceInstall =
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
  /** Entries without a category are listed only under "All". */
  readonly category: PluginMarketplaceCategory | null
  readonly docUrl: string | null
  readonly install: PluginMarketplaceInstall
  /** One-based slot that is set by hand and skips the popularity order. */
  readonly pinnedRank: number | null
  /** Calls in the last seven days, or null while there is no real count. */
  readonly calls7d: number | null
}
