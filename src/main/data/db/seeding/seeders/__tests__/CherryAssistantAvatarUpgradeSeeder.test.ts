import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

const SPROUT = 'cherry-ip:sprout'
const CLOUD = 'cherry-ip:cloud'

describe('CherryAssistantAvatarUpgradeSeeder', () => {
  const dbh = setupTestDatabase()

  /** Start the app: the seeders that create or restyle Cherry Assistant, in their registered order. */
  function start() {
    new SeedRunner(dbh.db).runAll(
      seeders.filter((seed) =>
        ['cherryAssistant', 'defaultAvatarUpgrade', 'cherryAssistantAvatarUpgrade'].includes(seed.name)
      )
    )
  }

  /** A library last opened by a release that already had Cherry Assistant, and maybe the red sprout. */
  function existingLibrary({ hadSprout = true } = {}) {
    dbh.db
      .insert(appStateTable)
      .values([
        { key: 'seed:cherryAssistant', value: { version: '2' } },
        ...(hadSprout ? [{ key: 'seed:defaultAvatarUpgrade', value: { version: '1' } }] : [])
      ])
      .run()
  }

  let nextOrder = 0
  function insertAgent(
    configuration: Record<string, unknown>,
    row: Partial<typeof agentTable.$inferInsert> = {}
  ): typeof agentTable.$inferSelect {
    return dbh.db
      .insert(agentTable)
      .values({
        name: 'Renamed Assistant',
        type: 'pi-durable',
        instructions: 'My instructions',
        configuration,
        orderKey: `a${nextOrder++}`,
        ...row
      })
      .returning()
      .get()
  }

  const read = (id: string) => dbh.db.select().from(agentTable).where(eq(agentTable.id, id)).get()!
  const avatarOf = (id: string) => read(id).configuration.avatar

  it('gives a new profile the new avatar and keeps it on restart', () => {
    start()
    const [assistant] = dbh.db.select().from(agentTable).all()
    expect(assistant.configuration).toMatchObject({ builtin_role: 'assistant', avatar: CLOUD })

    start()
    expect(dbh.db.select().from(agentTable).all()).toEqual([assistant])
  })

  it('replaces only the avatar of untouched Assistants, archived ones included', () => {
    existingLibrary()
    const configuration = {
      builtin_role: 'assistant',
      avatar: SPROUT,
      permission_mode: 'default',
      env_vars: { A: '1' }
    }
    const active = insertAgent(configuration)
    const archived = insertAgent(configuration, { deletedAt: 15 })

    start()

    for (const before of [active, archived]) {
      expect(read(before.id)).toEqual({
        ...before,
        configuration: { ...configuration, avatar: CLOUD },
        updatedAt: expect.any(Number)
      })
    }
  })

  it('takes a profile that still has the cherry emoji straight to the new avatar', () => {
    existingLibrary({ hadSprout: false })
    const { id } = insertAgent({ builtin_role: 'assistant', avatar: '🍒' })

    start()

    expect(avatarOf(id)).toBe(CLOUD)
  })

  it.each([
    ['another emoji', '🌻'],
    ['the cherry emoji, chosen after it stopped being the default', '🍒'],
    ['another Cherry avatar', 'cherry-ip:whale'],
    ['the sprout in another color', 'cherry-ip:sprout:cobalt'],
    ['no avatar', undefined]
  ])('leaves an Assistant with %s alone', (_name, avatar) => {
    existingLibrary()
    const before = insertAgent({ builtin_role: 'assistant', ...(avatar && { avatar }) })

    start()

    expect(read(before.id)).toEqual(before)
  })

  it.each([
    ['active', null],
    ['archived', 15]
  ])('leaves an uploaded image on an %s Assistant alone', (_name, deletedAt) => {
    existingLibrary()
    const before = insertAgent({ builtin_role: 'assistant', avatar: SPROUT }, { deletedAt })
    const file = dbh.db
      .insert(fileEntryTable)
      .values({
        name: 'image',
        ext: 'webp',
        size: 3,
        origin: 'internal',
        cleanupPolicy: 'delete_when_unreferenced',
        createdAt: 1
      })
      .returning()
      .get()
    dbh.db.insert(agentAvatarFileRefTable).values({ sourceId: before.id, fileEntryId: file.id }).run()

    start()

    expect(read(before.id)).toEqual(before)
  })

  it('leaves the sprout on Support, on other Agents and on the Chat assistant', () => {
    existingLibrary()
    const support = insertAgent({ builtin_role: 'support', avatar: SPROUT }, { id: CHERRY_SUPPORT_AGENT_ID })
    const ordinary = insertAgent({ avatar: SPROUT }, { name: 'Cherry Assistant' })
    const chat = dbh.db
      .insert(assistantTable)
      .values({ name: 'Cherry Assistant', emoji: SPROUT, settings: DEFAULT_ASSISTANT_SETTINGS, orderKey: 'a0' })
      .returning()
      .get()

    start()

    expect(read(support.id)).toEqual(support)
    expect(read(ordinary.id)).toEqual(ordinary)
    expect(dbh.db.select().from(assistantTable).get()).toEqual(chat)
  })

  it('keeps a sprout chosen after the upgrade on every later start', () => {
    existingLibrary()
    const { id, configuration } = insertAgent({ builtin_role: 'assistant', avatar: SPROUT })
    start()
    expect(avatarOf(id)).toBe(CLOUD)

    dbh.db.update(agentTable).set({ configuration }).where(eq(agentTable.id, id)).run()
    start()

    expect(avatarOf(id)).toBe(SPROUT)
  })
})
