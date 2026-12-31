import type { PluginMarketplaceParam, PluginMarketplaceText } from '@shared/types/pluginMarketplace'

/** Key under which a value typed for this parameter is sent to main. */
export const pluginParamId = (param: PluginMarketplaceParam) => `${param.in}:${param.key}`

/** Falls back to Chinese, the one language every entry has. */
export function localizePluginText(text: PluginMarketplaceText, language: string): string {
  return language.toLowerCase().startsWith('zh') ? text.zh : text.en || text.zh
}

/** Market text is written in Simplified Chinese and English only; other languages use the app's own translations. */
export function hasPluginText(language: string): boolean {
  return /^(en|zh-(cn|hans))/i.test(language)
}
