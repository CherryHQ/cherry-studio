import { randomUUID } from 'node:crypto'

import {
  type AgentSessionMessageFixture,
  insertAgentSessionMessages,
  setupTestDatabase,
  seedSessionRoot
} from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { getRetiredAgentSessionMigration } from '@data/services/retiredAgentRuntimeMigration'

import { AgentSessionContextSeeder } from '../AgentSessionContextSeeder'
import { RetiredAgentRuntimeSeeder } from '../RetiredAgentRuntimeSeeder'

const upgradeSeeders = seeders.filter(({ name }) => name === 'retiredAgentRuntime' || name === 'agentSessionContext')

describe('AgentSessionContextSeeder', () => {
  const dbh = setupTestDatabase()
  const seeder = new AgentSessionContextSeeder()

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/work', type: 'user', orderKey: 'a0' })
      .run()
  })
  afterEach(() => vi.restoreAllMocks())

  function session(type: string | null = 'pi') {
    const id = randomUUID()
    if (type) {
      dbh.db.insert(agentTable).values({ id, type, name: type, instructions: '', orderKey: 'a0' }).run()
    }
    dbh.db
      .insert(agentSessionTable)
      .values({ id, agentId: type ? id : null, workspaceId: 'workspace', name: 'History', orderKey: 'a0' })
      .run()
    return id
  }

  function message(sessionId: string, values: Partial<AgentSessionMessageFixture> = {}) {
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, sessionId),
      id: randomUUID(),
      sessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Preserved history' }] },
      ...values
    })
  }

  function journal() {
    return dbh.db
      .select()
      .from(appStateTable)
      .where(eq(appStateTable.key, `seed:${seeder.name}`))
      .get()
  }

  it('leaves a fresh installation without empty contexts', () => {
    new SeedRunner(dbh.db).runAll(upgradeSeeders)
    expect(dbh.db.select().from(agentSessionContextTable).all()).toEqual([])
    expect(journal()?.value).toEqual({ version: seeder.version })
  })

  it('records the planned Pi identity for pending DSH conversion before DbService is ready, preserving messages', () => {
    const id = session('dsh')
    message(id, {
      data: { parts: [{ type: 'text', text: 'Legacy DSH prompt' }] }
    })
    message(id, { status: 'pending', deliveryStatus: 'accepted' })
    const before = dbh.db.select().from(agentSessionMessageTable).all()
    vi.spyOn(application.get('DbService'), 'getDb').mockImplementation(() => {
      throw new Error('Database is not initialized')
    })
    vi.mocked(application.getPath).mockImplementation(() => {
      throw new Error('Seeding must not access native files')
    })

    new SeedRunner(dbh.db).runAll(upgradeSeeders)

    const migration = getRetiredAgentSessionMigration(dbh.db, id)!
    expect(migration).toBeDefined()
    expect(dbh.db.select().from(agentSessionContextTable).all()).toMatchObject([
      { sessionId: id, runtimeKind: 'pi', nativeThreadId: migration.resumeToken, status: 'reclaimable' }
    ])
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual(before)
    expect(journal()?.value).toEqual({ version: seeder.version })
  })

  it('preserves existing retired identities when replayed without duplication', () => {
    const id = session('dsh')
    message(id)
    new SeedRunner(dbh.db).runAll(upgradeSeeders)
    const before = dbh.db.select().from(agentSessionContextTable).all()

    new SeedRunner(dbh.db).runAll(upgradeSeeders)
    seeder.run(dbh.db)

    expect(dbh.db.select().from(agentSessionContextTable).all()).toEqual(before)
    expect(journal()?.value).toEqual({ version: seeder.version })
  })

  it('rolls back the whole backfill on failure and leaves it retryable without a success journal', () => {
    const id = session('dsh')
    message(id)
    new SeedRunner(dbh.db).runAll([new RetiredAgentRuntimeSeeder()])
    const migration = getRetiredAgentSessionMigration(dbh.db, id)!
    dbh.sqlite.exec(`CREATE TRIGGER reject_context BEFORE INSERT ON agent_session_context
      WHEN NEW.native_thread_id = '${migration.resumeToken}' BEGIN SELECT RAISE(ABORT, 'context write failed'); END`)
    try {
      expect(() => new SeedRunner(dbh.db).runAll(upgradeSeeders)).toThrow('context write failed')
      expect(dbh.db.select().from(agentSessionContextTable).all()).toEqual([])
      expect(journal()).toBeUndefined()
    } finally {
      dbh.sqlite.exec('DROP TRIGGER reject_context')
    }

    new SeedRunner(dbh.db).runAll(upgradeSeeders)
    expect(dbh.db.select().from(agentSessionContextTable).all()).toHaveLength(1)
    expect(journal()?.value).toEqual({ version: seeder.version })
  })

  it('does not assume other harnesses or orphaned histories have Pi identities', () => {
    for (const type of ['claude-code', 'codex', null]) {
      message(session(type))
    }
    const before = dbh.db.select().from(agentSessionMessageTable).all()
    seeder.run(dbh.db)
    expect(dbh.db.select().from(agentSessionContextTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual(before)
  })
})
