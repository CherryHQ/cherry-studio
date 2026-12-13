import type { TFunction } from 'i18next'

/**
 * Human-readable copy for capability leaves (`storage.get`) and their namespaces.
 *
 * The registry (`MINI_APP_METHODS`) is shared and knows nothing about locales; the
 * words a user reads live in the renderer catalog under `miniApp.permission.*`. The
 * contract test next to this file keeps the two in step: every grantable leaf and
 * namespace must have an entry, or a new capability ships as a bare technical name.
 */

export const permissionNamespaceOf = (leaf: string): string => leaf.split('.')[0]

const namespaceKeys = new Map([
  ['ai', { title: 'miniApp.permission.ns.ai.title', description: 'miniApp.permission.ns.ai.description' }],
  [
    'clipboard',
    { title: 'miniApp.permission.ns.clipboard.title', description: 'miniApp.permission.ns.clipboard.description' }
  ],
  ['file', { title: 'miniApp.permission.ns.file.title', description: 'miniApp.permission.ns.file.description' }],
  [
    'network',
    { title: 'miniApp.permission.ns.network.title', description: 'miniApp.permission.ns.network.description' }
  ],
  [
    'notification',
    { title: 'miniApp.permission.ns.notification.title', description: 'miniApp.permission.ns.notification.description' }
  ],
  [
    'storage',
    { title: 'miniApp.permission.ns.storage.title', description: 'miniApp.permission.ns.storage.description' }
  ]
])

const leafKeys = new Map([
  ['ai.chat', 'miniApp.permission.leaf.ai.chat'],
  ['clipboard.read', 'miniApp.permission.leaf.clipboard.read'],
  ['clipboard.write', 'miniApp.permission.leaf.clipboard.write'],
  ['file.delete', 'miniApp.permission.leaf.file.delete'],
  ['file.export', 'miniApp.permission.leaf.file.export'],
  ['file.list', 'miniApp.permission.leaf.file.list'],
  ['file.load', 'miniApp.permission.leaf.file.load'],
  ['file.save', 'miniApp.permission.leaf.file.save'],
  ['network.fetch', 'miniApp.permission.leaf.network.fetch'],
  ['notification.show', 'miniApp.permission.leaf.notification.show'],
  ['storage.delete', 'miniApp.permission.leaf.storage.delete'],
  ['storage.get', 'miniApp.permission.leaf.storage.get'],
  ['storage.keys', 'miniApp.permission.leaf.storage.keys'],
  ['storage.set', 'miniApp.permission.leaf.storage.set']
])

export const permissionNamespaceTitle = (t: TFunction, namespace: string): string => {
  const key = namespaceKeys.get(namespace)?.title
  return key ? t(key, { defaultValue: namespace }) : namespace
}

export const permissionNamespaceDescription = (t: TFunction, namespace: string): string => {
  const key = namespaceKeys.get(namespace)?.description
  return key ? t(key, { defaultValue: '' }) : ''
}

export const permissionLeafLabel = (t: TFunction, leaf: string): string => {
  const key = leafKeys.get(leaf)
  return key ? t(key, { defaultValue: leaf }) : leaf
}

/** `Storage · Read` — the one-line form for lists that mix namespaces. */
export const permissionLabel = (t: TFunction, leaf: string): string =>
  `${permissionNamespaceTitle(t, permissionNamespaceOf(leaf))} · ${permissionLeafLabel(t, leaf)}`

/** The rows' order: what the app can reach out to first, then what it keeps in its sandbox. */
const NAMESPACE_ORDER = ['ai', 'network', 'clipboard', 'file', 'storage', 'notification']

const namespaceRank = (namespace: string): number => {
  const index = NAMESPACE_ORDER.indexOf(namespace)
  return index === -1 ? NAMESPACE_ORDER.length : index
}

/** Namespaces in `NAMESPACE_ORDER` (unknown ones last, first-seen), leaves in the order given. */
export function groupPermissionsByNamespace(keys: readonly string[]): Array<{ namespace: string; leaves: string[] }> {
  const groups = new Map<string, string[]>()
  for (const key of keys) {
    const namespace = permissionNamespaceOf(key)
    groups.set(namespace, [...(groups.get(namespace) ?? []), key])
  }
  return [...groups]
    .map(([namespace, leaves]) => ({ namespace, leaves }))
    .sort((a, b) => namespaceRank(a.namespace) - namespaceRank(b.namespace))
}
