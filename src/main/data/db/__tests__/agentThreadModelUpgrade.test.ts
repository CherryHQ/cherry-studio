import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { seeders } from '@data/db/seeding/seederRegistry'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import type { DbType } from '@data/db/types'

/**
 * Create a baseline migrations directory up to (and including) `baselineTag`,
 * stopping right before the next journal entry so tests simulate real shipped releases.
 */
function releaseBaselineFolder(into: string, baselineTag: string): string {
  const source = resolveMigrationsPath()
  const journal = JSON.parse(readFileSync(join(source, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>
  }
  const index = journal.entries.findIndex((entry) => entry.tag === baselineTag)
  if (index < 0) throw new Error(`Baseline migration not found: ${baselineTag}`)

  const kept = journal.entries.slice(0, index + 1)
  mkdirSync(join(into, 'meta'), { recursive: true })
  writeFileSync(join(into, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }))
  for (const entry of kept) {
    copyFileSync(join(source, `${entry.tag}.sql`), join(into, `${entry.tag}.sql`))
  }
  return into
}

function assertUpgradeInvariants(sqlite: Database.Database, db: DbType) {
  expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  expect(sqlite.pragma('foreign_key_check')).toEqual([])

  // Idempotent double migrate + double SeedRunner must succeed with identical counts.
  const beforeCounts = {
    contexts: sqlite.prepare('SELECT count(*) AS n FROM agent_session_context').get(),
    messages: sqlite.prepare('SELECT count(*) AS n FROM agent_session_message').get(),
    parts: sqlite.prepare('SELECT count(*) AS n FROM agent_session_message_part').get(),
    checkpoints: sqlite.prepare('SELECT count(*) AS n FROM agent_session_context_checkpoint').get()
  }

  applyMigrations(db, resolveMigrationsPath())
  new SeedRunner(db).runAll(seeders)
  new SeedRunner(db).runAll(seeders)

  expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  expect(sqlite.pragma('foreign_key_check')).toEqual([])
  expect({
    contexts: sqlite.prepare('SELECT count(*) AS n FROM agent_session_context').get(),
    messages: sqlite.prepare('SELECT count(*) AS n FROM agent_session_message').get(),
    parts: sqlite.prepare('SELECT count(*) AS n FROM agent_session_message_part').get(),
    checkpoints: sqlite.prepare('SELECT count(*) AS n FROM agent_session_context_checkpoint').get()
  }).toEqual(beforeCounts)
}

describe('agent thread model multi-version populated upgrade & dirty-data matrix (AC8)', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-thread-upgrade-'))
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('upgrades from v2.1.6 (0026) with legacy runtime_resume_token, dsh/pi/claude-code, orphan & soft-deleted rows', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0026'), '0026_clammy_the_renegades'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-1', 'Workspace 1', '/tmp/ws1', 'user', 'a0', 100, 100);

      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at, deleted_at)
      VALUES
        ('ag-dsh', 'dsh', 'DSH Agent', '', 'a0', 100, 100, NULL),
        ('ag-pi-deleted', 'pi', 'Deleted Pi', '', 'a1', 100, 100, 200),
        ('ag-cc', 'claude-code', 'Claude', '', 'a2', 100, 100, NULL);

      INSERT INTO agent_session (id, type, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at, deleted_at)
      VALUES
        ('s-dsh', 'conversation', 'ag-dsh', 'Legacy DSH', 'ws-1', 'a0', 100, 100, 100, NULL),
        ('s-orphan', 'conversation', NULL, 'Orphan Session', 'ws-1', 'a1', 100, 100, 100, NULL),
        ('s-deleted', 'conversation', 'ag-pi-deleted', 'Soft Deleted', 'ws-1', 'a2', 100, 100, 100, 300);

      INSERT INTO agent_session_message (id, session_id, role, data, searchable_text, status, runtime_resume_token, created_at, updated_at)
      VALUES
        ('m-dsh-1', 's-dsh', 'user', '{"parts":[{"type":"text","text":"legacy dsh prompt"}]}', 'legacy dsh prompt', 'success', 'resume-dsh-1', 101, 101),
        ('m-dsh-2', 's-dsh', 'assistant', '{"parts":[{"type":"text","text":"legacy dsh answer"}]}', 'legacy dsh answer', 'success', 'resume-dsh-1', 102, 102),
        ('m-orph-1', 's-orphan', 'user', '{"parts":[{"type":"text","text":"imported history"}]}', 'imported history', 'success', NULL, 103, 103),
        ('m-del-1', 's-deleted', 'user', '{"parts":[{"type":"text","text":"deleted pi msg"}]}', 'deleted pi msg', 'success', 'pi-tok-1', 104, 104);

      INSERT INTO file_entry (id, origin, name, external_path, created_at, updated_at)
      VALUES ('f-1', 'external', 'spec.md', '/tmp/ws1/spec.md', 100, 100);
      INSERT INTO agent_session_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at)
      VALUES ('ref-1', 'f-1', 'm-dsh-1', 'attachment', 100, 100);
    `)

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)

    assertUpgradeInvariants(sqlite, db)

    // Token-only rows from pre-0031 schemas are detached when 0049 removes retired pi contexts, preserving message payloads.
    expect(sqlite.prepare('SELECT context_id FROM agent_session_message WHERE id = ?').get('m-dsh-1')).toEqual({
      context_id: null
    })
    expect(sqlite.prepare('SELECT context_id FROM agent_session_message WHERE id = ?').get('m-orph-1')).toEqual({
      context_id: null
    })
    expect(
      sqlite.prepare('SELECT payload FROM agent_session_message_part WHERE message_id = ?').get('m-dsh-1')
    ).toEqual({
      payload: JSON.stringify({ type: 'text', text: 'legacy dsh prompt' })
    })
    expect(sqlite.prepare('SELECT id FROM agent_session_message_file_ref WHERE id = ?').get('ref-1')).toEqual({
      id: 'ref-1'
    })
    expect(
      sqlite
        .prepare("SELECT count(*) AS n FROM agent_session_message_fts WHERE agent_session_message_fts MATCH 'legacy'")
        .get()
    ).toEqual({ n: 2 })
  })

  it('upgrades from v2.1.10 (0029) cleanly right before 0031 native contexts', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0029'), '0029_sloppy_pandemic'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-2', 'WS 2', '/tmp/ws2', 'user', 'a0', 100, 100);
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('ag-cc', 'claude-code', 'Claude', '', 'a0', 100, 100);
      INSERT INTO agent_session (id, type, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
      VALUES ('s-29', 'conversation', 'ag-cc', 'Pre 0031 Session', 'ws-2', 'a0', 100, 100, 100);
      INSERT INTO agent_session_message (id, session_id, role, data, searchable_text, status, runtime_resume_token, created_at, updated_at)
      VALUES
        ('m-29-1', 's-29', 'user', '{"parts":[{"type":"text","text":"pre context user"}]}', 'pre context user', 'success', 'cc-old-tok', 101, 101),
        ('m-29-2', 's-29', 'assistant', '{"parts":[{"type":"text","text":"pre context reply"}]}', 'pre context reply', 'pending', NULL, 102, 102);
    `)

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)
    assertUpgradeInvariants(sqlite, db)

    const session = sqlite.prepare('SELECT active_node_id FROM agent_session WHERE id = ?').get('s-29') as {
      active_node_id: string
    }
    expect(session.active_node_id).toBe('m-29-2')
  })

  it('upgrades from v2.2.0 (0035) with early tree/contexts & inline parts', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0035'), '0035_agent_session_task_ownership'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-35', 'WS 35', '/tmp/ws35', 'user', 'a0', 100, 100);
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('ag-cc', 'claude-code', 'Claude', '', 'a0', 100, 100);
      INSERT INTO agent_runtime_backend (id, locator, state, created_at, updated_at)
      VALUES ('b-cc', '{"version":1,"kind":"claude-code","configDir":"/tmp/cc"}', 'bound', 100, 100);
      INSERT INTO agent_session (id, type, agent_id, name, workspace_id, active_node_id, order_key, last_activity_at, created_at, updated_at)
      VALUES ('s-35', 'conversation', 'ag-cc', 'Early Tree', 'ws-35', 'm-35-2', 'a0', 100, 100, 100);
      INSERT INTO agent_session_message (id, session_id, role, parent_id, data, searchable_text, status, created_at, updated_at)
      VALUES
        ('m-35-root', 's-35', 'root', NULL, '{"parts":[]}', '', 'success', 100, 100),
        ('m-35-1', 's-35', 'user', 'm-35-root', '{"parts":[{"type":"text","text":"early 0035 hello"}]}', 'early 0035 hello', 'success', 101, 101),
        ('m-35-2', 's-35', 'assistant', 'm-35-1', '{"parts":[{"type":"text","text":"early 0035 world"}]}', 'early 0035 world', 'success', 102, 102);
      INSERT INTO agent_session_context (id, session_id, backend_id, native_thread_id, binding_state, anchor_message_id, checkpoint_mapping, created_at, updated_at)
      VALUES ('ctx-35', 's-35', 'b-cc', 'th-35', 'bound', 'm-35-root', '{"fork":{"m-35-2":{"runtime":"claude-code","sessionId":"th-35","messageUuid":"u1"}}}', 100, 100);
    `)

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)
    assertUpgradeInvariants(sqlite, db)

    expect(
      sqlite
        .prepare('SELECT role, context_id FROM agent_session_message WHERE session_id = ? ORDER BY created_at')
        .all('s-35')
    ).toEqual([
      { role: 'root', context_id: null },
      { role: 'user', context_id: 'ctx-35' },
      { role: 'assistant', context_id: 'ctx-35' }
    ])
    expect(
      sqlite.prepare('SELECT status, handoff_status FROM agent_session_context WHERE id = ?').get('ctx-35')
    ).toEqual({
      status: 'active',
      handoff_status: 'none'
    })
    expect(sqlite.prepare('SELECT context_id, message_id FROM agent_session_context_checkpoint').all()).toEqual([
      { context_id: 'ctx-35', message_id: 'm-35-2' }
    ])
  })

  it('upgrades from v2.2.2 (0037) performing repairLegacyAgentSessionTrees + part extraction + backup replay', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0037'), '0037_agent_avatar'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-37', 'WS 37', '/tmp/ws37', 'user', 'a0', 100, 100);
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('ag-dur', 'pi-durable', 'Durable', '', 'a0', 100, 100);
      INSERT INTO agent_runtime_backend (id, locator, state, created_at, updated_at)
      VALUES ('b-dur', '{"version":1,"kind":"pi-durable","fileName":"dur37.sqlite"}', 'bound', 100, 100);
      INSERT INTO agent_session (id, type, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
      VALUES ('s-37', 'conversation', 'ag-dur', 'Bridge V1-V2', 'ws-37', 'a0', 100, 100, 100);
      INSERT INTO agent_session_message (id, session_id, role, parent_id, data, searchable_text, status, created_at, updated_at)
      VALUES
        ('m-37-1', 's-37', 'user', NULL, '{"parts":[{"type":"text","text":"backup msg 1"}]}', 'backup msg 1', 'success', 101, 101),
        ('m-37-2', 's-37', 'assistant', NULL, '{"parts":[{"type":"text","text":"backup msg 2"}]}', 'backup msg 2', 'success', 102, 102);
      INSERT INTO agent_session_context (id, session_id, backend_id, native_thread_id, binding_state, anchor_message_id, created_at, updated_at)
      VALUES ('ctx-37', 's-37', 'b-dur', '1', 'bound', 'm-37-1', 100, 100);
    `)

    // Snapshot DB file before upgrade to simulate backup-restore onto upgraded binary
    const backupFile = join(tempDir, 'backup-v222.sqlite')
    sqlite.close()
    copyFileSync(join(tempDir, 'test.db'), backupFile)
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)
    assertUpgradeInvariants(sqlite, db)

    // Restore backup and replay migrate-forward
    const restoredSqlite = new Database(backupFile)
    try {
      const restoredDb = drizzle({ client: restoredSqlite, casing: 'snake_case' })
      applyMigrations(restoredDb, resolveMigrationsPath())
      new SeedRunner(restoredDb).runAll(seeders)
      assertUpgradeInvariants(restoredSqlite, restoredDb)
    } finally {
      restoredSqlite.close()
    }
  })

  it('upgrades from v2.2.4 (0043) handling all 10 dirty-data fault scenarios safely and linearly', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0043'), '0043_agent_session_head_recovery'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-43', 'WS 43', '/tmp/ws43', 'user', 'a0', 100, 100);

      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at, deleted_at)
      VALUES
        ('ag-cc', 'claude-code', 'Claude', '', 'a0', 100, 100, NULL),
        ('ag-dur', 'pi-durable', 'Durable', '', 'a1', 100, 100, NULL),
        ('ag-pi', 'pi', 'Retired Pi', '', 'a2', 100, 100, 200);

      INSERT INTO agent_runtime_backend (id, locator, state, needs_recovery_check, created_at, updated_at)
      VALUES
        ('b-cc', '{"version":1,"kind":"claude-code","configDir":"/tmp/cc"}', 'bound', 0, 100, 100),
        ('b-dur-1', '{"version":1,"kind":"pi-durable","fileName":"dur1.sqlite"}', 'bound', 1, 100, 100),
        ('b-dur-2', '{"version":1,"kind":"pi-durable","fileName":"dur2.sqlite"}', 'bound', 0, 100, 100),
        ('b-pi', '{"version":1,"kind":"pi"}', 'bound', 0, 100, 100);

      -- Main session with /clear, colliding Durable conversationId='1', dangling anchors, bad JSON, checkpoints
      INSERT INTO agent_session (id, owner_session_id, type, agent_id, name, workspace_id, active_node_id, order_key, last_activity_at, created_at, updated_at)
      VALUES
        ('s-main', NULL, 'conversation', 'ag-dur', 'Dirty Main', 'ws-43', 'm-b2-a1', 'a0', 100, 100, 100),
        ('s-child', 's-main', 'conversation', 'ag-dur', 'Subagent Child', 'ws-43', 'm-ch-root', 'a1', 100, 100, 100),
        ('s-orphan', NULL, 'conversation', NULL, 'Orphan Session', 'ws-43', 'm-orp-1', 'a2', 100, 100, 100);

      INSERT INTO agent_session_message (id, session_id, role, parent_id, data, searchable_text, status, delivery_status, delivery_turn_ref, created_at, updated_at)
      VALUES
        ('m-root', 's-main', 'root', NULL, '{}', '', 'success', NULL, NULL, 100, 100),
        ('m-u1', 's-main', 'user', 'm-root', '{"runtimeAnchor":{"checkpoint":{"runtime":"pi-durable","fileName":"dur1.sqlite","conversationId":"1","entryId":"from-msg-old"},"excludedMessageIds":["m-excl"]}}', 'u1', 'success', 'consumed', NULL, 101, 101),
        ('m-a1', 's-main', 'assistant', 'm-u1', '{"runtimeAnchor":"not-an-object"}', 'a1', 'success', NULL, NULL, 102, 102),
        ('m-clear', 's-main', 'system', 'm-a1', '{}', '', 'success', NULL, NULL, 103, 103),
        ('m-u2', 's-main', 'user', 'm-clear', '{"stagedFollowup":true}', 'u2 after clear', 'pending', 'delivering', 'm-a2', 104, 104),
        ('m-a2', 's-main', 'assistant', 'm-u2', '{}', 'a2 in flight', 'pending', NULL, NULL, 105, 105),
        -- Sibling branch off m-a1 with mixed runtime (claude-code)
        ('m-b2-u1', 's-main', 'user', 'm-a1', '{"nativePlaced":true}', 'branch 2', 'success', NULL, NULL, 106, 106),
        ('m-b2-a1', 's-main', 'assistant', 'm-b2-u1', '{}', 'branch 2 ans', 'success', NULL, NULL, 107, 107),
        -- Child archive root + orphan root
        ('m-ch-root', 's-child', 'root', NULL, '{}', '', 'success', NULL, NULL, 108, 108),
        ('m-orp-root', 's-orphan', 'root', NULL, '{}', '', 'success', NULL, NULL, 109, 109),
        ('m-orp-1', 's-orphan', 'user', 'm-orp-root', '"{malformed json', 'orphan msg', 'success', NULL, NULL, 110, 110);

      INSERT INTO agent_session_message_part (id, message_id, session_id, seq, type, payload, created_at, updated_at)
      VALUES
        ('p-clr', 'm-clear', 's-main', 0, 'data-clear', '{"type":"data-clear","data":{}}', 103, 103),
        ('p-u1', 'm-u1', 's-main', 0, 'text', '{"type":"text","text":"u1"}', 101, 101);

      -- Contexts covering all edge cases
      INSERT INTO agent_session_context (id, parent_context_id, spawn_tool_call_id, session_id, backend_id, native_thread_id, binding_state, anchor_message_id, checkpoint_mapping, created_at, updated_at)
      VALUES
        -- 1. Active Durable #1 with fork overriding m-u1 checkpoint while preserving excludedMessageIds + dangling msg id
        ('ctx-dur-1', NULL, NULL, 's-main', 'b-dur-1', '1', 'bound', 'm-root',
         '{"fork":{"m-u1":{"runtime":"pi-durable","fileName":"dur1.sqlite","conversationId":"1","entryId":"from-fork-wins"},"deleted-msg-id":{"runtime":"pi-durable","fileName":"dur1.sqlite","conversationId":"1","entryId":"x"},"bad-val":"not-obj"}}',
         100, 100),
        -- 2. Colliding conversationId='1' on DIFFERENT Durable backend b-dur-2 after /clear, pending handoff!
        ('ctx-dur-2', NULL, NULL, 's-main', 'b-dur-2', '1', 'bound', 'm-clear',
         '{"referenceHistory":true,"fork":{"m-a2":{"runtime":"pi-durable","fileName":"dur2.sqlite","conversationId":"1","entryId":"e2"}}}',
         104, 104),
        -- 3. Sibling branch mixed runtime (claude-code) with pending referenceHistory (no user row bound yet)
        ('ctx-cc-sib', NULL, NULL, 's-main', 'b-cc', NULL, 'pending', 'm-a1',
         '{"referenceHistory":true}',
         106, 106),
        -- 4. Dangling anchor_message_id (deleted message) -> must become reclaimable
        ('ctx-dangling', NULL, NULL, 's-main', 'b-dur-1', '999', 'bound', 'never-existed-msg',
         '{broken-json',
         100, 100),
        -- 5. Retired pi context -> must become reclaimable even with valid anchor
        ('ctx-pi-ret', NULL, NULL, 's-main', 'b-pi', 'pi-old-1', 'bound', 'm-u1',
         '',
         100, 100),
        -- 6. Child archive sharing Durable backend b-dur-1
        ('ctx-child', 'ctx-dur-1', 'tool-1', 's-child', 'b-dur-1', 'child-1', 'bound', 'm-ch-root',
         '{"child":{"sources":{}}}',
         108, 108);

      -- input_context_id pointing to ctx-dangling (detached/dangling) and valid contexts
      UPDATE agent_session_message SET input_context_id = 'ctx-dangling' WHERE id = 'm-u1';
      UPDATE agent_session_message SET input_context_id = 'ctx-dur-2' WHERE id = 'm-u2';
      UPDATE agent_session_message SET input_context_id = 'ctx-cc-sib' WHERE id = 'm-b2-u1';
    `)

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)
    assertUpgradeInvariants(sqlite, db)

    const ctxRows = Object.fromEntries(
      (
        sqlite
          .prepare('SELECT id, status, handoff_cutoff_message_id, handoff_status FROM agent_session_context')
          .all() as Array<{
          id: string
          status: string
          handoff_cutoff_message_id: string | null
          handoff_status: string
        }>
      ).map((r) => [r.id, r])
    )
    expect(ctxRows['ctx-dur-1']).toMatchObject({
      status: 'active',
      handoff_cutoff_message_id: null,
      handoff_status: 'none'
    })
    // ctx-dur-2 is bound AND has input_context_id m-u2, so referenceHistory is delivered.
    expect(ctxRows['ctx-dur-2']).toMatchObject({
      status: 'active',
      handoff_cutoff_message_id: 'm-clear',
      handoff_status: 'delivered'
    })
    // Wait: m-b2-u1 has input_context_id = ctx-cc-sib, so delivered; also test a pending without input below.
    expect(ctxRows['ctx-cc-sib']).toMatchObject({
      status: 'pending',
      handoff_cutoff_message_id: 'm-a1',
      handoff_status: 'delivered'
    })
    expect(ctxRows['ctx-dangling']).toMatchObject({ status: 'reclaimable' })
    expect(ctxRows['ctx-pi-ret']).toBeUndefined()
    expect(ctxRows['ctx-child']).toMatchObject({ status: 'active' })
    expect(
      sqlite
        .prepare(
          "SELECT id FROM agent_session_context WHERE projection_state IS NOT NULL AND json_extract(projection_state, '$.referenceHistory') IS NOT NULL"
        )
        .all()
    ).toEqual([])

    // Message context_id attribution:
    const msgContexts = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, context_id FROM agent_session_message WHERE session_id = ?').all('s-main') as Array<{
          id: string
          context_id: string | null
        }>
      ).map((r) => [r.id, r.context_id])
    )
    expect(msgContexts['m-root']).toBeNull()
    expect(msgContexts['m-u1']).toBe('ctx-dangling') // Preserved input_context_id
    expect(msgContexts['m-a1']).toBe('ctx-dangling') // Inherited along branch
    expect(msgContexts['m-clear']).toBeNull() // data-clear separator does not carry context
    expect(msgContexts['m-u2']).toBe('ctx-dur-2')
    expect(msgContexts['m-a2']).toBe('ctx-dur-2')
    expect(msgContexts['m-b2-u1']).toBe('ctx-cc-sib')
    expect(msgContexts['m-b2-a1']).toBe('ctx-cc-sib')

    // Checkpoint merge: fork overrides m-u1 checkpoint for ctx-dur-1 while preserving excludedMessageIds; deleted-msg-id ignored!
    const cpRows = sqlite
      .prepare(
        'SELECT context_id, message_id, checkpoint FROM agent_session_context_checkpoint ORDER BY context_id, message_id'
      )
      .all() as Array<{ context_id: string; message_id: string; checkpoint: string }>
    expect(cpRows.some((r) => r.message_id === 'deleted-msg-id')).toBe(false)
    const cpU1Dur1 = cpRows.find((r) => r.context_id === 'ctx-dur-1' && r.message_id === 'm-u1')
    expect(cpU1Dur1).toBeDefined()
    expect(JSON.parse(cpU1Dur1!.checkpoint)).toEqual({
      checkpoint: {
        runtime: 'pi-durable',
        fileName: 'dur1.sqlite',
        conversationId: '1',
        entryId: 'from-fork-wins'
      },
      excludedMessageIds: ['m-excl']
    })
  })

  it('upgrades from v2.2.6 (0044) with local CLI provider bindings & pending referenceHistory without bound user msg', () => {
    applyMigrations(db, releaseBaselineFolder(join(tempDir, 'b0044'), '0044_agent_provider_storage'))

    sqlite.exec(`
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('ws-44', 'WS 44', '/tmp/ws44', 'user', 'a0', 100, 100);
      INSERT INTO agent_provider (id, preset_id, created_at, updated_at)
      VALUES ('prov-1', 'codex', 100, 100);
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('ag-local', 'local', 'Local CLI', '', 'a0', 100, 100);
      INSERT INTO agent_provider_binding (agent_id, provider_id, enabled, model)
      VALUES ('ag-local', 'prov-1', 1, 'default');
      INSERT INTO agent_runtime_backend (id, locator, state, local_provider_id, created_at, updated_at)
      VALUES ('b-loc', '{"version":1,"kind":"local"}', 'bound', 'prov-1', 100, 100);
      INSERT INTO agent_session (id, type, agent_id, name, workspace_id, active_node_id, order_key, last_activity_at, created_at, updated_at)
      VALUES ('s-44', 'conversation', 'ag-local', 'Local Session', 'ws-44', 'm-44-1', 'a0', 100, 100, 100);
      INSERT INTO agent_session_message (id, session_id, role, parent_id, data, searchable_text, status, created_at, updated_at)
      VALUES
        ('m-44-root', 's-44', 'root', NULL, '{}', '', 'success', 100, 100),
        ('m-44-1', 's-44', 'user', 'm-44-root', '{}', 'local imported', 'success', 101, 101);
      INSERT INTO agent_session_context (id, session_id, backend_id, native_thread_id, local_model, binding_state, anchor_message_id, checkpoint_mapping, created_at, updated_at)
      VALUES ('ctx-loc-pending', 's-44', 'b-loc', NULL, 'o3', 'pending', 'm-44-1', '{"referenceHistory":true}', 102, 102);
    `)

    applyMigrations(db, resolveMigrationsPath())
    new SeedRunner(db).runAll(seeders)
    assertUpgradeInvariants(sqlite, db)

    expect(
      sqlite
        .prepare(
          'SELECT status, runtime_kind, local_provider_id, handoff_cutoff_message_id, handoff_status FROM agent_session_context WHERE id = ?'
        )
        .get('ctx-loc-pending')
    ).toEqual({
      status: 'pending',
      runtime_kind: 'local',
      local_provider_id: 'prov-1',
      handoff_cutoff_message_id: 'm-44-1',
      handoff_status: 'pending'
    })
    expect(
      sqlite
        .prepare(
          "SELECT json_extract(projection_state, '$.referenceHistory') AS legacy FROM agent_session_context WHERE id = 'ctx-loc-pending'"
        )
        .get()
    ).toEqual({ legacy: null })
  })
})
