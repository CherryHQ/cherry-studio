import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { replayMigration, rootRow, setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { type InsertMessageRow, messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { messageService } from '@data/services/MessageService'

const tag = '0053_topic_head_recovery'
const migrationsPath = resolveMigrationsPath()

function row(
  topicId: string,
  id: string,
  parentId: string,
  role: 'user' | 'assistant',
  createdAt: number,
  options?: Pick<InsertMessageRow, 'data' | 'deletedAt'>
): InsertMessageRow {
  return {
    topicId,
    id,
    parentId,
    role,
    status: 'success',
    createdAt,
    updatedAt: createdAt,
    data: { parts: [{ type: 'text', text: id }] },
    ...options
  }
}

describe('topic head recovery migration on populated topics', () => {
  const dbh = setupTestDatabase({ beforeMigration: tag })

  it('repairs only invalid non-null heads and leaves topic metadata and message rows intact on upgrade and replay', () => {
    const journal = JSON.parse(readFileSync(join(migrationsPath, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ tag: string; when: number }>
    }
    const migration = journal.entries.find((entry) => entry.tag === tag)!
    const applied = dbh.sqlite.prepare('SELECT created_at FROM __drizzle_migrations WHERE created_at = ?')
    expect(applied.get(migration.when)).toBeUndefined()

    function seed(topicId: string, activeNodeId: string | null, messages: InsertMessageRow[], deletedAt?: number) {
      dbh.db
        .insert(topicTable)
        .values({
          id: topicId,
          activeNodeId,
          orderKey: topicId,
          createdAt: 20,
          updatedAt: 30,
          lastActivityAt: 40,
          deletedAt
        })
        .run()
      dbh.db
        .insert(messageTable)
        .values([rootRow(topicId), ...messages])
        .run()
    }

    function fork(topicId: string, prefix = '') {
      const id = (name: string) => prefix + name
      return [
        row(topicId, id('u1'), rootRow(topicId).id!, 'user', 50),
        row(topicId, id('a1_old'), id('u1'), 'assistant', 100),
        row(topicId, id('u2_old'), id('a1_old'), 'user', 150),
        row(topicId, id('a2_old'), id('u2_old'), 'assistant', 200),
        row(topicId, id('a1_new'), id('u1'), 'assistant', 300),
        row(topicId, id('u2_new'), id('a1_new'), 'user', 400),
        row(topicId, id('a2_new'), id('u2_new'), 'assistant', 500)
      ]
    }

    const imported = 'topic-imported-interior'
    seed(imported, 'a1', [
      row(imported, 'u1', rootRow(imported).id!, 'user', 50),
      row(imported, 'a1', 'u1', 'assistant', 100),
      row(imported, 'u2', 'a1', 'user', 150),
      row(imported, 'a2', 'u2', 'assistant', 200)
    ])
    seed('topic-old-leaf', 'old-a2_old', fork('topic-old-leaf', 'old-'))
    seed('topic-healthy-leaf', 'healthy-a2_new', fork('topic-healthy-leaf', 'healthy-'))
    seed('topic-trashed-stale', 'missing', fork('topic-trashed-stale', 'trashed-'), 999)

    const staleToBlank = 'topic-stale-to-blank-res'
    seed(staleToBlank, 'missing', [
      row(staleToBlank, 'blank-u1', rootRow(staleToBlank).id!, 'user', 50),
      row(staleToBlank, 'blank-a1', 'blank-u1', 'assistant', 100),
      row(staleToBlank, 'blank-u2', 'blank-a1', 'user', 150, { data: { parts: [] } }),
      row(staleToBlank, 'blank-a2', 'blank-u2', 'assistant', 200),
      row(staleToBlank, 'r1', 'blank-a2', 'user', 400, { data: {} }),
      row(staleToBlank, 'r2', 'blank-a2', 'user', 401, { data: { parts: [] } })
    ])

    for (const topicId of ['topic-selected-reservation', 'topic-streaming-anchor'] as const) {
      const question = `${topicId}-user`
      const anchor = `${topicId}-anchor`
      const selected = `${topicId}-r2`
      seed(topicId, topicId === 'topic-selected-reservation' ? selected : anchor, [
        row(topicId, question, rootRow(topicId).id!, 'user', 50),
        row(topicId, anchor, question, 'assistant', 100),
        row(topicId, `${topicId}-r1`, anchor, 'user', 300, { data: {} }),
        row(topicId, selected, anchor, 'user', 400, { data: { parts: [] } })
      ])
    }

    const invalidHeads = {
      'topic-invalid-missing': 'missing',
      'topic-invalid-deleted': 'topic-invalid-deleted-deleted',
      'topic-invalid-cross': 'healthy-a2_new',
      'topic-invalid-root': rootRow('topic-invalid-root').id!
    }
    for (const [topicId, invalidHead] of Object.entries(invalidHeads)) {
      const rootId = rootRow(topicId).id!
      const question = `${topicId}-user`
      seed(topicId, invalidHead, [
        row(topicId, question, rootId, 'user', 50),
        row(topicId, `${topicId}-older`, question, 'assistant', 100),
        row(topicId, `${topicId}-latest`, question, 'assistant', 200),
        row(topicId, `${topicId}-deleted`, question, 'assistant', 900, { data: {}, deletedAt: 999 })
      ])
    }
    seed('topic-invalid-empty', 'missing', [])
    seed('topic-null-empty', null, [])
    seed('topic-null-cleared', null, fork('topic-null-cleared', 'cleared-'))

    const onlyReservations = 'topic-only-reservations'
    seed(onlyReservations, 'missing', [
      row(onlyReservations, 'only-r1', rootRow(onlyReservations).id!, 'user', 100, { data: {} }),
      row(onlyReservations, 'only-r2', rootRow(onlyReservations).id!, 'user', 200, { data: { parts: [] } })
    ])

    const allTopics = () =>
      dbh.sqlite.prepare('SELECT * FROM topic ORDER BY id').all() as Array<{
        id: string
        active_node_id: string | null
      }>
    const allMessages = () => dbh.sqlite.prepare('SELECT * FROM message ORDER BY id').all()
    const totalChanges = () => Number(dbh.sqlite.prepare('SELECT total_changes()').pluck().get())
    const topicsBefore = allTopics()
    const messagesBefore = allMessages()

    dbh.sqlite.exec(`
      CREATE TEMP TABLE _test_topic_updates(topic_id TEXT NOT NULL);
      CREATE TEMP TRIGGER _test_topic_au AFTER UPDATE ON topic BEGIN
        INSERT INTO _test_topic_updates(topic_id) VALUES (NEW.id);
      END;
    `)
    const drainUpdatedTopicIds = () => {
      const ids = dbh.sqlite
        .prepare('SELECT topic_id FROM _test_topic_updates ORDER BY topic_id')
        .pluck()
        .all() as string[]
      dbh.sqlite.exec('DELETE FROM _test_topic_updates')
      return ids
    }

    applyMigrations(dbh.db, migrationsPath)

    expect(applied.get(migration.when)).toEqual({ created_at: migration.when })
    const repairs = new Map<string, string | null>([
      [staleToBlank, 'blank-a2'],
      ...Object.keys(invalidHeads).map((id): [string, string] => [id, `${id}-latest`]),
      ['topic-invalid-empty', null],
      [onlyReservations, 'only-r2']
    ])
    expect(drainUpdatedTopicIds()).toEqual([...repairs.keys()].sort())
    const topicsAfter = allTopics()
    expect(topicsAfter).toEqual(
      topicsBefore.map((topic) => (repairs.has(topic.id) ? { ...topic, active_node_id: repairs.get(topic.id) } : topic))
    )
    expect(allMessages()).toEqual(messagesBefore)
    const clearedBranch = messageService.getBranchMessages('topic-null-cleared')
    expect(clearedBranch.items).toEqual([])
    expect(clearedBranch.activeNodeId).toBeNull()
    const clearedTree = messageService.getTree('topic-null-cleared')
    expect(clearedTree.activeNodeId).toBeNull()
    expect(clearedTree.nodes.length).toBeGreaterThan(0)
    expect(allTopics()).toEqual(topicsAfter)

    applyMigrations(dbh.db, migrationsPath)
    expect(drainUpdatedTopicIds()).toEqual([])
    expect(allTopics()).toEqual(topicsAfter)
    expect(allMessages()).toEqual(messagesBefore)
    replayMigration(dbh, tag)
    expect(drainUpdatedTopicIds()).toEqual([])
    dbh.sqlite.exec('DROP TRIGGER _test_topic_au; DROP TABLE _test_topic_updates;')
    expect(allTopics()).toEqual(topicsAfter)
    expect(allMessages()).toEqual(messagesBefore)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')

    const invalidated = 'topic-old-leaf'
    dbh.db.update(topicTable).set({ activeNodeId: 'missing' }).where(eq(topicTable.id, invalidated)).run()
    const topicsWithStaleHead = allTopics()
    const changesBeforeReading = totalChanges()
    expect(messageService.getBranchMessages(invalidated).activeNodeId).toBe('old-a2_new')
    expect(messageService.getTree(invalidated).activeNodeId).toBe('old-a2_new')
    expect(messageService.getBranchMessages(imported).activeNodeId).toBe('a1')
    expect(messageService.getTree(imported).activeNodeId).toBe('a1')
    expect(allTopics()).toEqual(topicsWithStaleHead)
    expect(totalChanges()).toBe(changesBeforeReading)
  })
})

describe('topic head recovery plans on a long history', () => {
  const dbh = setupTestDatabase()

  it('uses indexed child lookups and resolves the final leaf of 20,000 messages', () => {
    const count = 20_000
    const topicId = 'topic-long-history'
    const root = rootRow(topicId)
    const finalLeaf = `m-${count - 1}`
    dbh.db.insert(topicTable).values({ id: topicId, activeNodeId: finalLeaf, orderKey: 'long' }).run()
    dbh.db.insert(messageTable).values(root).run()
    for (let start = 0; start < count; start += 500) {
      dbh.db
        .insert(messageTable)
        .values(
          Array.from({ length: 500 }, (_, offset) => {
            const i = start + offset
            return row(topicId, `m-${i}`, i === 0 ? root.id! : `m-${i - 1}`, i % 2 === 0 ? 'user' : 'assistant', i + 1)
          })
        )
        .run()
    }

    const queries: Array<{ query: string; params: unknown[] }> = []
    MockMainDbServiceUtils.setDb(
      drizzle({
        client: dbh.sqlite,
        casing: 'snake_case',
        logger: { logQuery: (query, params) => queries.push({ query, params }) }
      })
    )

    function plan(query: string, params: unknown[] = []) {
      return (dbh.sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{ detail: string }>)
        .map(({ detail }) => detail)
        .join('\n')
    }

    function recursiveStepDetails(query: string, params: unknown[] = []) {
      const rows = dbh.sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{
        id: number
        parent: number
        detail: string
      }>
      const stepIds = new Set(rows.filter(({ detail }) => detail === 'RECURSIVE STEP').map(({ id }) => id))
      return rows.filter(({ parent }) => stepIds.has(parent)).map(({ detail }) => detail)
    }

    function measureBranch(label: string, expectedHead: string) {
      queries.length = 0
      const start = performance.now()
      const branch = messageService.getBranchMessages(topicId)
      const duration = performance.now() - start
      expect(branch.activeNodeId).toBe(expectedHead)
      expect(branch.items.at(-1)?.message.id).toBe(expectedHead)
      const plans = queries.map(({ query, params }) => plan(query, params)).join('\n')
      console.info(`${label} getBranchMessages: ${duration.toFixed(2)} ms\n${plans}`)
      return {
        branch,
        plans,
        recursiveSteps: queries.flatMap(({ query, params }) => recursiveStepDetails(query, params))
      }
    }

    dbh.sqlite.prepare("UPDATE topic SET active_node_id = 'm-1' WHERE id = ?").run(topicId)
    const { branch } = measureBranch('Valid internal head', 'm-1')
    expect(branch.items.map(({ message }) => message.id)).toEqual(['m-0', 'm-1'])

    dbh.sqlite.prepare("UPDATE topic SET active_node_id = 'missing' WHERE id = ?").run(topicId)
    const { plans: recoveryPlan, recursiveSteps: recoveryRecursiveSteps } = measureBranch('Invalid head', finalLeaf)
    expect(recoveryRecursiveSteps).toContain('SEARCH m USING INDEX message_parent_id_idx (parent_id=?)')
    expect(recoveryPlan).not.toContain('message_topic_created_idx')

    const recovery = readFileSync(join(migrationsPath, `${tag}.sql`), 'utf8')
    const migrationPlan = plan(recovery)
    expect(recursiveStepDetails(recovery)).toContain('SEARCH child USING INDEX message_parent_id_idx (parent_id=?)')
    expect(migrationPlan).not.toContain('message_topic_created_idx')
    const migrationStatement = dbh.sqlite.prepare(recovery)
    const start = performance.now()
    const result = migrationStatement.run()
    console.info(`0053 recovery UPDATE: ${(performance.now() - start).toFixed(2)} ms\n${migrationPlan}`)
    expect(result.changes).toBe(1)
    expect(dbh.sqlite.prepare('SELECT active_node_id FROM topic WHERE id = ?').pluck().get(topicId)).toBe(finalLeaf)
  })
})
