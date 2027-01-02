import * as z from 'zod'

import { createSidebarShortcutId, type SidebarFavorite, type SidebarShortcutItem } from './preferenceTypes'

// The set of IDs understood by preference schema 12.
const sidebarAppIds = [
  'assistants',
  'agents',
  'scheduled_tasks',
  'paintings',
  'marketplace',
  'translate',
  'mini_app',
  'knowledge',
  'files',
  'code_tools',
  'notes',
  'api_gateway',
  'phone_remote',
  'usage',
  'archive'
] as const satisfies readonly SidebarFavorite[]

const sidebarAppId = z.enum(sidebarAppIds)
export type SidebarSyncAppId = z.infer<typeof sidebarAppId>
export const sidebarOrderSchema = z
  .array(sidebarAppId)
  .max(sidebarAppIds.length)
  .refine((ids) => new Set(ids).size === ids.length)

export const sidebarSyncKey = z.literal('ui.sidebar_shortcut')
export const syncSidebarApps = z.strictObject({ key: sidebarSyncKey, value: sidebarOrderSchema })

const builtInShortcut = z.object({
  type: z.literal('shortcut'),
  id: z.string(),
  target: z.object({
    kind: z.literal('resource'),
    locator: z.object({ providerId: z.literal('core.app'), resourceId: sidebarAppId }),
    activationId: z.undefined().optional()
  })
})
const legacyBuiltInShortcut = z.object({ type: z.literal('app'), id: sidebarAppId })

function getBuiltInAppId(item: unknown): SidebarSyncAppId | undefined {
  const shortcut = builtInShortcut.safeParse(item).data
  if (shortcut && shortcut.id === createSidebarShortcutId(shortcut.target)) return shortcut.target.locator.resourceId
  return legacyBuiltInShortcut.safeParse(item).data?.id
}

export function readSidebarSyncOrder(value: unknown): SidebarSyncAppId[] | undefined {
  if (!Array.isArray(value)) return
  return [...new Set(value.map(getBuiltInAppId).filter((id) => id !== undefined))]
}

export function applySidebarSyncOrder(value: unknown, order: readonly SidebarSyncAppId[]): unknown[] {
  if (!Array.isArray(value)) throw new Error('The local sidebar shortcut list cannot be projected')
  const existing = new Map<SidebarSyncAppId, unknown>()
  for (const item of value) {
    const id = getBuiltInAppId(item)
    if (id && !existing.has(id)) existing.set(id, item)
  }
  const next = order.map((id) => {
    const target = { kind: 'resource' as const, locator: { providerId: 'core.app', resourceId: id } }
    const shortcut: SidebarShortcutItem = { type: 'shortcut', id: createSidebarShortcutId(target), target }
    return existing.get(id) ?? shortcut
  })
  const merged = value.flatMap((item) => {
    if (getBuiltInAppId(item) === undefined) return [item]
    return next.length ? [next.shift()] : []
  })
  return [...merged, ...next]
}
