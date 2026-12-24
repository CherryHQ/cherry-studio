import type { TFunction } from 'i18next'

import type { InstalledSkill } from '@shared/data/types/agent'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

interface PluginCatalogContext {
  pluginsCatalog: readonly PluginCatalogItem[]
  pluginsCatalogStatus: 'loading' | 'ready' | 'error'
}

export function resolveSkillGlobalToggleDisabledReason(
  skill: Pick<InstalledSkill, 'sourcePluginId'> | null | undefined,
  extensionsCtx: PluginCatalogContext | null,
  t: TFunction
): string | undefined {
  if (!skill?.sourcePluginId || !extensionsCtx) return undefined

  const parentPlugin = extensionsCtx.pluginsCatalog.find((plugin) => plugin.id === skill.sourcePluginId)
  if (parentPlugin?.installState === 'installed-disabled') {
    return `${parentPlugin.display.displayName || parentPlugin.id} · ${t('common.disabled')}. ${t('settings.skills.manageInPlugins')}`
  }
  if (extensionsCtx.pluginsCatalogStatus === 'loading') return t('common.loading')
  if (extensionsCtx.pluginsCatalogStatus === 'error') return t('marketplace.catalog_load_failed')
  return undefined
}
