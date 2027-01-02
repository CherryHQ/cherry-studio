import '@data/services/AgentSessionMessageService'
import { setupTestDatabase } from '@test-helpers/db'
import { eq, sql } from 'drizzle-orm'
import { app } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { loadBuiltinAgentSeedDefaults } from '@data/db/seeding/builtinAgentSeedDefaults'
import { CherryAiDefaultModelSeeder } from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { CherryAssistantSeeder } from '@data/db/seeding/seeders/cherryAssistantSeeder'
import { CherrySupportSeeder } from '@data/db/seeding/seeders/cherrySupportSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import type { ISeeder } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_ROLE, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'

function builtinAgents(db: ReturnType<typeof setupTestDatabase>['db'], role: string) {
  return db
    .select()
    .from(agentTable)
    .where(sql`json_extract(${agentTable.configuration}, '$.builtin_role') = ${role}`)
    .all()
}

function nextReleaseSupportSeeder(): ISeeder {
  return Object.defineProperty(new CherrySupportSeeder(), 'version', { value: '4' })
}

describe('CherrySupportSeeder', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    vi.mocked(app.getPreferredSystemLanguages).mockReturnValue(['en-US'])
  })

  function seedExistingSupport(options: { name?: string; model?: string | null } = {}) {
    const defaults = loadBuiltinAgentSeedDefaults(BUILTIN_AGENT_ROLE.SUPPORT)
    return dbh.db.transaction((tx) => {
      const { agent } = agentService.createBuiltinAgentTx(
        tx,
        {
          ...defaults,
          name: options.name ?? defaults.name,
          builtinRole: BUILTIN_AGENT_ROLE.SUPPORT
        },
        options.model ?? null
      )
      agentSessionService.createTx(tx, 'support-session', {
        agentId: agent.id,
        name: 'Existing support thread',
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      })
      return { agent }
    })
  }

  it('leaves a fresh library with only Cherry Assistant and never creates Cherry Support', () => {
    new SeedRunner(dbh.db).runAll([new CherryAssistantSeeder(), new CherrySupportSeeder()])
    new SeedRunner(dbh.db).runAll([nextReleaseSupportSeeder()])

    const assistants = builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.ASSISTANT)
    expect(assistants).toHaveLength(1)
    expect(assistants[0].configuration.avatar).toBe('cherry-ip:cloud')
    expect(builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)).toHaveLength(0)
    const sessions = dbh.db.select().from(agentSessionTable).all()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].agentId).toBe(assistants[0].id)
  })

  it('keeps both Agents, sessions, names, models, and settings unchanged on upgrade', () => {
    new SeedRunner(dbh.db).runAll([new CherryAiDefaultModelSeeder(), new CherryAssistantSeeder()])
    const { agent: support } = seedExistingSupport({ name: 'My Support', model: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })
    dbh.db
      .update(agentTable)
      .set({ configuration: { ...support.configuration, permission_mode: 'default' } })
      .where(eq(agentTable.id, support.id))
      .run()
    const beforeAgents = dbh.db.select().from(agentTable).all()
    const beforeSessions = dbh.db.select().from(agentSessionTable).all()

    new SeedRunner(dbh.db).runAll([new CherrySupportSeeder()])
    new SeedRunner(dbh.db).runAll([nextReleaseSupportSeeder()])

    expect(dbh.db.select().from(agentTable).all()).toEqual(beforeAgents)
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual(beforeSessions)
  })

  it('does not add Cherry Support to an upgraded library that has none', () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'custom-agent',
        type: 'claude-code',
        name: 'Custom Agent',
        instructions: 'Keep me',
        model: null,
        orderKey: 'a0'
      })
      .run()
    const before = dbh.db.select().from(agentTable).all()

    new SeedRunner(dbh.db).runAll([new CherrySupportSeeder()])
    new SeedRunner(dbh.db).runAll([nextReleaseSupportSeeder()])

    expect(dbh.db.select().from(agentTable).all()).toEqual(before)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
  })

  it('updates the previous stock Chinese name without replacing a custom name', () => {
    seedExistingSupport({ name: 'Cherry 支持' })

    new CherrySupportSeeder().run(dbh.db)
    expect(builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)[0].name).toBe('产品反馈')

    dbh.db.update(agentTable).set({ name: '我的反馈助手' }).where(eq(agentTable.id, CHERRY_SUPPORT_AGENT_ID)).run()
    new CherrySupportSeeder().run(dbh.db)

    expect(builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)[0].name).toBe('我的反馈助手')
  })

  it.each([
    { state: 'active', deletedAt: null },
    { state: 'archived', deletedAt: Date.UTC(2026, 0, 1) }
  ])('claims an $state reserved ID in place without replacing data or creating another session', ({ deletedAt }) => {
    dbh.db
      .insert(agentTable)
      .values({
        id: CHERRY_SUPPORT_AGENT_ID,
        type: 'claude-code',
        name: 'My Reserved Agent',
        instructions: 'Keep these instructions',
        model: null,
        orderKey: 'a0',
        deletedAt,
        configuration: { avatar: 'U', heartbeat_interval: 7 }
      })
      .run()

    new CherrySupportSeeder().run(dbh.db)

    const [support] = builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)
    expect(support).toMatchObject({
      id: CHERRY_SUPPORT_AGENT_ID,
      name: 'My Reserved Agent',
      instructions: 'Keep these instructions',
      deletedAt,
      configuration: { avatar: 'U', heartbeat_interval: 7, builtin_role: 'support' }
    })
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
  })

  it('clears a legacy forged Support marker without inserting an official Support row', () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'ordinary-agent',
        type: 'claude-code',
        name: 'My Agent',
        instructions: 'Keep my instructions',
        model: null,
        orderKey: 'a0',
        configuration: { builtin_role: 'support', avatar: 'U', heartbeat_interval: 7 }
      })
      .run()

    new CherrySupportSeeder().run(dbh.db)

    const [ordinary] = dbh.db.select().from(agentTable).where(eq(agentTable.id, 'ordinary-agent')).all()
    expect(ordinary).toMatchObject({ name: 'My Agent', instructions: 'Keep my instructions' })
    expect(ordinary.configuration).toEqual({ avatar: 'U', heartbeat_interval: 7 })
    expect(builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)).toHaveLength(0)
  })

  describe('after Cherry Support is removed', () => {
    const removals: Array<[string, (agentId: string) => void]> = [
      [
        'archived',
        (id) => dbh.db.transaction((tx) => agentService.deleteAgentStateTx(tx, id, { deleteSessions: true }))
      ],
      [
        'purged from the Recycle Bin after its retention period',
        (id) =>
          dbh.db.transaction((tx) => {
            agentService.deleteAgentStateTx(tx, id, { deleteSessions: true })
            agentService.purgeExpiredTx(tx, Date.now() + 1, 10)
          })
      ],
      [
        'permanently deleted',
        (id) =>
          dbh.db.transaction((tx) =>
            agentService.deleteAgentStateTx(tx, id, { permanent: true, targetState: 'active', deleteSessions: true })
          )
      ]
    ]

    it.each(removals)('never returns on restart or upgrade once it was %s', (_name, remove) => {
      const { agent } = seedExistingSupport()
      remove(agent.id)
      const remaining = builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)

      new SeedRunner(dbh.db).runAll([new CherrySupportSeeder()])
      new SeedRunner(dbh.db).runAll([nextReleaseSupportSeeder()])

      expect(builtinAgents(dbh.db, BUILTIN_AGENT_ROLE.SUPPORT)).toEqual(remaining)
      expect(remaining.filter((row) => row.deletedAt === null)).toHaveLength(0)
    })
  })
})
