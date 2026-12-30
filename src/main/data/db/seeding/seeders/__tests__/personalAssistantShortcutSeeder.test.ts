import { setupTestDatabase } from '@test-helpers/db'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { preferenceTable } from '@data/db/schemas/preference'
import { PreferenceSeeder } from '@data/db/seeding/seeders/preferenceSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'

import { PersonalAssistantShortcutSeeder } from '../personalAssistantShortcutSeeder'

const scope = and(eq(preferenceTable.scope, 'default'), eq(preferenceTable.key, 'ui.sidebar_shortcut'))

const shortcut = (providerId: string, resourceId: string, activationId?: string) => {
  const target: SidebarShortcutTarget = {
    kind: 'resource',
    locator: { providerId, resourceId },
    ...(activationId ? { activationId } : {})
  }
  return { type: 'shortcut', id: createSidebarShortcutId(target), target }
}

describe('Personal Assistant sidebar shortcut upgrade', () => {
  const dbh = setupTestDatabase()
  const read = () => dbh.db.select().from(preferenceTable).where(scope).get()?.value
  const seed = () => new SeedRunner(dbh.db).runAll([new PersonalAssistantShortcutSeeder()])
  const setOriginal = (value: unknown[]) =>
    dbh.db.insert(preferenceTable).values({ scope: 'default', key: 'ui.sidebar_shortcut', value }).run()

  it('appends once to an existing customized sidebar and honors a later unpin', () => {
    const original = [
      { ...shortcut('core.agent', 'my-agent'), fallbackLabel: 'My agent' },
      shortcut('core.app', 'notes'),
      { type: 'group', id: 'future', children: [] },
      shortcut('core.app', 'agents')
    ]
    setOriginal(original)

    seed()
    seed()
    expect(read()).toEqual([...original, shortcut('core.app', 'personal_assistant')])

    dbh.db.update(preferenceTable).set({ value: original }).where(scope).run()
    seed()
    expect(read()).toEqual(original)
  })

  it('seeds the default Personal Assistant entry on a fresh profile while keeping Work first', () => {
    new SeedRunner(dbh.db).runAll([new PersonalAssistantShortcutSeeder(), new PreferenceSeeder()])

    const stored = read() as Array<{ id: string }>
    expect(stored[0]).toMatchObject({ id: 'sidebar-shortcut:core.app:agents' })
    expect(stored.filter(({ id }) => id === 'sidebar-shortcut:core.app:personal_assistant')).toHaveLength(1)
  })

  it('keeps a pre-pinned Personal Assistant reveal at its user-chosen position', () => {
    const original = [
      shortcut('core.app', 'personal_assistant', 'reveal'),
      shortcut('core.app', 'notes'),
      shortcut('core.app', 'agents')
    ]
    setOriginal(original)

    seed()

    expect(read()).toEqual(original)
  })
})
