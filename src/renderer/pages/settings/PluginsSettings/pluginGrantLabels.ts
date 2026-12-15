import type { PluginGrantPermission } from '@cherrystudio/plugin-sdk'
import type { PluginCatalogGrants } from '@shared/ipc/schemas/plugin'

export type PluginGrantCategory = 'cache' | 'storage' | 'network'

export const PLUGIN_PERMISSION_META: Record<
  PluginGrantPermission,
  { readonly labelKey: string; readonly category: PluginGrantCategory }
> = {
  'cap.cache.get': { labelKey: 'settings.plugins.grants.perm.cacheGet', category: 'cache' },
  'cap.cache.set': { labelKey: 'settings.plugins.grants.perm.cacheSet', category: 'cache' },
  'cap.cache.delete': { labelKey: 'settings.plugins.grants.perm.cacheDelete', category: 'cache' },
  'cap.cache.clear': { labelKey: 'settings.plugins.grants.perm.cacheClear', category: 'cache' },
  'cap.storage.kv.get': { labelKey: 'settings.plugins.grants.perm.storageKvGet', category: 'storage' },
  'cap.storage.kv.set': { labelKey: 'settings.plugins.grants.perm.storageKvSet', category: 'storage' },
  'cap.storage.kv.delete': { labelKey: 'settings.plugins.grants.perm.storageKvDelete', category: 'storage' },
  'cap.storage.kv.list': { labelKey: 'settings.plugins.grants.perm.storageKvList', category: 'storage' },
  'cap.storage.entity.get': { labelKey: 'settings.plugins.grants.perm.storageEntityGet', category: 'storage' },
  'cap.storage.entity.set': { labelKey: 'settings.plugins.grants.perm.storageEntitySet', category: 'storage' },
  'cap.storage.entity.delete': { labelKey: 'settings.plugins.grants.perm.storageEntityDelete', category: 'storage' },
  'cap.storage.entity.listByEntity': {
    labelKey: 'settings.plugins.grants.perm.storageEntityListByEntity',
    category: 'storage'
  },
  'cap.storage.entity.listByEntities': {
    labelKey: 'settings.plugins.grants.perm.storageEntityListByEntities',
    category: 'storage'
  },
  'cap.storage.batch': { labelKey: 'settings.plugins.grants.perm.storageBatch', category: 'storage' },
  'cap.network.fetch': { labelKey: 'settings.plugins.grants.perm.networkFetch', category: 'network' },
  'cap.network.stream': { labelKey: 'settings.plugins.grants.perm.networkStream', category: 'network' }
}

/** Returns the localization key describing a plugin capability leaf. */
export function getPluginPermissionLabelKey(permission: PluginGrantPermission): string {
  return PLUGIN_PERMISSION_META[permission].labelKey
}

/** Counts pending capability permissions and unapproved network hosts for a plugin. */
export function getPendingGrantsCount(grants?: PluginCatalogGrants): number {
  if (!grants) return 0
  return grants.pendingPermissions.length + grants.pendingNetworkHosts.length
}
