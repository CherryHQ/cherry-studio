import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { PhoneRemoteShortcutSeeder } from '@data/db/seeding/seeders/phoneRemoteShortcutSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

describe('phone remote shortcut upgrade', () => {
  const dbh = setupTestDatabase()
  const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))
  const shortcut = (id: string) => {
    const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId: 'core.app', resourceId: id } }
    return { type: 'shortcut', id: createSidebarShortcutId(target), target }
  }
  const read = () => dbh.db.select().from(preferenceTable).where(scope).get()?.value
  const store = (value: unknown[]) =>
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value }).run()
  const seed = () => new SeedRunner(dbh.db).runAll([new PhoneRemoteShortcutSeeder()])

  it('appends after user shortcuts without reordering them, and keeps it unpinned after removal', () => {
    const original = [shortcut('notes'), shortcut('agents'), { type: 'group', id: 'future' }, shortcut('files')]
    store(original)
    seed()
    expect(read()).toEqual([...original, shortcut('phone_remote')])

    dbh.db.update(preferenceTable).set({ value: original }).where(scope).run()
    seed()
    expect(read()).toEqual(original)
  })

  it('keeps an already pinned entry at its existing position', () => {
    const original = [shortcut('phone_remote'), shortcut('notes')]
    store(original)
    seed()
    expect(read()).toEqual(original)
  })

  it('leaves a missing preference row to the new-install default', () => {
    seed()
    expect(read()).toBeUndefined()
  })
})
