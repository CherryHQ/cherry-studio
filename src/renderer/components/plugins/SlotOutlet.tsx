import type {
  AgentWorkspaceProvisionerOptionsContribution,
  AgentWorkspaceProvisionerOptionsProps
} from '@cherrystudio/plugin-sdk/ui/agent'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import type { RegisteredExtension } from '@renderer/services/plugins/uiPluginRegistry'

import { DeclarativeOptionsRenderer } from './DeclarativeOptionsRenderer'
import { PluginSurface } from './PluginSurface'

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
      <PluginSurface entry={entry}>
        {Component ? (
          <Component {...props} />
        ) : (
          <DeclarativeOptionsRenderer pluginId={pluginId} schema={contribution.schema} {...props} />
        )}
      </PluginSurface>
    </ErrorBoundary>
  )
}
