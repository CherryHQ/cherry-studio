import type { ReactNode } from 'react'

import { ResourceCatalogView } from '@renderer/components/resourceCatalog/catalog'
import type { ResourceType } from '@renderer/types/resourceCatalog'
import { cn } from '@renderer/utils/style'

export type ConversationResourceKind = Extract<ResourceType, 'agent' | 'skill'>

type ConversationResourceViewProps = {
  className?: string
  kind: ConversationResourceKind
  /** Open a chat with the given agent (e.g. after creating one). */
  onOpenAgentChat?: (agentId: string) => void
  toolbarLeading?: ReactNode
}

export function ConversationResourceView({
  className,
  kind,
  onOpenAgentChat,
  toolbarLeading
}: ConversationResourceViewProps) {
  return (
    <ResourceCatalogView
      className={cn('bg-transparent', className)}
      onOpenAgentChat={onOpenAgentChat}
      resourceType={kind}
      toolbarLeading={toolbarLeading}
    />
  )
}
