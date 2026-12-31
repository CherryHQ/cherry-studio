import type { PluginMarketplaceCategory } from '@shared/types/pluginMarketplace'

export const PLUGIN_CATEGORY_KEYS: Readonly<Record<PluginMarketplaceCategory, string>> = {
  'dev-data': 'marketplace.plugin_category.dev_data',
  'notes-files': 'marketplace.plugin_category.notes_files',
  'creative-marketing': 'marketplace.plugin_category.creative_marketing',
  'search-research': 'marketplace.plugin_category.search_research'
}

export const MARKETPLACE_CATEGORY_KEYS: Record<string, string> = {
  'AI & Agents': 'marketplace.category.ai_agents',
  Productivity: 'marketplace.category.productivity',
  'Developer Tools': 'marketplace.category.developer_tools',
  'Web Development': 'marketplace.category.web_development',
  'Product & Planning': 'marketplace.category.product_planning',
  Design: 'marketplace.category.design',
  'Data & Analytics': 'marketplace.category.data_analytics',
  Communication: 'marketplace.category.communication',
  Documentation: 'marketplace.category.documentation',
  Automation: 'marketplace.category.automation',
  Legal: 'marketplace.category.legal',
  Other: 'marketplace.category.other'
}

/** Skill domains with fewer entries than this fold into `Other`. */
export const MIN_SKILL_CATEGORY_SIZE = 5

/**
 * Orders categories by how many items use them, with `other` last; categories
 * smaller than `minSize` resolve to `other`.
 */
export function rankMarketplaceCategories(values: readonly string[], other: string, minSize = 1) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  const resolve = (value: string) => (value !== other && (counts.get(value) ?? 0) >= minSize ? value : other)
  const order = [...counts]
    .filter(([value, count]) => value !== other && count >= minSize)
    .sort(([, a], [, b]) => b - a)
    .map(([value]) => value)
  if (values.some((value) => resolve(value) === other)) order.push(other)
  return { order, resolve }
}
