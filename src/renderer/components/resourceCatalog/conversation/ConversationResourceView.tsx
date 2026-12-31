import type { ReactNode } from 'react'

import { ResourceCatalogView } from '@renderer/components/resourceCatalog/catalog'
import type { ResourceType } from '@renderer/types/resourceCatalog'
import { cn } from '@renderer/utils/style'

export type ConversationResourceKind = Extract<ResourceType, 'agent' | 'assistant' | 'skill'>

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
  return (
    <ResourceCatalogView
      className={cn('bg-transparent', kind !== 'skill' && '[--resource-card-background:transparent]', className)}
      onOpenAgentChat={onOpenAgentChat}
      onOpenAssistantChat={onOpenAssistantChat}
      resourceType={kind}
      toolbarLeading={toolbarLeading}
    />
  )
}
