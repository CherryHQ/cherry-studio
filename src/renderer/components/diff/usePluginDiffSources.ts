import { useMemo } from 'react'

import {
  type RegisteredSlotEntry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { agentDiffSourceSlot, type AgentDiffSourceContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

export function usePluginDiffSources(
  registry: UiPluginRegistry = uiPluginRegistry
): readonly RegisteredSlotEntry<AgentDiffSourceContribution>[] {
  const snapshot = useUiPluginRegistrySnapshot(registry)

  return useMemo(() => {
    void snapshot.version
    return [...registry.getSlotEntries(agentDiffSourceSlot)].sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [registry, snapshot.version])
}
