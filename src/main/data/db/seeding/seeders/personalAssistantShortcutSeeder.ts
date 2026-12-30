import { and, eq } from 'drizzle-orm'

import { preferenceTable } from '@data/db/schemas/preference'
import type { DbType, ISeeder } from '@data/db/types'
import { createSidebarShortcutId, type SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'

const target = {
  kind: 'resource',
  locator: { providerId: 'core.app', resourceId: 'personal_assistant' }
} as const

const shortcut: SidebarShortcutItem = { type: 'shortcut', id: createSidebarShortcutId(target), target }

export class PersonalAssistantShortcutSeeder implements ISeeder {
  readonly name = 'personal-assistant-shortcut'
  readonly version = '1'
  readonly description = 'Append the Personal Assistant shortcut once without reordering existing shortcuts'

  run(db: DbType): void {
    const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
    db.transaction(
      (tx) => {
        const row = tx.select({ value: preferenceTable.value }).from(preferenceTable).where(scope).get()
        if (!Array.isArray(row?.value)) return
        const hasShortcut = row.value.some(
          (item) =>
            (item?.type === 'app' && item.id === target.locator.resourceId) ||
            (item?.type === 'shortcut' &&
              item.target?.kind === 'resource' &&
              item.target.locator?.providerId === target.locator.providerId &&
              item.target.locator.resourceId === target.locator.resourceId &&
              (item.target.activationId === undefined || item.target.activationId === 'reveal'))
        )
        if (hasShortcut) return

        tx.update(preferenceTable)
          .set({ value: [...row.value, shortcut] })
          .where(scope)
          .run()
      },
      { behavior: 'immediate' }
    )
  }
}
