import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

import { truncateAll } from '../internal/truncate'
import { seedSessionRoot } from '../messageTree'
import { setupTestDatabase } from '../testDatabase'

describe('setupTestDatabase — basic lifecycle and schema', () => {
  const dbh = setupTestDatabase()

  it('PRAGMA foreign_keys is ON after init', () => {
    const result = dbh.sqlite.pragma('foreign_keys', { simple: true })
    expect(Number(result)).toBe(1)
  })

  it('PRAGMA integrity_check returns ok', () => {
    const result = dbh.sqlite.pragma('integrity_check', { simple: true })
    expect(result).toBe('ok')
  })

  it('agent_session table exists and is empty', async () => {
    const rows = await dbh.db.select().from(agentSessionTable)
    expect(rows).toEqual([])
  })

  it('__drizzle_migrations journal table is preserved across init', () => {
    const result = dbh.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='__drizzle_migrations'").all()
    expect(result).toHaveLength(1)
  })

  it('FTS5 virtual table agent_session_message_fts is created by CUSTOM_SQL_STATEMENTS', () => {
    const result = dbh.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='agent_session_message_fts'").all()
    expect(result).toHaveLength(1)
  })
})

describe.each([false, true])('setupTestDatabase — data isolation with WAL=%s', (wal) => {
  const dbh = setupTestDatabase({ wal })

  it('writes an agent session using the requested journal mode', async () => {
    expect(dbh.sqlite.pragma('journal_mode', { simple: true })).toBe(wal ? 'wal' : 'delete')
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-iso', type: 'user', name: 'ws', path: '/tmp/ws-iso', orderKey: 'a0' })
      .run()
    await dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-iso-a', workspaceId: 'ws-iso', name: 'A', orderKey: 'a0', createdAt: 1, updatedAt: 1 })
    const rows = await dbh.db.select().from(agentSessionTable)
    expect(rows).toHaveLength(1)
  })

  it('test B starts clean — previous test data is truncated', async () => {
    const rows = await dbh.db.select().from(agentSessionTable)
    expect(rows).toEqual([])
  })

  it('__drizzle_migrations journal remains populated between tests (not truncated)', () => {
    const result = dbh.sqlite.prepare('SELECT COUNT(*) AS cnt FROM __drizzle_migrations').get() as { cnt: number }
    expect(result.cnt).toBeGreaterThan(0)
  })
})

describe('setupTestDatabase — transaction', () => {
  const dbh = setupTestDatabase()

  it('data inserted inside a transaction is visible after commit', async () => {
    dbh.db.transaction((tx) => {
      tx.insert(agentWorkspaceTable)
        .values({ id: 'ws-tx', type: 'user', name: 'ws', path: '/tmp/ws-tx', orderKey: 'a0' })
        .run()
      tx.insert(agentSessionTable)
        .values({ id: 'session-tx', workspaceId: 'ws-tx', name: 'TX', orderKey: 'a0', createdAt: 1, updatedAt: 1 })
        .run()
    })
    const rows = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'session-tx'))
    expect(rows).toHaveLength(1)
  })

  it('FK enforcement stays ON after a transaction', () => {
    dbh.db.transaction((tx) => {
      tx.insert(agentWorkspaceTable)
        .values({ id: 'ws-fk', type: 'user', name: 'ws', path: '/tmp/ws-fk', orderKey: 'a0' })
        .run()
      tx.insert(agentSessionTable)
        .values({ id: 'session-fk', workspaceId: 'ws-fk', name: 'FK', orderKey: 'a0', createdAt: 1, updatedAt: 1 })
        .run()
    })
    const result = dbh.sqlite.pragma('foreign_keys', { simple: true })
    expect(Number(result)).toBe(1)
  })
})

describe('setupTestDatabase — FTS5 triggers and truncate cascade', () => {
  const dbh = setupTestDatabase()

  async function seedSession(id: string) {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: `ws-${id}`, type: 'user', name: 'ws', path: `/tmp/ws-${id}`, orderKey: 'a0' })
      .run()
    await dbh.db
      .insert(agentSessionTable)
      .values({ id, workspaceId: `ws-${id}`, name: id, orderKey: 'a0', createdAt: 1, updatedAt: 1 })
  }

  it('INSERT INTO agent_session_message populates agent_session_message_fts via AFTER INSERT trigger', async () => {
    await seedSession('session-fts-1')
    const rootId = seedSessionRoot(dbh.db, 'session-fts-1')
    await dbh.db.insert(agentSessionMessageTable).values({
      id: 'msg-fts-1',
      parentId: rootId,
      sessionId: 'session-fts-1',
      role: 'user',
      data: {},
      searchableText: 'hello world',
      status: 'success',
      siblingsGroupId: 0,
      createdAt: 1,
      updatedAt: 1
    })

    const result = dbh.sqlite
      .prepare('SELECT rowid FROM agent_session_message_fts WHERE agent_session_message_fts MATCH ?')
      .all('hello')
    expect(result.length).toBeGreaterThan(0)
  })

  it('truncateAll clears agent_session_message_fts via the AFTER DELETE trigger cascade', async () => {
    await seedSession('session-fts-2')
    const rootId = seedSessionRoot(dbh.db, 'session-fts-2')
    await dbh.db.insert(agentSessionMessageTable).values({
      id: 'msg-fts-2',
      parentId: rootId,
      sessionId: 'session-fts-2',
      role: 'user',
      data: {},
      searchableText: 'goodbye',
      status: 'success',
      siblingsGroupId: 0,
      createdAt: 1,
      updatedAt: 1
    })
    truncateAll(dbh.db, dbh.sqlite)
    const count = dbh.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_session_message_fts').get() as { n: number }
    expect(count.n).toBe(0)
  })

  it('truncateAll does not throw when message has empty searchableText', async () => {
    await seedSession('session-null-fts')
    const rootId = seedSessionRoot(dbh.db, 'session-null-fts')
    await dbh.db.insert(agentSessionMessageTable).values({
      id: 'msg-null-fts',
      parentId: rootId,
      sessionId: 'session-null-fts',
      role: 'user',
      data: {},
      status: 'success',
      siblingsGroupId: 0,
      createdAt: 1,
      updatedAt: 1
    })
    expect(() => truncateAll(dbh.db, dbh.sqlite)).not.toThrow()
  })
})

describe('setupTestDatabase — production code routing via MockMainDbService', () => {
  const dbh = setupTestDatabase()

  it('application.get("DbService").getDb() returns the same DB instance', async () => {
    const fromApp = application.get('DbService').getDb()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-routing', type: 'user', name: 'ws', path: '/tmp/ws-routing', orderKey: 'a0' })
      .run()
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-routing',
      workspaceId: 'ws-routing',
      name: 'Routing',
      orderKey: 'a0',
      createdAt: 1,
      updatedAt: 1
    })

    const rows = await fromApp.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'session-routing'))
    expect(rows).toHaveLength(1)
  })
})
