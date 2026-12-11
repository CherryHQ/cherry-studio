import { and, eq } from 'drizzle-orm'

import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType, ISeeder } from '@data/db/types'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

const launchpadTarget: SidebarShortcutTarget = {
  kind: 'resource',
  locator: { providerId: 'core.launchpad', resourceId: 'launchpad' }
}

export class SidebarEntryUpgradeSeeder implements ISeeder {
  readonly name = 'sidebar-entry-upgrade'
  readonly version = '1'
  readonly description = 'Append Launchpad to existing sidebars'

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
        const row = tx.select({ value: preferenceTable.value }).from(preferenceTable).where(scope).get()
        if (!Array.isArray(row?.value)) return

        const items = row.value as Array<{ type?: string; target?: Partial<SidebarShortcutTarget> } | null>
        const { locator } = launchpadTarget
        const hasLaunchpad = items.some(
          (item) =>
            item?.type === 'shortcut' &&
            item.target?.locator?.providerId === locator.providerId &&
            item.target.locator.resourceId === locator.resourceId &&
            item.target.activationId === undefined
        )
        if (hasLaunchpad) return

        const shortcut = { type: 'shortcut', id: createSidebarShortcutId(launchpadTarget), target: launchpadTarget }
        tx.update(preferenceTable)
          .set({ value: [...items, shortcut] })
          .where(scope)
          .run()
      },
      { behavior: 'immediate' }
    )
  }
}
