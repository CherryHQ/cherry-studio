import { useMemo } from 'react'

import {
  type RegisteredExtension,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { agentDiffSourcePoint, type AgentDiffSourceContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

export function usePluginDiffSources(
  registry: UiPluginRegistry = uiPluginRegistry
): readonly RegisteredExtension<AgentDiffSourceContribution>[] {
  const snapshot = useUiPluginRegistrySnapshot(registry)

  return useMemo(() => {
    void snapshot.version
    return [...registry.getExtensions(agentDiffSourcePoint)].sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [registry, snapshot.version])
}
