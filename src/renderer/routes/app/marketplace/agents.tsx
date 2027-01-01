import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { ResourceCatalogSettingsView } from '@renderer/components/resourceCatalog/catalog'
import { openRoute } from '@renderer/services/mainWindowNavigation'

export const Route = createFileRoute('/app/marketplace/agents')({
  component: AgentsPage
})

function AgentsPage() {
  const { t } = useTranslation()
  return (
    <ResourceCatalogSettingsView
      resourceType="agent"
      title={t('agent.sidebar_title')}
      onOpenAgentChat={(agentId) => openRoute('/app/agents', { agentId })}
    />
  )
}
