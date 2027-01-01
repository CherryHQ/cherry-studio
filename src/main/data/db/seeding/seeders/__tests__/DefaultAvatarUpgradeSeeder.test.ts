import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentAvatarFileRefTable, assistantAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { loadBuiltinAgentSeedDefaults } from '@data/db/seeding/builtinAgentSeedDefaults'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { agentService } from '@data/services/AgentService'
import { BUILTIN_AGENT_ROLE, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

describe('DefaultAvatarUpgradeSeeder', () => {
  const dbh = setupTestDatabase()
  const upgrades = seeders.filter((seed) => seed.name === 'defaultAvatarUpgrade')

  function legacyLibrary(emoji = '😀', avatar = '🍒') {
    dbh.db
      .insert(appStateTable)
      .values([
        { key: 'seed:cherryaiDefaultModel', value: { version: '1' }, createdAt: 10 },
        { key: 'seed:defaultAssistant', value: { version: '1' }, createdAt: 12 },
        { key: 'seedRunner:bootstrapCompleted', value: { completedAt: 13 } }
      ])
      .run()
    const assistant = dbh.db
      .insert(assistantTable)
      .values({
        name: 'Renamed',
        emoji,
        settings: DEFAULT_ASSISTANT_SETTINGS,
        createdAt: 11,
        orderKey: 'a0'
      })
      .returning()
      .get()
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
    return { assistant, agent }
  }

  it('recognizes a renamed chat default from real bootstrap journals', () => {
    const runner = new SeedRunner(dbh.db)
    runner.runAll(
      seeders.filter((seed) => ['cherryaiDefaultModel', 'defaultAssistant', 'cherryAssistant'].includes(seed.name))
    )
    expect(dbh.db.select().from(assistantTable).get()?.emoji).toBe('cherry-ip:sprout')
    expect(dbh.db.select().from(agentTable).get()?.configuration.avatar).toBe('cherry-ip:cloud')
    dbh.db.update(assistantTable).set({ name: 'Renamed', emoji: '😀' }).run()
    runner.runAll(upgrades)
    expect(dbh.db.select().from(assistantTable).get()).toMatchObject({ name: 'Renamed', emoji: 'cherry-ip:sprout' })
  })

  it('upgrades the stock toolbox only for the trusted support agent and preserves user choices', () => {
    const runner = new SeedRunner(dbh.db)
    const supportDefaults = loadBuiltinAgentSeedDefaults(BUILTIN_AGENT_ROLE.SUPPORT)
    dbh.db.transaction((tx) => {
      agentService.createBuiltinAgentTx(tx, { ...supportDefaults, builtinRole: BUILTIN_AGENT_ROLE.SUPPORT }, null)
    })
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

  it('updates only the two legacy defaults and respects later choices on restart', () => {
    const { assistant, agent } = legacyLibrary()
    const other = dbh.db
      .insert(assistantTable)
      .values({
        name: 'Cherie',
        emoji: '😀',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        createdAt: 14,
        orderKey: 'a1'
      })
      .returning()
      .get()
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
    const readChat = () => dbh.db.select().from(assistantTable).where(eq(assistantTable.id, assistant.id)).get()
    const readAgent = () => dbh.db.select().from(agentTable).where(eq(agentTable.id, agent.id)).get()
    expect(readChat()).toEqual({ ...assistant, emoji: 'cherry-ip:sprout', updatedAt: expect.any(Number) })
    expect(readAgent()).toEqual({
      ...agent,
      configuration: { ...agent.configuration, avatar: 'cherry-ip:cloud' },
      updatedAt: expect.any(Number)
    })
    expect(dbh.db.select().from(assistantTable).where(eq(assistantTable.id, other.id)).get()).toEqual(other)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, ordinary.id)).get()).toEqual(ordinary)

    dbh.db.update(assistantTable).set({ emoji: '😀' }).where(eq(assistantTable.id, assistant.id)).run()
    dbh.db.update(agentTable).set({ configuration: agent.configuration }).where(eq(agentTable.id, agent.id)).run()
    runner.runAll(upgrades)
    expect(readChat()?.emoji).toBe('😀')
    expect(readAgent()?.configuration.avatar).toBe('🍒')
  })

  it.each(['custom', 'uploaded', 'deleted'])('preserves %s avatars', (kind) => {
    const { assistant, agent } = kind === 'custom' ? legacyLibrary('🌻', 'cherry-ip:whale:cobalt') : legacyLibrary()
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
      dbh.db.insert(assistantAvatarFileRefTable).values({ sourceId: assistant.id, fileEntryId: file.id }).run()
      dbh.db.insert(agentAvatarFileRefTable).values({ sourceId: agent.id, fileEntryId: file.id }).run()
    }
    if (kind === 'deleted') {
      dbh.db.update(assistantTable).set({ deletedAt: 15 }).run()
      dbh.db.update(agentTable).set({ deletedAt: 15 }).run()
    }
    new SeedRunner(dbh.db).runAll(upgrades)
    expect(dbh.db.select().from(assistantTable).get()?.emoji).toBe(assistant.emoji)
    expect(dbh.db.select().from(agentTable).get()?.configuration).toEqual(agent.configuration)
  })
})
