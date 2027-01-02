import type { TFunction } from 'i18next'

import type { AssistantCatalogPreset } from '@renderer/hooks/useAssistantCatalogPresets'
import type { AgentCatalogPreset, MarketplaceTemplate } from '@renderer/types/marketplace'
import { tagCherryIpAvatar } from '@shared/utils/cherryIpAvatar'
import { localizeMarketplaceText } from '@shared/utils/cherrySkillMarketplace'

import { canonicalGroup } from './marketplaceGroupTranslations'

export function buildCherryAssistantEntry(t: TFunction): MarketplaceTemplate {
  return {
    id: 'builtin:cherry-assistant',
    name: t('agent.builtin.cherry_assistant.name'),
    description: t('agent.builtin.cherry_assistant.description'),
    avatar: tagCherryIpAvatar('cloud'),
    prompt: '',
    groups: [canonicalGroup('General')],
    isCherryAssistant: true
  }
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
      groups: [canonicalGroup(item.category)]
    })),
    ...assistants.map((item) => ({
      id: 'assistant:' + item.id,
      name: item.name,
      description: item.description ?? '',
      avatar: item.emoji || '💬',
      prompt: item.prompt ?? '',
      groups: [...new Set((item.group ?? []).map(canonicalGroup))]
    }))
  ]
}
