import type { SettingsSearchSectionModule } from '@renderer/pages/settings/settingsSearch/types'

export const route = '/settings/redaction'

export const entries: SettingsSearchSectionModule['entries'] = [
  { panel: 'config', anchorId: 'layers', titleKey: 'settings.redaction.layers.title' },
  { panel: 'config', anchorId: 'custom-rules', titleKey: 'settings.redaction.custom_rules.title' },
  { panel: 'config', anchorId: 'whitelist', titleKey: 'settings.redaction.whitelist.title' },
  { panel: 'config', anchorId: 'exemptions', titleKey: 'settings.redaction.exemptions.title' },
  { panel: 'config', anchorId: 'reliability', titleKey: 'settings.redaction.reliability.title' }
]
