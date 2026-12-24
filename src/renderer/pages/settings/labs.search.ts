import type { SettingsSearchEntry } from './settingsSearch/types'

export const route = '/settings/labs'
export const entries: SettingsSearchEntry[] = [
  {
    anchorId: 'tab-style',
    titleKey: 'settings.labs.tab_style',
    aliasKeys: ['settings.labs.tab_style.floating', 'settings.labs.tab_style.connected'],
    aliases: ['悬浮式', '一体式', '标签栏', 'floating tabs', 'connected tabs', 'tab bar']
  }
]
