import { and, eq } from 'drizzle-orm'

import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType, ISeeder } from '@data/db/types'

export class PhoneRemoteShortcutRemovalSeeder implements ISeeder {
  readonly name = 'phone-remote-shortcut-removal'
  readonly version = '1'
  readonly description = 'Remove the phone remote shortcut that v2.2.10 appended to the sidebar, once'

  run(db: DbType): void {
    const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
    const row = db.select().from(preferenceTable).where(scope).get()
    if (!row || !Array.isArray(row.value)) return
    const isPhoneRemote = (item: unknown): boolean => {
      const locator = (item as { target?: { locator?: { providerId?: string; resourceId?: string } } } | null)?.target
        ?.locator
      return locator?.providerId === 'core.app' && locator.resourceId === 'phone_remote'
    }
    const items = row.value.filter((item) => !isPhoneRemote(item))
    if (items.length === row.value.length) return
    db.update(preferenceTable).set({ value: items }).where(scope).run()
  }
}
