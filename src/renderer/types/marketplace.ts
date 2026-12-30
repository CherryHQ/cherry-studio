export type MarketplaceResourceType = 'skill' | 'agent' | 'mcp' | 'plugin'
export type MarketplaceView = 'all' | MarketplaceResourceType

export interface AgentCatalogPreset {
  id: string
  name: { en: string; zh: string }
  description: { en: string; zh: string }
  avatar: string
  category: string
  instructions: string
}

export type MarketplaceTemplate = {
  id: string
  name: string
  description: string
  avatar: string
  prompt: string
  groups: string[]
  /** Cherry Assistant itself. Adding it brings the built-in Agent back instead of creating one from a template. */
  isCherryAssistant?: true
}
