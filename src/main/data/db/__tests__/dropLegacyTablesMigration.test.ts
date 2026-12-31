import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import type { DbType } from '@data/db/types'

function baselineMigrationsFolder(into: string, beforeTag: string): string {
  const source = resolveMigrationsPath()
  const journal = JSON.parse(readFileSync(join(source, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>
  }
  const targetIndex = journal.entries.findIndex((entry) => entry.tag === beforeTag)
  if (targetIndex < 0) throw new Error(`Migration not found: ${beforeTag}`)

  const kept = journal.entries.slice(0, targetIndex)
  mkdirSync(join(into, 'meta'), { recursive: true })
  writeFileSync(join(into, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }))
  for (const entry of kept) {
    copyFileSync(join(source, `${entry.tag}.sql`), join(into, `${entry.tag}.sql`))
  }
  return into
}

describe('Migration 0073 drop legacy assistant, topic, and message tables', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-drop-legacy-0073-'))
    sqlite = new Database(join(tempDir, 'test.db'))
    sqlite.pragma('foreign_keys = ON')
    db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'pre-0073'), '0074_unified_agent_session_cutover'))
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('drops legacy tables cleanly, preserves and backfills active refs/artifacts/usage, and strips legacy polymorphic rows', () => {
    sqlite.exec(`
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('ag-1', 'default', 'Agent 1', '', 'a0', 100, 100);

      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-1', 'Workspace 1', '/tmp/ws-1', 'user', 'a0', 100, 100);

      INSERT INTO agent_session (id, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
      VALUES ('sess-1', 'ag-1', 'Session 1', 'ws-1', 'a0', 100, 100, 100);

      INSERT INTO agent_session_message (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
      VALUES
        ('msg-root', 'sess-1', NULL, 'root', '{"parts":[]}', '', 'success', 100, 100),
        ('msg-migrated', 'sess-1', 'msg-root', 'assistant', '{"parts":[]}', 'hello agent', 'success', 200, 200);

      INSERT INTO assistant (id, name, emoji, prompt, description, settings, order_key, created_at, updated_at)
      VALUES
        ('ag-1', 'Migrated', '😀', '', '', '{}', 'a0', 100, 100),
        ('asst-legacy', 'Legacy', '😀', '', '', '{}', 'a1', 100, 100);

      INSERT INTO topic (id, name, assistant_id, order_key, last_activity_at, created_at, updated_at)
      VALUES
        ('sess-1', 'Topic 1', 'ag-1', 'a0', 100, 100, 100),
        ('topic-orphan', 'Orphan Topic', NULL, 'a1', 100, 100, 100);

      INSERT INTO message (id, topic_id, parent_id, role, data, searchable_text, status, siblings_group_id, created_at, updated_at, deleted_at)
      VALUES
        ('msg-legacy-root-1', 'sess-1', NULL, 'root', '{"parts":[]}', '', 'success', 0, 100, 100, NULL),
        ('msg-migrated', 'sess-1', 'msg-legacy-root-1', 'assistant', '{"parts":[]}', 'hello legacy', 'success', 0, 200, 200, NULL),
        ('msg-legacy-root-2', 'topic-orphan', NULL, 'root', '{"parts":[]}', '', 'success', 0, 100, 100, NULL),
        ('msg-unmigrated', 'topic-orphan', 'msg-legacy-root-2', 'assistant', '{"parts":[]}', 'orphan msg', 'success', 0, 200, 200, 250);

      INSERT INTO file_entry (id, origin, name, ext, size, cleanup_policy, created_at, updated_at)
      VALUES
        ('file-attach', 'internal', 'a', 'txt', 10, 'delete_when_unreferenced', 100, 100),
        ('file-tool-valid', 'internal', 'out', 'png', 20, 'delete_when_unreferenced', 100, 100),
        ('file-tool-orphan', 'internal', 'dead', 'png', 20, 'delete_when_unreferenced', 100, 100),
        ('file-avatar', 'internal', 'av', 'png', 20, 'delete_when_unreferenced', 100, 100);

      INSERT INTO agent_session_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at)
      VALUES ('asmfr-1', 'file-attach', 'msg-migrated', 'attachment', 100, 100);

      INSERT INTO chat_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at)
      VALUES
        ('cmfr-valid', 'file-tool-valid', 'msg-migrated', 'tool_output', 100, 100),
        ('cmfr-orphan', 'file-tool-orphan', 'msg-unmigrated', 'tool_output', 100, 100),
        ('cmfr-attach', 'file-attach', 'msg-migrated', 'attachment', 100, 100);

      INSERT INTO assistant_avatar_file_ref (id, file_entry_id, source_id, created_at, updated_at)
      VALUES ('aafr-1', 'file-avatar', 'asst-legacy', 100, 100);

      INSERT INTO artifact (id, agent_id, session_id, topic_id, path, file_entry_id, title, size, reported_at)
      VALUES
        ('art-path', 'ag-1', 'sess-1', NULL, '/tmp/ws-1/out.md', NULL, 'out.md', 42, 100),
        ('art-topic-valid', NULL, NULL, 'sess-1', NULL, 'file-tool-valid', 'paint.png', 120, 200),
        ('art-topic-orphan', NULL, NULL, 'topic-orphan', NULL, 'file-tool-orphan', 'orphan.png', 120, 200);

      INSERT INTO ai_usage_record (
        id, request_id, record_kind, request_count, message_kind, message_id,
        provider_id, provider_name, model_id, model_name, source_type, source_id, source_name,
        modality, api_key_attribution, created_at
      )
      VALUES
        ('rec-migrated', 'req-1', 'invocation', 1, 'chat', 'msg-migrated', 'openai', 'OpenAI', 'gpt-4o', 'GPT-4o', 'assistant', 'ag-1', 'Agent 1', 'language', 'unknown', 100),
        ('rec-historical', 'req-2', 'invocation', 1, 'chat', 'msg-unmigrated', 'openai', 'OpenAI', 'gpt-4o', 'GPT-4o', 'assistant', 'asst-deleted-long-ago', 'Legacy', 'language', 'unknown', 100);

      INSERT INTO pin (id, entity_type, entity_id, order_key, created_at, updated_at)
      VALUES
        ('pin-asst', 'assistant', 'asst-legacy', 'a0', 100, 100),
        ('pin-topic', 'topic', 'topic-orphan', 'a0', 100, 100),
        ('pin-agent', 'agent', 'ag-1', 'a0', 100, 100),
        ('pin-session', 'session', 'sess-1', 'a0', 100, 100);

      INSERT INTO tag (id, name, created_at, updated_at)
      VALUES ('tag-1', 'Tag 1', 100, 100);

      INSERT INTO entity_tag (entity_type, entity_id, tag_id, created_at, updated_at)
      VALUES
        ('assistant', 'asst-legacy', 'tag-1', 100, 100),
        ('topic', 'topic-orphan', 'tag-1', 100, 100),
        ('agent', 'ag-1', 'tag-1', 100, 100),
        ('session', 'sess-1', 'tag-1', 100, 100);

      INSERT INTO "group" (id, entity_type, name, order_key, created_at, updated_at)
      VALUES
        ('grp-asst', 'assistant', 'Legacy Asst Group', 'a0', 100, 100),
        ('grp-topic', 'topic', 'Legacy Topic Group', 'a0', 100, 100),
        ('grp-agent', 'agent', 'Agent Group', 'a0', 100, 100),
        ('grp-session', 'session', 'Session Group', 'a0', 100, 100);
    `)

    applyMigrations(db, resolveMigrationsPath())
    // Re-run to verify idempotency.
    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(String(sqlite.pragma('integrity_check', { simple: true }))).toBe('ok')
    expect(() =>
      sqlite.exec(`INSERT INTO agent_session_message_fts(agent_session_message_fts) VALUES('integrity-check')`)
    ).not.toThrow()

    const masterObjects = (
      sqlite.prepare(`SELECT type, name FROM sqlite_master ORDER BY name`).all() as Array<{
        type: string
        name: string
      }>
    ).map((row) => `${row.type}:${row.name}`)

    for (const removed of [
      'table:assistant',
      'table:topic',
      'table:message',
      'table:message_fts',
      'table:assistant_mcp_server',
      'table:assistant_knowledge_base',
      'table:assistant_avatar_file_ref',
      'table:chat_message_file_ref',
      'trigger:message_ai',
      'trigger:message_ad',
      'trigger:message_au'
    ]) {
      expect(masterObjects).not.toContain(removed)
    }

    const fileRefs = sqlite
      .prepare('SELECT id, file_entry_id, source_id, role FROM agent_session_message_file_ref ORDER BY id')
      .all()
    expect(fileRefs).toEqual([
      { id: 'asmfr-1', file_entry_id: 'file-attach', source_id: 'msg-migrated', role: 'attachment' },
      { id: 'cmfr-valid', file_entry_id: 'file-tool-valid', source_id: 'msg-migrated', role: 'tool_output' }
    ])

    const artifacts = sqlite
      .prepare('SELECT id, agent_id, session_id, path, file_entry_id FROM artifact ORDER BY id')
      .all()
    expect(artifacts).toEqual([
      {
        id: 'art-path',
        agent_id: 'ag-1',
        session_id: 'sess-1',
        path: '/tmp/ws-1/out.md',
        file_entry_id: null
      },
      {
        id: 'art-topic-orphan',
        agent_id: null,
        session_id: 'topic-orphan',
        path: null,
        file_entry_id: 'file-tool-orphan'
      },
      {
        id: 'art-topic-valid',
        agent_id: 'ag-1',
        session_id: 'sess-1',
        path: null,
        file_entry_id: 'file-tool-valid'
      }
    ])
    const artifactCols = (sqlite.pragma('table_info(artifact)') as Array<{ name: string }>).map((c) => c.name)
    expect(artifactCols).not.toContain('topic_id')

    const usageRecords = sqlite
      .prepare('SELECT id, source_type, source_id, message_kind, message_id FROM ai_usage_record ORDER BY id')
      .all()
    expect(usageRecords).toEqual([
      {
        id: 'rec-historical',
        source_type: 'assistant',
        source_id: 'asst-deleted-long-ago',
        message_kind: 'chat',
        message_id: 'msg-unmigrated'
      },
      {
        id: 'rec-migrated',
        source_type: 'agent',
        source_id: 'ag-1',
        message_kind: 'agent-session',
        message_id: 'msg-migrated'
      }
    ])

    expect(sqlite.prepare('SELECT entity_type FROM pin ORDER BY entity_type').all()).toEqual([
      { entity_type: 'agent' },
      { entity_type: 'agent' },
      { entity_type: 'session' },
      { entity_type: 'session' }
    ])
    expect(sqlite.prepare('SELECT entity_type FROM entity_tag ORDER BY entity_type').all()).toEqual([
      { entity_type: 'agent' },
      { entity_type: 'agent' },
      { entity_type: 'session' },
      { entity_type: 'session' }
    ])
    expect(sqlite.prepare('SELECT entity_type FROM "group" ORDER BY entity_type').all()).toEqual([
      { entity_type: 'agent' },
      { entity_type: 'agent' },
      { entity_type: 'session' },
      { entity_type: 'session' }
    ])
  })
})
