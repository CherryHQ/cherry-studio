import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { usePersistCache } from '@data/hooks/useCache'
import { useAgentCatalogPresets } from '@renderer/hooks/useAgentCatalogPresets'
import { useAssistantCatalogPresets } from '@renderer/hooks/useAssistantCatalogPresets'
import { BUILTIN_MCP_CATALOG_SIZE } from '@renderer/hooks/useBuiltinMcpCatalog'
import type { MarketplaceResourceType } from '@renderer/types/marketplace'

import { buildMarketplaceTemplates } from './marketplaceTemplateCatalog'

/** Item counts for each Discover catalog; `null` until a catalog has loaded once. */
export function useMarketplaceCounts(): Record<MarketplaceResourceType, number | null> {
  const { i18n } = useTranslation()
  const [skillCatalog] = usePersistCache('feature.marketplace.skill_catalog')
  const agents = useAgentCatalogPresets()
  const assistants = useAssistantCatalogPresets()
  const agentCount = useMemo(
    () =>
      agents.isLoaded && assistants.isLoaded
        ? buildMarketplaceTemplates(agents.items, assistants.presets, i18n.language).length
        : null,
    [agents.isLoaded, agents.items, assistants.isLoaded, assistants.presets, i18n.language]
  )
  return { skill: skillCatalog?.length ?? null, agent: agentCount, mcp: BUILTIN_MCP_CATALOG_SIZE }
}
