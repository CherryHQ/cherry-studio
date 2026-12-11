import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { archiveHandlers } from '@data/api/handlers/archives'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { paintingTable } from '@data/db/schemas/painting'
import { topicTable } from '@data/db/schemas/topic'
import { listArchives } from '@data/services/archive'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

const dbh = setupTestDatabase()

function seedArchive() {
  dbh.db
    .insert(assistantTable)
    .values({
      id: 'legacy-assistant',
      name: 'Assistant',
      emoji: '',
      settings: DEFAULT_ASSISTANT_SETTINGS,
      orderKey: 'a0',
      deletedAt: 200
    })
    .run()
  dbh.db
    .insert(topicTable)
    .values([
      { id: 'legacy-topic', name: 'Topic', orderKey: 'a0', deletedAt: 600 },
      { id: 'active', name: 'Active topic', orderKey: 'a1' }
    ])
    .run()
  dbh.db
    .insert(agentTable)
    .values({ id: 'same', name: 'Agent', type: 'claude-code', instructions: '', orderKey: 'a0', deletedAt: 400 })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace', name: 'Workspace', path: '/archive-test', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'same', name: 'Session', workspaceId: 'workspace', orderKey: 'a0', deletedAt: 500 })
    .run()
  dbh.db
    .insert(paintingTable)
    .values({ id: 'same', prompt: 'Painting', providerId: 'test', orderKey: 'a0', deletedAt: 300 })
    .run()
  dbh.db
    .insert(fileEntryTable)
    .values([
      { id: 'same', name: 'File', ext: 'txt', origin: 'internal', size: 1, deletedAt: 100 },
      { id: 'external', name: 'External', origin: 'external', externalPath: '/archive-test/external' }
    ])
    .run()
}

describe('archive list', () => {
  it('pages across all six domains without including active content or background sessions', () => {
    seedArchive()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'heartbeat',
        type: 'background',
        name: 'Heartbeat',
        workspaceId: 'workspace',
        orderKey: 'a1',
        deletedAt: 550
      })
      .run()
    const first = listArchives({ limit: 2 })
    const second = listArchives({ limit: 2, cursor: first.nextCursor })
    const third = listArchives({ limit: 2, cursor: second.nextCursor })
    expect([...first.items, ...second.items, ...third.items].map(({ id, name }) => [id, name])).toEqual([
      ['topics:legacy-topic', 'Topic'],
      ['sessions:same', 'Session'],
      ['agents:same', 'Agent'],
      ['paintings:same', 'Painting'],
      ['assistants:legacy-assistant', 'Assistant'],
      ['files:same', 'File.txt']
    ])
    expect(third.nextCursor).toBeUndefined()
  })

  it('does not skip same-time entries when the cursor row is restored between pages', () => {
    seedArchive()
    dbh.db.update(topicTable).set({ deletedAt: 400 }).where(eq(topicTable.id, 'legacy-topic')).run()
    dbh.db.update(agentSessionTable).set({ deletedAt: 400 }).run()
    const first = listArchives({ limit: 1 })
    expect(first.items[0].id).toBe('agents:same')
    dbh.db.update(agentTable).set({ deletedAt: null }).run()
    const second = listArchives({ limit: 2, cursor: first.nextCursor })
    expect(second.items.map(({ id }) => id)).toEqual(['sessions:same', 'topics:legacy-topic'])
  })

  it('rejects invalid page limits before querying', async () => {
    await expect(archiveHandlers['/archives'].GET({ query: { limit: 0 } })).rejects.toThrow()
    await expect(archiveHandlers['/archives'].GET({ query: { limit: 201 } })).rejects.toThrow()
  })

  it('attributes archived sessions and topics to their owner and filters by domain', () => {
    seedArchive()
    dbh.db.update(topicTable).set({ assistantId: 'legacy-assistant' }).where(eq(topicTable.id, 'legacy-topic')).run()
    dbh.db.update(agentSessionTable).set({ agentId: 'same' }).where(eq(agentSessionTable.id, 'same')).run()

    const byId = new Map(listArchives({ limit: 10 }).items.map((entry) => [entry.id, entry]))
    expect(byId.get('sessions:same')).toMatchObject({ parentName: 'Agent' })
    expect(byId.get('topics:legacy-topic')).toMatchObject({ parentName: 'Assistant' })
    expect(byId.get('agents:same')).toMatchObject({ parentName: null })

    expect(listArchives({ domain: 'sessions', limit: 10 }).items.map(({ domain }) => domain)).toEqual(['sessions'])
  })

  it('deduplicates soft-deleted legacy assistants and topics migrated into unified agents and sessions', () => {
    dbh.db
      .insert(assistantTable)
      .values({
        id: 'migrated-a1',
        name: 'Migrated Assistant',
        emoji: '',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a0',
        deletedAt: 200
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'migrated-a1',
        name: 'Migrated Agent',
        type: 'pi-durable',
        instructions: '',
        orderKey: 'a0',
        deletedAt: 200
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'ws-1', path: 'system://2026-01-01/migrated-t1', type: 'system', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(topicTable)
      .values({ id: 'migrated-t1', name: 'Migrated Topic', orderKey: 'a0', deletedAt: 300 })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'migrated-t1',
        name: 'Migrated Session',
        workspaceId: 'ws-1',
        orderKey: 'a0',
        deletedAt: 300
      })
      .run()

    expect(listArchives({ limit: 20 }).items.map(({ id, domain }) => ({ id, domain }))).toEqual([
      { id: 'sessions:migrated-t1', domain: 'sessions' },
      { id: 'agents:migrated-a1', domain: 'agents' }
    ])
  })
})
