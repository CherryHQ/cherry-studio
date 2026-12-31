import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'

describe('DefaultAvatarUpgradeSeeder', () => {
  const dbh = setupTestDatabase()
  const upgrades = seeders.filter((seed) => seed.name === 'defaultAvatarUpgrade')

  function legacyLibrary(avatar = '🍒') {
    const agent = dbh.db
      .insert(agentTable)
      .values({
        name: 'My Agent',
        type: 'pi-durable',
        instructions: 'Keep',
        configuration: { builtin_role: 'assistant', avatar, permission_mode: 'auto' },
        orderKey: 'a0'
      })
      .returning()
      .get()
    return { agent }
  }

  it('seeds built-in cherryAssistant with Cherry IP avatar', () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll(seeders.filter((seed) => ['cherryaiDefaultModel', 'cherryAssistant'].includes(seed.name)))
    expect(dbh.db.select().from(agentTable).get()?.configuration.avatar).toBe('cherry-ip:sprout')
  })

  it('upgrades the stock toolbox only for the trusted support agent and preserves user choices', () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll(seeders.filter((seed) => seed.name === 'cherrySupport'))
    const supportId = eq(agentTable.id, CHERRY_SUPPORT_AGENT_ID)
    const read = () => dbh.db.select().from(agentTable).where(supportId).get()!
    const support = read()
    expect(support.configuration.avatar).toBe('cherry-ip:visor:cobalt')
    const stock = { ...support.configuration, avatar: '🧰' }
    dbh.db.update(agentTable).set({ configuration: stock }).where(supportId).run()
    const copy = dbh.db
      .insert(agentTable)
      .values({ ...support, id: 'copy', orderKey: 'a9', configuration: stock })
      .returning()
      .get()
    runner.runAll(upgrades)
    expect(read().configuration).toEqual(support.configuration)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, copy.id)).get()).toEqual(copy)
    dbh.db.update(agentTable).set({ configuration: stock }).where(supportId).run()
    runner.runAll(upgrades)
    expect(read().configuration.avatar).toBe('🧰')
  })

  it('updates only the legacy built-in assistant agent and respects later choices on restart', () => {
    const { agent } = legacyLibrary()
    const ordinary = dbh.db
      .insert(agentTable)
      .values({
        name: 'Cherry Assistant',
        type: 'pi-durable',
        instructions: '',
        configuration: { avatar: '🍒' },
        orderKey: 'a1'
      })
      .returning()
      .get()
    const runner = new SeedRunner(dbh.db)
    runner.runAll(upgrades)
    const readAgent = () => dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id)).get()
    expect(readAgent()).toEqual({
      ...agent,
      configuration: { ...agent.configuration, avatar: 'cherry-ip:sprout' },
      updatedAt: expect.any(Number)
    })
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, ordinary.id)).get()).toEqual(ordinary)

    dbh.db.update(agentTable).set({ configuration: agent.configuration }).where(eq(agentTable.id, agent.id)).run()
    runner.runAll(upgrades)
    expect(readAgent()?.configuration.avatar).toBe('🍒')
  })

  it.each(['custom', 'uploaded', 'deleted'])('preserves %s avatars', (kind) => {
    const { agent } = kind === 'custom' ? legacyLibrary('cherry-ip:whale:cobalt') : legacyLibrary()
    if (kind === 'uploaded') {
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
      dbh.db.insert(agentAvatarFileRefTable).values({ sourceId: agent.id, fileEntryId: file.id }).run()
    }
    if (kind === 'deleted') {
      dbh.db.update(agentTable).set({ deletedAt: 15 }).run()
    }
    new SeedRunner(dbh.db).runAll(upgrades)
    expect(dbh.db.select().from(agentTable).get()?.configuration).toEqual(agent.configuration)
  })
})
