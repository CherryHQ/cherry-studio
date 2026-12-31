import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { ResourceCatalogView } from '@renderer/components/resourceCatalog/catalog'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { openRoute } from '@renderer/services/mainWindowNavigation'

export const Route = createFileRoute('/app/marketplace/agents')({
  component: AgentsPage
})

function AgentsPage() {
  const { t } = useTranslation()
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <ResourceCatalogView
        resourceType="agent"
        variant="settings"
        title={t('agent.sidebar_title')}
        onOpenAgentChat={(agentId) => openRoute('/app/agents', { agentId })}
      />
    </SettingsContentBody>
  )
}
