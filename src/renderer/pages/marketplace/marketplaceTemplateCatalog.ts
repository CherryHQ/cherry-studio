import type { AssistantCatalogPreset } from '@renderer/hooks/useAssistantCatalogPresets'
import type { AgentCatalogPreset, MarketplaceTemplate } from '@renderer/types/marketplace'
import { localizeMarketplaceText } from '@shared/utils/cherrySkillMarketplace'

import { groupTranslations } from './marketplaceGroupTranslations'
import { type MarketplaceAgentCategory, toMarketplaceAgentCategory } from './marketplaceLabels'

const canonicalGroupMap = new Map<string, string>()
for (const [key, labels] of Object.entries(groupTranslations)) {
  canonicalGroupMap.set(key, key)
  for (const label of Object.values(labels)) {
    if (!canonicalGroupMap.has(label)) {
      canonicalGroupMap.set(label, key)
    }
  }
}

function categoriesOf(groups: readonly string[]): MarketplaceAgentCategory[] {
  const categories = [
    ...new Set(groups.map((group) => toMarketplaceAgentCategory(canonicalGroupMap.get(group) ?? group)))
  ]
  return categories.length ? categories : ['other']
}

export function buildMarketplaceTemplates(
  agents: AgentCatalogPreset[],
  assistants: AssistantCatalogPreset[],
  language: string
): MarketplaceTemplate[] {
  return [
    ...agents.map((item) => ({
      id: 'agent:' + item.id,
      name: localizeMarketplaceText(item.name, language),
      description: localizeMarketplaceText(item.description, language),
      avatar: item.avatar,
      prompt: item.instructions,
      groups: categoriesOf([item.category])
    })),
    ...assistants.map((item) => ({
      id: 'assistant:' + item.id,
      name: item.name,
      description: item.description ?? '',
      avatar: item.emoji || '💬',
      prompt: item.prompt ?? '',
      groups: categoriesOf(item.group ?? [])
    }))
  ]
}
