import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { ExtensionsShortcutSeeder } from '@data/db/seeding/seeders/extensionsShortcutSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

describe('extensions shortcut upgrade', () => {
  const dbh = setupTestDatabase()
  const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
  const shortcut = (id: string) => {
    const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId: 'core.app', resourceId: id } }
    return { type: 'shortcut', id: createSidebarShortcutId(target), target }
  }
  const read = () => dbh.db.select().from(preferenceTable).where(scope).get()?.value
  const seed = () => new SeedRunner(dbh.db).runAll([new ExtensionsShortcutSeeder()])

  it('appends marketplace at the end without reordering user shortcuts, and respects removal after upgrade', () => {
    const original = [shortcut('notes'), shortcut('agents'), shortcut('assistants'), shortcut('files')]
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: original }).run()
    seed()
    expect(read()).toEqual([...original, shortcut('marketplace')])

    dbh.db.update(preferenceTable).set({ value: original }).where(scope).run()
    seed()
    expect(read()).toEqual(original)
  })

  it('preserves an already pinned marketplace entry at its existing position', () => {
    const original = [shortcut('marketplace'), shortcut('notes'), shortcut('agents')]
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: original }).run()
    seed()
    expect(read()).toEqual(original)
  })

  it('leaves a missing shortcut row untouched for fresh installs and appends to an empty shortcut list', () => {
    seed()
    expect(read()).toBeUndefined()

    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value: [] }).run()
    new ExtensionsShortcutSeeder().run(dbh.db)
    expect(read()).toEqual([shortcut('marketplace')])
  })
})
