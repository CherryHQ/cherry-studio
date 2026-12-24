import type { SettingsSearchSectionModule } from '@renderer/pages/settings/settingsSearch/types'

export const route = '/settings/redaction'

export const entries: SettingsSearchSectionModule['entries'] = [
  { anchorId: 'redaction-layers', titleKey: 'settings.redaction.layers.title' },
  { anchorId: 'redaction-custom-rules', titleKey: 'settings.redaction.custom_rules.title' },
  { anchorId: 'redaction-whitelist', titleKey: 'settings.redaction.whitelist.title' },
  { anchorId: 'redaction-exemptions', titleKey: 'settings.redaction.exemptions.title' },
  { anchorId: 'redaction-reliability', titleKey: 'settings.redaction.reliability.title' }
]
