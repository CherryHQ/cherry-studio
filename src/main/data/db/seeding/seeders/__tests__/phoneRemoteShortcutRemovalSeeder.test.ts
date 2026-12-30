import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { PhoneRemoteShortcutRemovalSeeder } from '@data/db/seeding/seeders/phoneRemoteShortcutRemovalSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

describe('phone remote shortcut removal', () => {
  const dbh = setupTestDatabase()
  const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
  const shortcut = (id: string) => {
    const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId: 'core.app', resourceId: id } }
    return { type: 'shortcut', id: createSidebarShortcutId(target), target }
  }
  const read = () => dbh.db.select().from(preferenceTable).where(scope).get()?.value
  const store = (value: unknown[]) =>
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value }).run()
  const seed = () => new SeedRunner(dbh.db).runAll([new PhoneRemoteShortcutRemovalSeeder()])

  it('removes the appended shortcut without reordering the rest, and keeps a later re-pin', () => {
    store([shortcut('notes'), shortcut('phone_remote'), { type: 'group', id: 'future' }, shortcut('files')])
    seed()
    expect(read()).toEqual([shortcut('notes'), { type: 'group', id: 'future' }, shortcut('files')])

    const repinned = [shortcut('notes'), shortcut('phone_remote')]
    dbh.db.update(preferenceTable).set({ value: repinned }).where(scope).run()
    seed()
    expect(read()).toEqual(repinned)
  })

  it('leaves a missing preference row to the new-install default', () => {
    seed()
    expect(read()).toBeUndefined()
  })
})
