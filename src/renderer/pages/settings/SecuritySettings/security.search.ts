import type { SettingsSearchEntry } from '../settingsSearch/types'

export const route = '/settings/security'
export const entries: SettingsSearchEntry[] = [
  { anchorId: 'vault-status', titleKey: 'settings.vault.protection' },
  { anchorId: 'vault-recovery', titleKey: 'settings.vault.backupProtection' },
  { anchorId: 'vault-inventory', titleKey: 'settings.vault.inventory' }
]
