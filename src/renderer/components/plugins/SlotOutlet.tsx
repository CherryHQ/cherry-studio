import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import type { RegisteredExtension } from '@renderer/services/plugins/uiPluginRegistry'
import type {
  AgentWorkspaceProvisionerOptionsContribution,
  AgentWorkspaceProvisionerOptionsProps
} from '@renderer/utils/agentPluginSlots'

import { DeclarativeOptionsRenderer } from './DeclarativeOptionsRenderer'

export function SlotOutlet({
  entry,
  ...props
}: AgentWorkspaceProvisionerOptionsProps & {
  entry: RegisteredExtension<AgentWorkspaceProvisionerOptionsContribution>
}) {
  const { pluginId, contribution } = entry
  const Component = contribution.component
  return (
    <ErrorBoundary key={JSON.stringify([pluginId, contribution.id])}>
      <PluginScopeProvider pluginId={pluginId}>
        {Component ? (
          <Component {...props} />
        ) : (
          <DeclarativeOptionsRenderer pluginId={pluginId} schema={contribution.schema} {...props} />
        )}
      </PluginScopeProvider>
    </ErrorBoundary>
  )
}
