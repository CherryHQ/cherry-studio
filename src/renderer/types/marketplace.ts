export type MarketplaceResourceType = 'skill' | 'agent' | 'plugin'
/** Links from before MCP servers and plugins shared one catalog still carry `mcp`. */
export type MarketplaceView = 'all' | 'mcp' | MarketplaceResourceType

export type MarketplaceSearchParams = {
  mcpView?: 'curated' | 'sources'
  mcpProvider?: 'bailian' | 'modelscope'
  source?: string
  type?: MarketplaceView
}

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
