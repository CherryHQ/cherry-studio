import type { SettingsSearchEntry } from './settingsSearch/types'

export const route = '/settings/labs'
export const entries: SettingsSearchEntry[] = [
  {
    anchorId: 'interface-mode',
    titleKey: 'settings.labs.mode',
    descriptionKey: 'settings.labs.description',
    aliases: ['极简模式', '效率模式', 'minimal', 'efficiency']
  },
  {
    anchorId: 'tab-style',
    titleKey: 'settings.labs.tab_style',
    aliasKeys: ['settings.labs.tab_style.floating', 'settings.labs.tab_style.connected'],
    aliases: ['悬浮式', '一体式', '标签栏', 'floating tabs', 'connected tabs', 'tab bar']
  }
]
