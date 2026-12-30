import { setupTestDatabase } from '@test-helpers/db'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  importedMetadataSql,
  messageProvenanceSql,
  setImportedMetadataTx,
  setMessageProvenanceTx
} from '@data/services/importedSessionHistory'

function seedSession(db: ReturnType<typeof setupTestDatabase>['db'], id: string, workspaceId: string) {
  db.insert(agentWorkspaceTable)
    .values({ id: workspaceId, type: 'system', name: 'System', path: `/tmp/${workspaceId}`, orderKey: workspaceId })
    .onConflictDoNothing()
    .run()
  db.insert(agentSessionTable)
    .values({
      id,
      workspaceId,
      type: 'conversation',
      name: id,
      orderKey: id
    })
    .run()
}

function seedRootAndMessages(
  db: ReturnType<typeof setupTestDatabase>['db'],
  sessionId: string,
  messageIds: readonly string[]
) {
  const rootId = `${sessionId}-root`
  db.insert(agentSessionMessageTable)
    .values({
      id: rootId,
      sessionId,
      role: 'root',
      parentId: null,
      data: {},
      status: 'success'
    })
    .run()
  for (const messageId of messageIds) {
    db.insert(agentSessionMessageTable)
      .values({
        id: messageId,
        sessionId,
        role: 'user',
        parentId: rootId,
        data: {},
        status: 'success'
      })
      .run()
  }
}

describe('importedSessionHistory', () => {
  const dbh = setupTestDatabase()

  describe('importedMetadataSql', () => {
    it('returns null for malformed JSON and invalid schema rows without failing sibling sessions', () => {
      const db = dbh.db
      seedSession(db, 'session-valid', 'ws-1')
      seedSession(db, 'session-bad-json', 'ws-1')
      seedSession(db, 'session-bad-schema', 'ws-1')
      seedSession(db, 'session-bad-string-meta', 'ws-1')

      setImportedMetadataTx(db, 'session-valid', {
        source: 'codex',
        originalSessionId: 'orig-1'
      })
      db.run(
        sql`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('conversation-import:session:session-bad-json', '{corrupt json', 0, 0)`
      )
      db.run(
        sql`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('conversation-import:session:session-bad-schema', '{"version":1,"metadata":{"source":"unknown"}}', 0, 0)`
      )
      db.run(
        sql`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('conversation-import:session:session-bad-string-meta', '{"version":1,"metadata":"not-json-object"}', 0, 0)`
      )

      const rows = db
        .select({
          id: agentSessionTable.id,
          importMetadata: importedMetadataSql(agentSessionTable.id)
        })
        .from(agentSessionTable)
        .all()

      const byId = new Map(rows.map((r) => [r.id, r.importMetadata]))
      expect(byId.get('session-valid')).toEqual({
        source: 'codex',
        originalSessionId: 'orig-1'
      })
      expect(byId.get('session-bad-json')).toBeNull()
      expect(byId.get('session-bad-schema')).toBeNull()
      expect(byId.get('session-bad-string-meta')).toBeNull()
    })
  })

  describe('messageProvenanceSql', () => {
    it('returns null for malformed JSON and invalid schema rows without failing sibling messages', () => {
      const db = dbh.db
      seedSession(db, 'session-1', 'ws-1')
      seedRootAndMessages(db, 'session-1', ['msg-valid', 'msg-bad-json', 'msg-bad-schema'])

      setMessageProvenanceTx(db, 'session-1', 'msg-valid', {
        source: 'claude-code',
        sourceOrder: 3
      })
      db.run(
        sql`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('conversation-import:message:session-1:msg-bad-json', '{corrupt json', 0, 0)`
      )
      db.run(
        sql`INSERT INTO app_state (key, value, created_at, updated_at) VALUES ('conversation-import:message:session-1:msg-bad-schema', '{"source":"invalid","sourceOrder":-1}', 0, 0)`
      )

      const rows = db
        .select({
          id: agentSessionMessageTable.id,
          provenance: messageProvenanceSql()
        })
        .from(agentSessionMessageTable)
        .all()

      const byId = new Map(rows.map((r) => [r.id, r.provenance]))
      expect(byId.get('msg-valid')).toEqual({
        source: 'claude-code',
        sourceOrder: 3
      })
      expect(byId.get('msg-bad-json')).toBeNull()
      expect(byId.get('msg-bad-schema')).toBeNull()
    })
  })
})
