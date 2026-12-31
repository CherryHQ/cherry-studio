import { createFileRoute } from '@tanstack/react-router'

import { ResourceCatalogView } from '@renderer/components/resourceCatalog/catalog'
import { openRoute } from '@renderer/services/mainWindowNavigation'

export const Route = createFileRoute('/app/marketplace/agents')({
  component: AgentsPage
})

function AgentsPage() {
  return (
    <ResourceCatalogView
      resourceType="agent"
      className="[--resource-card-background:transparent]"
      onOpenAgentChat={(agentId) => openRoute('/app/agents', { agentId })}
    />
  )
}
