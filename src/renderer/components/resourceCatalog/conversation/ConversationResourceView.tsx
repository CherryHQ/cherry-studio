import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ResourceCatalogSettingsView } from '@renderer/components/resourceCatalog/catalog'
import type { ResourceType } from '@renderer/types/resourceCatalog'

export type ConversationResourceKind = Extract<ResourceType, 'agent' | 'assistant' | 'skill'>

const CONVERSATION_RESOURCE_TITLE_KEYS = {
  agent: 'agent.manage.title',
  assistant: 'assistants.presets.manage.title',
  skill: 'settings.skills.title'
} as const satisfies Record<ConversationResourceKind, string>

type ConversationResourceViewProps = {
  className?: string
  kind: ConversationResourceKind
  /** Open a chat with the given assistant (e.g. after adding one from the library). Layout-aware. */
  onOpenAgentChat?: (agentId: string) => void
  onOpenAssistantChat?: (assistantId: string) => void
  toolbarLeading?: ReactNode
}

export function ConversationResourceView({
  className,
  kind,
  onOpenAgentChat,
  onOpenAssistantChat,
  toolbarLeading
}: ConversationResourceViewProps) {
  const { t } = useTranslation()
  return (
    <ResourceCatalogSettingsView
      className={className}
      title={t(CONVERSATION_RESOURCE_TITLE_KEYS[kind])}
      onOpenAgentChat={onOpenAgentChat}
      onOpenAssistantChat={onOpenAssistantChat}
      resourceType={kind}
      toolbarLeading={toolbarLeading}
    />
  )
}
