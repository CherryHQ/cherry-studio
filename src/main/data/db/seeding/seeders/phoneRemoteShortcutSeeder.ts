import { and, eq } from 'drizzle-orm'

import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType, ISeeder } from '@data/db/types'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

export class PhoneRemoteShortcutSeeder implements ISeeder {
  readonly name = 'phone-remote-shortcut'
  readonly version = '1'
  readonly description = 'Append the phone remote shortcut once without reordering existing shortcuts'

  run(db: DbType): void {
    const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
    const row = db.select().from(preferenceTable).where(scope).get()
    if (!row || !Array.isArray(row.value)) return
    const isPhoneRemote = (item: unknown): boolean => {
      const locator = (item as { target?: { locator?: { providerId?: string; resourceId?: string } } } | null)?.target
        ?.locator
      return locator?.providerId === 'core.app' && locator.resourceId === 'phone_remote'
    }
    if (row.value.some(isPhoneRemote)) return
    const target: SidebarShortcutTarget = {
      kind: 'resource',
      locator: { providerId: 'core.app', resourceId: 'phone_remote' }
    }
    const shortcut = { type: 'shortcut', id: createSidebarShortcutId(target), target }
    db.update(preferenceTable)
      .set({ value: [...row.value, shortcut] })
      .where(scope)
      .run()
  }
}
