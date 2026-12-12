import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { SidebarEntryUpgradeSeeder } from '@data/db/seeding/seeders/sidebarEntryUpgradeSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

function shortcut(providerId: string, resourceId: string) {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId, resourceId } }
  return { type: 'shortcut', id: createSidebarShortcutId(target), target }
}

describe('sidebar entry upgrade', () => {
  const dbh = setupTestDatabase()
  const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
  const marketplace = shortcut('core.app', 'marketplace')
  const launchpad = shortcut('core.launchpad', 'launchpad')
  const existing = [shortcut('core.app', 'notes'), shortcut('core.mini-app', 'mini-1')]
  const read = () => dbh.db.select().from(preferenceTable).where(scope).get()?.value
  const seed = () => new SeedRunner(dbh.db).runAll([new SidebarEntryUpgradeSeeder()])

  it('appends only Launchpad to existing shortcuts and respects later edits on restart', () => {
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: existing }).run()
    seed()
    expect(read()).toEqual([...existing, launchpad])

    const userOrder = [launchpad, ...existing]
    dbh.db.update(preferenceTable).set({ value: userOrder }).where(scope).run()
    seed()
    expect(read()).toEqual(userOrder)
  })

  it.each([marketplace, { type: 'app', id: 'marketplace' }])(
    'keeps an existing Marketplace shortcut in place',
    (entry) => {
      const custom = [entry, ...existing]
      dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: custom }).run()
      seed()
      expect(read()).toEqual([...custom, launchpad])
    }
  )
})
