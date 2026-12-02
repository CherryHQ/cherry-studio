import type { SettingsSearchEntry } from '../settingsSearch/types'

export const route = '/settings/runtime'

export const entries: SettingsSearchEntry[] = [
  {
    anchorId: 'default-work-agent-runtime',
    titleKey: 'settings.runtime.work_agent_runtime.title',
    groupKey: 'settings.runtime.title',
    descriptionKey: 'settings.runtime.work_agent_runtime.description'
  },
  {
    anchorId: 'default-work-agent-sandbox',
    titleKey: 'settings.runtime.sandbox.title',
    groupKey: 'settings.runtime.title',
    descriptionKey: 'settings.runtime.sandbox.description'
  },
  {
    anchorId: 'default-sandbox-image',
    titleKey: 'settings.runtime.sandbox_image.title',
    groupKey: 'settings.runtime.title',
    descriptionKey: 'settings.runtime.sandbox_image.description'
  },
  {
    anchorId: 'default-sandbox-disable-network',
    titleKey: 'settings.runtime.sandbox_disable_network.title',
    groupKey: 'settings.runtime.title',
    descriptionKey: 'settings.runtime.sandbox_disable_network.description'
  }
]
