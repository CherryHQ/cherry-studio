import type { SettingsSearchSectionModule } from '@renderer/pages/settings/settingsSearch/types'

export const route = '/settings/redaction'

export const entries: SettingsSearchSectionModule['entries'] = [
  { anchorId: 'layers', titleKey: 'settings.redaction.layers.title' },
  { anchorId: 'custom-rules', titleKey: 'settings.redaction.custom_rules.title' },
  { anchorId: 'whitelist', titleKey: 'settings.redaction.whitelist.title' },
  { anchorId: 'exemptions', titleKey: 'settings.redaction.exemptions.title' },
  { anchorId: 'reliability', titleKey: 'settings.redaction.reliability.title' }
]
