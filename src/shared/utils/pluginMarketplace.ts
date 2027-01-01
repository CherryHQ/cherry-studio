import type { PluginMarketplaceText } from '@shared/types/pluginMarketplace'

/** Falls back to Chinese, the one language every entry has. */
export function localizePluginText(text: PluginMarketplaceText, language: string): string {
  return language.toLowerCase().startsWith('zh') ? text.zh : text.en || text.zh
}

/** Market text is written in Simplified Chinese and English only; other languages use the app's own translations. */
export function hasPluginText(language: string): boolean {
  return /^(en|zh-(cn|hans))/i.test(language)
}
