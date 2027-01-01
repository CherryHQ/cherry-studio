import type { TFunction } from 'i18next'
import {
  Activity,
  Blocks,
  BookOpen,
  CalendarClock,
  Captions,
  CodeXml,
  Files,
  FolderOpen,
  Globe,
  Image,
  LayoutTemplate,
  Monitor,
  PanelsTopLeft,
  type LucideIcon
} from 'lucide-react'

import type { PluginIconDescriptor } from '@renderer/utils/pluginUi'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

const builtinPlugins: Readonly<Record<string, { nameKey: string; descriptionKey?: string; icon: LucideIcon }>> = {
  'builtin.app': { nameKey: 'settings.plugins.names.builtin.app', icon: Activity },
  'builtin.browser': { nameKey: 'settings.plugins.names.builtin.browser', icon: PanelsTopLeft },
  'builtin.code-mate': { nameKey: 'settings.plugins.names.builtin.code-mate', icon: CodeXml },
  'builtin.computer-use': { nameKey: 'settings.plugins.names.builtin.computer-use', icon: Monitor },
  'builtin.extensions': { nameKey: 'settings.plugins.names.builtin.extensions', icon: Blocks },
  'builtin.files': { nameKey: 'settings.plugins.names.builtin.files', icon: Files },
  'builtin.gen-ui': { nameKey: 'settings.plugins.names.builtin.gen-ui', icon: LayoutTemplate },
  'builtin.image-generation': { nameKey: 'settings.plugins.names.builtin.image-generation', icon: Image },
  'builtin.knowledge': { nameKey: 'settings.plugins.names.builtin.knowledge', icon: BookOpen },
  'builtin.schedules': { nameKey: 'settings.plugins.names.builtin.schedules', icon: CalendarClock },
  'builtin.web-search': { nameKey: 'settings.plugins.names.builtin.web-search', icon: Globe },
  'builtin.workspace': { nameKey: 'settings.plugins.names.builtin.workspace', icon: FolderOpen },
  [LIVE_INTERPRETER_PLUGIN_ID]: {
    nameKey: 'settings.plugins.names.cherry.live-interpreter',
    descriptionKey: 'settings.plugins.descriptions.cherry.live-interpreter',
    icon: Captions
  }
}

export function getPluginSettingsIcon(
  item: PluginCatalogItem,
  registered?: PluginIconDescriptor
): PluginIconDescriptor {
  if (!item.builtin) return registered ?? {}
  return registered ?? { icon: builtinPlugins[item.id]?.icon }
}

export function getPluginDisplayName(item: PluginCatalogItem, t: TFunction): string {
  const defaultValue = item.display?.displayName?.trim() || item.id
  const key = item.builtin && builtinPlugins[item.id]?.nameKey
  return key ? t(key, { defaultValue }) : defaultValue
}

/** Off until someone switches it on. Until then its page says so and shows nothing else. */
export function isSwitchedOnFirst(pluginId: string): boolean {
  return pluginId === LIVE_INTERPRETER_PLUGIN_ID
}

/** What a plugin does, in one sentence. */
export function getPluginDescription(item: PluginCatalogItem, t: TFunction): string | undefined {
  const key = item.builtin ? builtinPlugins[item.id]?.descriptionKey : undefined
  return key ? t(key) : (item.display?.shortDescription ?? item.display?.longDescription)
}

// Hosted server names participate in tool identifiers. Resolve labels only for presentation.
export function getPluginMcpDisplayName(
  owner: PluginCatalogItem,
  server: PluginCatalogItem['mcpServers'][number],
  t: TFunction
): string {
  if (!owner.official || server.type !== 'inMemory') return server.name
  const name = getPluginDisplayName(owner, t)
  return owner.mcpServers.length === 1 ? name : `${name} / ${server.key}`
}
