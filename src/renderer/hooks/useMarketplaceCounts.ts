import { usePersistCache } from '@data/hooks/useCache'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { BUILTIN_MCP_CATALOG_SIZE } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType } from '@renderer/types/marketplace'

/** Item counts for each Discover catalog; `null` until a catalog has loaded once. */
export function useMarketplaceCounts(): Record<MarketplaceResourceType, number | null> {
  const [skillCatalog] = usePersistCache('feature.marketplace.skill_catalog')
  const agents = useAgentCatalogPresets()
  const assistants = useAssistantCatalogPresets()
  // Discover lists one template per agent and assistant preset.
  const agentCount = agents.isLoaded && assistants.isLoaded ? agents.items.length + assistants.presets.length : null
  return { skill: skillCatalog?.length ?? null, agent: agentCount, mcp: BUILTIN_MCP_CATALOG_SIZE }
}
