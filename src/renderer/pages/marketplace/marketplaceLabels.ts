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

/** One short agent taxonomy for both the bundled agents and the assistant presets. */
export const MARKETPLACE_AGENT_CATEGORY_KEYS = {
  developer: 'marketplace.agent_category.developer',
  data: 'marketplace.agent_category.data',
  writing: 'marketplace.agent_category.writing',
  office: 'marketplace.agent_category.office',
  health: 'marketplace.agent_category.health',
  business: 'marketplace.agent_category.business',
  learning: 'marketplace.agent_category.learning',
  creative: 'marketplace.agent_category.creative',
  entertainment: 'marketplace.agent_category.entertainment',
  lifestyle: 'marketplace.agent_category.lifestyle',
  language: 'marketplace.agent_category.language',
  career: 'marketplace.agent_category.career',
  tools: 'marketplace.agent_category.tools',
  other: 'marketplace.agent_category.other'
} as const

export type MarketplaceAgentCategory = keyof typeof MARKETPLACE_AGENT_CATEGORY_KEYS

// Keys are the canonical assistant groups and agent catalog categories; anything else is `other`.
const AGENT_CATEGORY_BY_GROUP: Record<string, MarketplaceAgentCategory> = {
  'Developer Tools': 'developer',
  编程: 'developer',
  'Data & Analytics': 'data',
  分析: 'data',
  Documentation: 'writing',
  写作: 'writing',
  文案: 'writing',
  Productivity: 'office',
  办公: 'office',
  Communication: 'office',
  管理: 'office',
  医疗: 'health',
  健康: 'health',
  商业: 'business',
  营销: 'business',
  金融: 'business',
  咨询: 'business',
  教育: 'learning',
  学术: 'learning',
  科学: 'learning',
  百科: 'learning',
  Design: 'creative',
  创意: 'creative',
  艺术: 'creative',
  音乐: 'creative',
  设计: 'creative',
  娱乐: 'entertainment',
  游戏: 'entertainment',
  生活: 'lifestyle',
  旅游: 'lifestyle',
  情感: 'lifestyle',
  语言: 'language',
  翻译: 'language',
  职业: 'career',
  工具: 'tools'
}

export function toMarketplaceAgentCategory(group: string): MarketplaceAgentCategory {
  return AGENT_CATEGORY_BY_GROUP[group] ?? 'other'
}
