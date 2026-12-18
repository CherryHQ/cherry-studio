import { useTranslation } from 'react-i18next'

import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { AgentImportPopup } from '@renderer/components/popups/AgentImportPopup'
import { ResourceCatalogView } from '@renderer/components/resourceCatalog/catalog'
import { SettingsContentBody } from '@renderer/components/SettingsPrimitives'
import { openRoute } from '@renderer/services/mainWindowNavigation'

/** The user's agents, managed from Extensions instead of the agent workspace. */
export function AgentsSettings() {
  const { t } = useTranslation()
  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <ResourceCatalogView
        resourceType="agent"
        variant="settings"
        title={t('extensions.nav.agents')}
        description={t('extensions.agents.description')}
        searchPlaceholder={t('marketplace.search.agent')}
        addActions={({ create }) => (
          <ExtensionsAddMenu
            context="agents"
            onCreateAgent={create}
            onImportAgent={() => void AgentImportPopup.show({})}
          />
        )}
        onOpenAgentChat={(agentId) => openRoute('/app/agents', { agentId })}
      />
    </SettingsContentBody>
  )
}
