import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { seedSessionRoot } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { runDatabaseUpgrade } from '@data/db/databaseUpgrade'
import { LegacyFileCleanupPolicySeeder } from '@data/db/seeding/seeders/legacyFileCleanupPolicySeeder'
import type { DbType } from '@data/db/types'

/**
 * Do migrations that rebuild populated tables preserve real data and derive
 * new columns correctly?
 *
 * `applyMigrations.test.ts` covers the runner: that it disables foreign keys
 * where the pragma applies, proven against a synthetic recreate (#17569). This
 * file covers individual migrations against real released baselines. Table
 * recreation can silently lose columns, constraints, indexes or child rows,
 * while backfills can produce plausible but incorrect values; none of that is
 * observable when migrating an empty database.
 */

/**
 * Build a migrations folder containing every entry before one target
 * migration, so a test can stop at that baseline and migrate forward across it.
 * Drizzle drives ordering from `meta/_journal.json`, so trimming that (and
 * copying the matching `.sql` files) is enough — no snapshot needed at runtime.
 *
 * The default target is the tip for a branch-local migration that may be
 * regenerated after a merge. Tests for an older shipped migration name it
 * explicitly; otherwise adding a later migration would silently stop testing
 * the populated migrate-forward path that file exists to prove.
 */
function baselineMigrationsFolder(into: string, beforeTag?: string): string {
  const source = resolveMigrationsPath()
  const journal = JSON.parse(readFileSync(join(source, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>
  }

  const targetIndex = beforeTag
    ? journal.entries.findIndex((entry) => entry.tag === beforeTag)
    : journal.entries.length - 1
  if (targetIndex < 0) throw new Error(`Migration not found: ${beforeTag}`)

  const kept = journal.entries.slice(0, targetIndex)
  mkdirSync(join(into, 'meta'), { recursive: true })
  writeFileSync(join(into, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: kept }))
  for (const entry of kept) {
    copyFileSync(join(source, `${entry.tag}.sql`), join(into, `${entry.tag}.sql`))
  }
  return into
}

describe('applyMigrations over a populated database', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  function insertPrePartStorageRoot(sessionId: string) {
    sqlite
      .prepare(`INSERT INTO agent_session_message
      (id, session_id, role, data, status, created_at, updated_at)
      VALUES (?, ?, 'root', '{}', 'success', 1, 1)`)
      .run(`${sessionId}-root`, sessionId)
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-migrate-populated-'))
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
  })

  afterEach(() => {
    sqlite.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('removes dangling Agent history and preserves live rows and cascades', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0065_agent_history_orphans'))
    sqlite.exec(`
      INSERT INTO agent_workspace(id,name,path,type,order_key,created_at,updated_at) VALUES('w','w','/w','user','a',1,1);
      INSERT INTO agent_session(id,name,workspace_id,order_key,last_activity_at,created_at,updated_at) VALUES('s','s','w','a',1,1,1);
    `)
    seedSessionRoot(db, 's')
    sqlite.pragma('foreign_keys=OFF')
    sqlite.exec(`
      INSERT INTO agent_session_message_part(id,message_id,session_id,seq,type,payload,created_at,updated_at)
      SELECT 'ok',id,'s',0,'text','{}',1,1 FROM agent_session_message;
      INSERT INTO agent_session_message_part(id,message_id,session_id,seq,type,payload,created_at,updated_at)
      VALUES('bad','missing','s',0,'text','{}',1,1);
      INSERT INTO agent_session_tool_output(message_id,tool_call_id,session_id,output,created_at,updated_at) SELECT id,'ok','s','{}',1,1 FROM agent_session_message;
      INSERT INTO agent_session_tool_output(message_id,tool_call_id,session_id,output,created_at,updated_at) SELECT id,'bad','missing','{}',1,1 FROM agent_session_message;
      INSERT INTO agent_session_context_checkpoint SELECT 'missing',id,'{}',1,1 FROM agent_session_message;
    `)
    sqlite.pragma('foreign_keys=ON')
    expect(sqlite.pragma('foreign_key_check')).toHaveLength(3)
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.prepare('SELECT id FROM agent_session_message_part').all()).toEqual([{ id: 'ok' }])
    expect(sqlite.prepare('SELECT tool_call_id FROM agent_session_tool_output').all()).toEqual([{ tool_call_id: 'ok' }])
    sqlite.exec("DELETE FROM agent_session WHERE id='s'")
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    for (const table of ['agent_session_message_part', 'agent_session_tool_output', 'agent_session_context_checkpoint'])
      expect(sqlite.prepare('SELECT * FROM ' + table).all()).toEqual([])
  })

  it('compacts a mostly orphaned populated file in the upgrade worker', async () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0065_agent_history_orphans'))
    sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = OFF;
      WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<1200)
      INSERT INTO agent_session_tool_output(message_id,tool_call_id,session_id,output,created_at,updated_at)
      SELECT 'missing',i,'gone',json_quote(hex(zeroblob(4096))),1,1 FROM rows;
      PRAGMA foreign_keys = ON;
    `)
    const pages = () => sqlite.pragma('page_count', { simple: true }) as number
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
    const bytes = statSync(sqlite.name).size
    const before = pages()
    await runDatabaseUpgrade(sqlite, resolveMigrationsPath())
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(pages()).toBeLessThan(before / 2)
    expect(statSync(sqlite.name).size).toBeLessThan(bytes / 2)
  })

  it('adds mirror_enabled when upgrading a populated pre-export database', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0030_skill_mirror_export'))
    sqlite
      .prepare(`INSERT INTO agent_global_skill
      (id, name, folder_name, source, content_hash, is_enabled, created_at, updated_at)
      VALUES ('existing-skill', 'Existing skill', 'existing-skill', 'local', 'hash', 1, 1000, 2000)`)
      .run()
    sqlite.close()
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.prepare('SELECT name, mirror_enabled, is_enabled FROM agent_global_skill').all()).toEqual([
      { name: 'Existing skill', mirror_enabled: 1, is_enabled: 1 }
    ])
    sqlite.prepare('UPDATE agent_global_skill SET mirror_enabled = 0').run()
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.prepare('SELECT mirror_enabled FROM agent_global_skill').get()).toEqual({ mirror_enabled: 0 })
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })

  it('adds diagnostic history to a populated database and retains it after reopening', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline')))
    const now = Date.now()
    sqlite
      .prepare(
        'INSERT INTO user_provider (provider_id, name, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('existing', 'Existing', 'a0', now, now)

    sqlite.close()
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare('SELECT name FROM user_provider WHERE provider_id = ?').get('existing')).toEqual({
      name: 'Existing'
    })
    sqlite
      .prepare('INSERT INTO diagnostic_report (report_id, submitted_at, processing_status) VALUES (?, ?, ?)')
      .run('report-1', now, 'pending')
    sqlite.close()
    sqlite = new Database(join(tempDir, 'test.db'))
    expect(sqlite.prepare('SELECT report_id, submitted_at, processing_status FROM diagnostic_report').all()).toEqual([
      { report_id: 'report-1', submitted_at: now, processing_status: 'pending' }
    ])
    expect(String(sqlite.pragma('integrity_check', { simple: true }))).toBe('ok')
  })

  it('preserves legacy paired devices and creates durable receipts with device cascade', () => {
    sqlite.pragma('foreign_keys = ON')
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0025_remote-access'))
    const insertDevice = sqlite.prepare(`INSERT INTO api_gateway_paired_device
      (id, name, platform, token_hash, created_at, updated_at)
      VALUES (?, ?, 'ios', ?, 1000, 2000)`)
    for (const id of ['phone', 'tablet']) insertDevice.run(id, id, id)
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.prepare('SELECT * FROM api_gateway_paired_device ORDER BY id').all()).toEqual(
      ['phone', 'tablet'].map((id) => ({
        id,
        name: id,
        platform: 'ios',
        created_at: 1000,
        updated_at: 2000,
        peer_identity: null,
        configuration_grant_id: null,
        agent_grant_id: null
      }))
    )
    const insertReceipt = sqlite.prepare(`INSERT INTO remote_command
      (device_id, grant_id, command_id, method, identity_digest, status, session_id, execution_id,
       result, error, admitted_at, created_at, updated_at)
      VALUES (?, ?, 'command', 'agent.messages.send', 'digest', 'applied', 'session', 'execution',
              '{"executionId":"execution"}', NULL, 1000, 1000, 2000)`)
    insertReceipt.run('phone', 'previous-grant')
    insertReceipt.run('phone', 'current-grant')
    insertReceipt.run('tablet', 'current-grant')
    const owned = sqlite.prepare('SELECT * FROM remote_command ORDER BY device_id, grant_id').all() as Array<{
      device_id: string
    }>

    applyMigrations(db, resolveMigrationsPath())
    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare('SELECT * FROM remote_command ORDER BY device_id, grant_id').all()).toEqual(owned)
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(() => insertReceipt.run('deleted-device', 'old-grant')).toThrow('FOREIGN KEY constraint failed')
    sqlite.prepare("DELETE FROM api_gateway_paired_device WHERE id = 'phone'").run()
    expect(sqlite.prepare('SELECT * FROM remote_command').all()).toEqual(
      owned.filter((row) => row.device_id === 'tablet')
    )
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })

  /** Seed rows that exercise both `file_entry` variants plus a child reference. */
  function seedBaselineRows(): void {
    const now = Date.now()
    sqlite
      .prepare(
        `INSERT INTO file_entry (id, origin, name, ext, size, external_path, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'kept', 'png', 12, NULL, ?, ?, NULL)`
      )
      .run('11111111-1111-7111-8111-111111111111', now, now)
    sqlite
      .prepare(
        `INSERT INTO file_entry (id, origin, name, ext, size, external_path, created_at, updated_at, deleted_at)
         VALUES (?, 'external', 'linked', 'pdf', NULL, ?, ?, ?, NULL)`
      )
      .run('22222222-2222-7222-8222-222222222222', '/Users/me/linked.pdf', now, now)
    // A trashed internal row: `deleted_at` must survive the recreate too, or a
    // trashed file would silently reappear in the library after upgrading.
    sqlite
      .prepare(
        `INSERT INTO file_entry (id, origin, name, ext, size, external_path, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'trashed', 'txt', 3, NULL, ?, ?, ?)`
      )
      .run('33333333-3333-7333-8333-333333333333', now, now, now)

    sqlite
      .prepare(
        `INSERT INTO user_provider (provider_id, name, order_key, created_at, updated_at)
         VALUES ('openai', 'OpenAI', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO provider_logo_file_ref (id, file_entry_id, source_id, created_at, updated_at)
         VALUES (?, ?, 'openai', ?, ?)`
      )
      .run('44444444-4444-7444-8444-444444444444', '11111111-1111-7111-8111-111111111111', now, now)
  }

  it('classifies only proven heartbeat sessions while preserving conversation data', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0024_lying_shatterstar'))
    const now = Date.now()
    sqlite
      .prepare(`INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
      VALUES ('workspace', 'Workspace', '/tmp/heartbeat-migration', 'user', 'a0', ?, ?)`)
      .run(now, now)
    const insertSession = sqlite.prepare(`INSERT INTO agent_session
      (id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
      VALUES (?, ?, 'workspace', ?, ?, ?, ?)`)
    for (const id of ['heartbeat', 'ordinary', 'unknown', 'shared', 'unlinked']) {
      insertSession.run(id, 'heartbeat', id, now, now, now)
    }
    sqlite
      .prepare(`INSERT INTO agent_session_message (id, session_id, role, data, status, created_at, updated_at)
      VALUES ('message', 'heartbeat', 'assistant', ?, 'success', ?, ?)`)
      .run(JSON.stringify({ parts: [{ type: 'text', text: 'kept result' }] }), now, now)
    sqlite
      .prepare(`INSERT INTO job_schedule
      (id, type, name, trigger, job_input_template, catch_up_policy, created_at, updated_at)
      VALUES ('heartbeat-schedule', 'agent.task', 'heartbeat_agent-1', ?, ?, ?, ?, ?)`)
      .run(
        JSON.stringify({ kind: 'interval', ms: 60_000 }),
        JSON.stringify({ agentId: 'agent-1', prompt: '__heartbeat__' }),
        JSON.stringify({ kind: 'skip-missed' }),
        now,
        now
      )
    const insertJob = sqlite.prepare(`INSERT INTO job
      (id, type, status, queue, schedule_id, scheduled_at, input, metadata, created_at, updated_at)
      VALUES (?, 'agent.task', 'completed', 'agent', ?, ?, ?, ?, ?, ?)`)
    for (const [id, sessionId, prompt, scheduleId] of [
      ['heartbeat-run', 'heartbeat', '__heartbeat__', 'heartbeat-schedule'],
      ['ordinary-run', 'ordinary', 'summarize', null],
      ['shared-heartbeat', 'shared', '__heartbeat__', 'heartbeat-schedule'],
      ['shared-ordinary', 'shared', 'summarize', null],
      ['unlinked-heartbeat', 'unlinked', '__heartbeat__', null]
    ]) {
      insertJob.run(id, scheduleId, now, JSON.stringify({ prompt }), JSON.stringify({ sessionId }), now, now)
    }

    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare('SELECT id, type FROM agent_session ORDER BY id').all()).toEqual([
      { id: 'heartbeat', type: 'background' },
      { id: 'ordinary', type: 'conversation' },
      { id: 'shared', type: 'conversation' },
      { id: 'unknown', type: 'conversation' },
      { id: 'unlinked', type: 'conversation' }
    ])
    expect(sqlite.prepare('SELECT session_id, data FROM agent_session_message').get()).toEqual({
      session_id: 'heartbeat',
      data: '{}'
    })
    expect(sqlite.prepare('SELECT session_id, payload FROM agent_session_message_part').all()).toEqual([
      { session_id: 'heartbeat', payload: JSON.stringify({ type: 'text', text: 'kept result' }) }
    ])
    sqlite.prepare('DELETE FROM job').run()
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.prepare("SELECT type FROM agent_session WHERE id = 'heartbeat'").get()).toEqual({
      type: 'background'
    })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('widens the mcp_server install_source check to accept ai_assisted without dropping servers', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0019_colorful_gladiator'))
    const now = Date.now()
    const insert = sqlite.prepare(
      `INSERT INTO mcp_server (id, name, type, command, install_source, is_active, created_at, updated_at)
       VALUES (?, ?, 'stdio', 'npx', ?, 1, ?, ?)`
    )
    insert.run('55555555-5555-7555-8555-555555555555', 'hand-added', 'manual', now, now)
    insert.run('66666666-6666-7666-8666-666666666666', 'from-protocol', 'protocol', now, now)

    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare('SELECT name, install_source FROM mcp_server ORDER BY name').all()).toEqual([
      { name: 'from-protocol', install_source: 'protocol' },
      { name: 'hand-added', install_source: 'manual' }
    ])
    // The whole point of the migration: install_mcp_server writes this value, so
    // without it every AI-assisted install fails at insert time.
    expect(() =>
      insert.run('77777777-7777-7777-8777-777777777777', 'ai-installed', 'ai_assisted', now, now)
    ).not.toThrow()
    expect(() => insert.run('88888888-8888-7888-8888-888888888888', 'bogus', 'whatever', now, now)).toThrow()
  })

  it('carries mini_app rows through the kind rebuild and calls every pre-existing one a site', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0019_colorful_gladiator'))
    const now = Date.now()
    const insert = sqlite.prepare(
      `INSERT INTO mini_app (app_id, name, url, order_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    insert.run('com.example.alpha', 'Alpha', 'https://example.com/alpha', 'a0', now, now)
    insert.run('com.example.beta', 'Beta', 'https://example.com/beta', 'a1', now, now)

    applyMigrations(db, resolveMigrationsPath())

    // The rebuild is `INSERT … SELECT` into a new table and a `DROP`: an unqualified
    // column list, a wrong literal or a failed statement each lose every row silently.
    expect(sqlite.prepare('SELECT app_id, name, url, kind FROM mini_app ORDER BY app_id').all()).toEqual([
      { app_id: 'com.example.alpha', name: 'Alpha', url: 'https://example.com/alpha', kind: 'site' },
      { app_id: 'com.example.beta', name: 'Beta', url: 'https://example.com/beta', kind: 'site' }
    ])
    // The value the migration exists to allow, and the check that bounds it — a local
    // package is the only thing that may claim `app`.
    const typed = sqlite.prepare(
      `INSERT INTO mini_app (app_id, kind, name, url, order_key, created_at, updated_at)
       VALUES (?, ?, 'Local', 'cherry-miniapp://com.example.local/index.html', 'a2', ?, ?)`
    )
    expect(() => typed.run('com.example.local', 'app', now, now)).not.toThrow()
    expect(() => typed.run('com.example.bogus', 'webapp', now, now)).toThrow()
  })

  it('widens the ai_usage_record source_type check to accept mini-app without dropping records', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0019_colorful_gladiator'))
    const now = Date.now()
    // A REALISTIC row, because the table carries four composite identity checks: an
    // `invocation` needs a provider and model, a non-null `source_type` needs a
    // `source_id`, and `explicit` attribution needs a key id and no auth method.
    const insert = sqlite.prepare(
      `INSERT INTO ai_usage_record (id, request_id, record_kind, request_count, provider_id, model_id,
                                    source_type, source_id, source_name, modality, api_key_id,
                                    api_key_attribution, total_tokens, created_at)
       VALUES (?, ?, 'invocation', 1, 'openai', 'gpt-4o', ?, ?, ?, 'language', 'key-1', 'explicit', ?, ?)`
    )
    insert.run('99999999-9999-7999-8999-999999999999', 'req-assistant', 'assistant', 'asst-1', 'Chat', 120, now)
    insert.run('aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', 'req-agent', 'agent', 'agent-1', 'Agent', 340, now)

    applyMigrations(db, resolveMigrationsPath())

    // 37 columns copied by hand in the generated SQL — the ledger is what the user reads
    // to see what each provider cost them, so a dropped row is money that never happened.
    expect(
      sqlite
        .prepare(
          'SELECT request_id, source_type, source_name, model_id, total_tokens FROM ai_usage_record ORDER BY request_id'
        )
        .all()
    ).toEqual([
      { request_id: 'req-agent', source_type: 'agent', source_name: 'Agent', model_id: 'gpt-4o', total_tokens: 340 },
      {
        request_id: 'req-assistant',
        source_type: 'assistant',
        source_name: 'Chat',
        model_id: 'gpt-4o',
        total_tokens: 120
      }
    ])
    // `billingHook` writes exactly this value for every mini app call that reaches `finish`.
    expect(() =>
      insert.run('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', 'req-mini', 'mini-app', 'com.example.alpha', 'Alpha', 90, now)
    ).not.toThrow()
    expect(() =>
      insert.run('cccccccc-cccc-7ccc-8ccc-cccccccccccc', 'req-bogus', 'plugin', 'plugin-1', 'Plugin', 10, now)
    ).toThrow()
  })

  it('moves provider dialect overrides to their endpoints before dropping api_features', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0012_sink_endpoint_dialect'))
    const now = Date.now()
    const insert = sqlite.prepare(
      `INSERT INTO user_provider
        (provider_id, name, endpoint_configs, default_chat_endpoint, api_features, order_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    insert.run(
      'chat-relay',
      'Chat Relay',
      JSON.stringify({ 'openai-chat-completions': { baseUrl: 'https://chat.example/v1' } }),
      'openai-chat-completions',
      JSON.stringify({ streamOptions: false, developerRole: true, arrayContent: false }),
      'a0',
      now,
      now
    )
    insert.run(
      'responses-relay',
      'Responses Relay',
      null,
      'openai-responses',
      JSON.stringify({ streamOptions: false, developerRole: false }),
      'a1',
      now,
      now
    )
    insert.run(
      'anthropic-relay',
      'Anthropic Relay',
      null,
      'anthropic-messages',
      JSON.stringify({ streamOptions: false, developerRole: true }),
      'a2',
      now,
      now
    )

    applyMigrations(db, resolveMigrationsPath())

    const rows = sqlite
      .prepare('SELECT provider_id, endpoint_configs FROM user_provider ORDER BY order_key')
      .all() as Array<{ provider_id: string; endpoint_configs: string | null }>
    expect(
      rows.map((row) => [row.provider_id, row.endpoint_configs ? JSON.parse(row.endpoint_configs) : null])
    ).toEqual([
      [
        'chat-relay',
        {
          'openai-chat-completions': {
            baseUrl: 'https://chat.example/v1',
            dialect: { streamOptions: false, developerRole: true }
          }
        }
      ],
      ['responses-relay', { 'openai-responses': { dialect: { developerRole: false } } }],
      ['anthropic-relay', null]
    ])
    const columns = sqlite.pragma('table_info(user_provider)') as Array<{ name: string }>
    expect(columns.some(({ name }) => name === 'api_features')).toBe(false)
  })

  it('quarantines legacy channel sessions without changing conversation history', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0011_rare_vertigo'))
    const now = Date.now()
    sqlite
      .prepare(
        `INSERT INTO agent
           (id, type, name, instructions, order_key, created_at, updated_at)
         VALUES ('agent-channel-migration', 'claude-code', 'Agent', '', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_workspace
           (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-channel-migration', 'Workspace', '/tmp/channel-migration', 'user', 'a0', ?, ?)`
      )
      .run(now, now)
    for (const [index, sessionId] of ['session-shared', 'session-unique'].entries()) {
      sqlite
        .prepare(
          `INSERT INTO agent_session
             (id, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
           VALUES (?, 'agent-channel-migration', ?, 'workspace-channel-migration', ?, ?, ?, ?)`
        )
        .run(sessionId, sessionId, `a${index}`, now, now, now)
      sqlite
        .prepare(
          `INSERT INTO agent_session_message
             (id, session_id, role, data, status, created_at, updated_at)
           VALUES (?, ?, 'user', '{"parts":[{"type":"text","text":"private history"}]}', 'success', ?, ?)`
        )
        .run(`message-${index}`, sessionId, now, now)
    }

    const insertChannel = sqlite.prepare(
      `INSERT INTO agent_channel
         (id, type, name, agent_id, session_id, workspace, config, created_at, updated_at)
       VALUES (?, 'feishu', ?, 'agent-channel-migration', ?, '{"type":"system"}', '{}', ?, ?)`
    )
    insertChannel.run('channel-stale', 'Stale', 'session-shared', now, now - 10)
    insertChannel.run('channel-recent', 'Recent', 'session-shared', now, now)
    insertChannel.run('channel-unique', 'Unique', 'session-unique', now, now)

    applyMigrations(db, resolveMigrationsPath())

    expect(
      sqlite
        .prepare(
          `SELECT session_id, channel_id, conversation_id, is_active
           FROM agent_channel_session ORDER BY session_id`
        )
        .all()
    ).toEqual([
      {
        session_id: 'session-shared',
        channel_id: 'channel-recent',
        conversation_id: null,
        is_active: 0
      },
      {
        session_id: 'session-unique',
        channel_id: 'channel-unique',
        conversation_id: null,
        is_active: 0
      }
    ])
    expect(sqlite.prepare("SELECT count(*) AS count FROM agent_session_message WHERE role != 'root'").get()).toEqual({
      count: 2
    })
  })

  it('preserves every file_entry row and its references across the cleanup_policy recreate', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0004_fresh_roland_deschain'))
    seedBaselineRows()

    applyMigrations(db, resolveMigrationsPath())

    const rows = sqlite
      .prepare(
        `SELECT id, origin, name, ext, size, external_path, deleted_at, cleanup_policy FROM file_entry ORDER BY id`
      )
      .all() as Array<Record<string, unknown>>

    expect(rows.map((row) => row.id)).toEqual([
      '11111111-1111-7111-8111-111111111111',
      '22222222-2222-7222-8222-222222222222',
      '33333333-3333-7333-8333-333333333333'
    ])
    // Every column the recreate copied must round-trip — a column dropped from the
    // INSERT … SELECT list silently nulls it for every existing row.
    expect(rows[0]).toMatchObject({ origin: 'internal', name: 'kept', ext: 'png', size: 12, external_path: null })
    expect(rows[1]).toMatchObject({ origin: 'external', external_path: '/Users/me/linked.pdf', size: null })
    expect(rows[2]).toMatchObject({ name: 'trashed', deleted_at: expect.any(Number) })

    // Pre-existing rows predate the intent column, so they must land on the
    // conservative default: kept at zero refs, never auto-reclaimed. The opposite
    // default would hand a user's whole library to the cleanup pass on first boot.
    expect(rows.map((row) => row.cleanup_policy)).toEqual(['manual', 'manual', 'manual'])

    // The child row must still resolve. This is where the runner fix (#17569)
    // shows up on real data: before it, `DROP TABLE file_entry` cascaded every
    // ref away silently, and for this branch that meant every file then looked
    // unreferenced to the cleanup pass.
    const logoRefs = sqlite.prepare(`SELECT file_entry_id, source_id FROM provider_logo_file_ref`).all()
    expect(logoRefs).toEqual([{ file_entry_id: '11111111-1111-7111-8111-111111111111', source_id: 'openai' }])
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(String(sqlite.pragma('integrity_check', { simple: true }))).toBe('ok')
  })

  it('keeps the recreated table enforcing its constraints on new writes', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0004_fresh_roland_deschain'))
    seedBaselineRows()
    applyMigrations(db, resolveMigrationsPath())

    const now = Date.now()
    // The rebuilt table must carry the CHECKs forward, not just the columns.
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO file_entry (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
           VALUES (?, 'internal', 'bad', 'png', 1, NULL, 'bogus', ?, ?, NULL)`
        )
        .run('55555555-5555-7555-8555-555555555555', now, now)
    ).toThrow(/CHECK|constraint/i)

    // And the functional UNIQUE on lower(external_path) must survive the rename,
    // or two case-variant external entries could both be inserted.
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO file_entry (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
           VALUES (?, 'external', 'dupe', 'pdf', NULL, ?, 'manual', ?, ?, NULL)`
        )
        .run('66666666-6666-7666-8666-666666666666', '/Users/me/LINKED.pdf', now, now)
    ).toThrow(/UNIQUE|constraint/i)
  })

  it('uses the database migration completion as the cleanup-policy provenance boundary', () => {
    // Stop before 0003 adds cleanup_policy. This reproduces an rc.1 database whose one-shot
    // migration created a referenced file after the fixed journal timestamp used by the first
    // implementation of this backfill.
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0003_slow_proudstar'))
    const oldFixedCutoff = 1785514531244
    const fileCreatedAt = oldFixedCutoff + 60_000
    const migrationCompletedAt = fileCreatedAt + 60_000
    const fileEntryId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

    sqlite
      .prepare(
        `INSERT INTO file_entry
          (id, origin, name, ext, size, external_path, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'late-rc1-logo', 'png', 1, NULL, ?, ?, NULL)`
      )
      .run(fileEntryId, fileCreatedAt, fileCreatedAt)
    sqlite
      .prepare(
        `INSERT INTO user_provider (provider_id, name, order_key, created_at, updated_at)
         VALUES ('late-rc1-provider', 'Late RC1', 'a0', ?, ?)`
      )
      .run(fileCreatedAt, fileCreatedAt)
    sqlite
      .prepare(
        `INSERT INTO provider_logo_file_ref (id, file_entry_id, source_id, created_at, updated_at)
         VALUES ('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb', ?, 'late-rc1-provider', ?, ?)`
      )
      .run(fileEntryId, fileCreatedAt, fileCreatedAt)
    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt: migrationCompletedAt, version: '2.0.0', error: null }),
        migrationCompletedAt,
        migrationCompletedAt
      )

    applyMigrations(db, resolveMigrationsPath())
    new LegacyFileCleanupPolicySeeder().run(db)

    expect(sqlite.prepare(`SELECT cleanup_policy FROM file_entry WHERE id = ?`).get(fileEntryId)).toEqual({
      cleanup_policy: 'delete_when_unreferenced'
    })
  })

  it('backfills cleanup policy only for referenced files present at one-shot migration completion', () => {
    applyMigrations(db, resolveMigrationsPath())
    const migrationCompletedAt = 1785514531244
    const legacyReferenced = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
    const legacyUnreferenced = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'
    const recentReferenced = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc'
    const legacyChat = 'dddddddd-dddd-7ddd-8ddd-dddddddddddd'
    const legacyPainting = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee'
    const legacyMiniApp = 'ffffffff-ffff-7fff-8fff-ffffffffffff'
    const legacyReferencedLater = 'abababab-abab-7aba-8aba-abababababab'
    const legacyUserRetained = 'acacacac-acac-7aca-8aca-acacacacacac'
    const insertEntry = sqlite.prepare(
      `INSERT INTO file_entry
        (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
       VALUES (?, 'internal', ?, 'png', 1, NULL, 'manual', ?, ?, NULL)`
    )
    insertEntry.run(legacyReferenced, 'legacy-referenced', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertEntry.run(legacyUnreferenced, 'legacy-unreferenced', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertEntry.run(recentReferenced, 'recent-referenced', migrationCompletedAt + 1, migrationCompletedAt + 1)
    insertEntry.run(legacyChat, 'legacy-chat', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertEntry.run(legacyPainting, 'legacy-painting', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertEntry.run(legacyMiniApp, 'legacy-mini-app', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertEntry.run(
      legacyReferencedLater,
      'legacy-referenced-later',
      migrationCompletedAt - 1,
      migrationCompletedAt - 1
    )
    insertEntry.run(legacyUserRetained, 'legacy-user-retained', migrationCompletedAt - 1, migrationCompletedAt + 1)

    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt: migrationCompletedAt, version: '2.0.0', error: null }),
        migrationCompletedAt,
        migrationCompletedAt
      )

    const insertProvider = sqlite.prepare(
      `INSERT INTO user_provider (provider_id, name, order_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    insertProvider.run('legacy-provider', 'Legacy', 'a0', migrationCompletedAt - 1, migrationCompletedAt - 1)
    insertProvider.run('recent-provider', 'Recent', 'a1', migrationCompletedAt + 1, migrationCompletedAt + 1)
    insertProvider.run('later-provider', 'Later', 'a2', migrationCompletedAt + 1, migrationCompletedAt + 1)
    insertProvider.run('retained-provider', 'Retained', 'a3', migrationCompletedAt - 1, migrationCompletedAt - 1)
    const insertRef = sqlite.prepare(
      `INSERT INTO provider_logo_file_ref (id, file_entry_id, source_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    insertRef.run(
      '11111111-1111-7111-8111-111111111111',
      legacyReferenced,
      'legacy-provider',
      migrationCompletedAt - 1,
      migrationCompletedAt - 1
    )
    insertRef.run(
      '22222222-2222-7222-8222-222222222222',
      recentReferenced,
      'recent-provider',
      migrationCompletedAt + 1,
      migrationCompletedAt + 1
    )
    insertRef.run(
      '23232323-2323-7323-8323-232323232323',
      legacyReferencedLater,
      'later-provider',
      migrationCompletedAt + 1,
      migrationCompletedAt + 1
    )
    insertRef.run(
      '24242424-2424-7424-8424-242424242424',
      legacyUserRetained,
      'retained-provider',
      migrationCompletedAt - 1,
      migrationCompletedAt - 1
    )

    sqlite
      .prepare(
        `INSERT INTO topic (id, name, order_key, last_activity_at, created_at, updated_at)
         VALUES ('33333333-3333-7333-8333-333333333333', 'Legacy topic', 'a0', ?, ?, ?)`
      )
      .run(migrationCompletedAt - 1, migrationCompletedAt - 1, migrationCompletedAt - 1)
    sqlite
      .prepare(
        `INSERT INTO message
          (id, parent_id, topic_id, role, data, status, created_at, updated_at)
         VALUES
          ('44444444-4444-7444-8444-444444444444', NULL, '33333333-3333-7333-8333-333333333333',
           'root', '{"parts":[]}', 'success', ?, ?),
          ('55555555-5555-7555-8555-555555555555', '44444444-4444-7444-8444-444444444444',
           '33333333-3333-7333-8333-333333333333', 'user', '{"parts":[]}', 'success', ?, ?)`
      )
      .run(migrationCompletedAt - 1, migrationCompletedAt - 1, migrationCompletedAt - 1, migrationCompletedAt - 1)
    sqlite
      .prepare(
        `INSERT INTO chat_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at)
         VALUES ('66666666-6666-7666-8666-666666666666', ?, '55555555-5555-7555-8555-555555555555',
                 'attachment', ?, ?)`
      )
      .run(legacyChat, migrationCompletedAt - 1, migrationCompletedAt - 1)

    sqlite
      .prepare(
        `INSERT INTO painting (id, provider_id, prompt, order_key, created_at, updated_at)
         VALUES ('77777777-7777-7777-8777-777777777777', 'legacy-provider', 'Legacy painting', 'a0', ?, ?)`
      )
      .run(migrationCompletedAt - 1, migrationCompletedAt - 1)
    sqlite
      .prepare(
        `INSERT INTO painting_file_ref (id, file_entry_id, source_id, role, created_at, updated_at)
         VALUES ('88888888-8888-7888-8888-888888888888', ?, '77777777-7777-7777-8777-777777777777',
                 'output', ?, ?)`
      )
      .run(legacyPainting, migrationCompletedAt - 1, migrationCompletedAt - 1)

    sqlite
      .prepare(
        `INSERT INTO mini_app (app_id, name, url, status, order_key, created_at, updated_at)
         VALUES ('legacy-mini-app', 'Legacy mini app', 'https://example.com', 'enabled', 'a0', ?, ?)`
      )
      .run(migrationCompletedAt - 1, migrationCompletedAt - 1)
    sqlite
      .prepare(
        `INSERT INTO mini_app_logo_file_ref (id, file_entry_id, source_id, created_at, updated_at)
         VALUES ('99999999-9999-7999-8999-999999999999', ?, 'legacy-mini-app', ?, ?)`
      )
      .run(legacyMiniApp, migrationCompletedAt - 1, migrationCompletedAt - 1)

    new LegacyFileCleanupPolicySeeder().run(db)

    expect(sqlite.prepare(`SELECT name, cleanup_policy FROM file_entry ORDER BY name`).all()).toEqual([
      { name: 'legacy-chat', cleanup_policy: 'delete_when_unreferenced' },
      { name: 'legacy-mini-app', cleanup_policy: 'delete_when_unreferenced' },
      { name: 'legacy-painting', cleanup_policy: 'delete_when_unreferenced' },
      { name: 'legacy-referenced', cleanup_policy: 'delete_when_unreferenced' },
      { name: 'legacy-referenced-later', cleanup_policy: 'manual' },
      { name: 'legacy-unreferenced', cleanup_policy: 'manual' },
      { name: 'legacy-user-retained', cleanup_policy: 'manual' },
      { name: 'recent-referenced', cleanup_policy: 'manual' }
    ])
  })

  it('backfills durable refs for agent-session attachments imported after schema migrations', () => {
    // The one-shot v1 -> v2 importer runs after schema migrations. In particular,
    // 0006 has already attempted its populated-table backfill before AgentsMigrator
    // inserts these messages, so the boot seeder must close that ordering gap.
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0042_agent_history_artifacts_and_mcp'))
    const now = Date.now()
    const fileEntryId = '77777777-7777-7777-8777-777777777777'
    const messageId = '88888888-8888-4888-8888-888888888888'

    sqlite
      .prepare(
        `INSERT INTO file_entry
          (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'report', 'pdf', 12, NULL, 'manual', ?, ?, NULL)`
      )
      .run(fileEntryId, now, now)
    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt: now + 1, version: '2.0.0', error: null }),
        now + 1,
        now + 1
      )
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-attachment-migrate', 'Workspace', '/tmp/attachment-migrate', 'user', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('session-attachment-migrate', 'Session', 'workspace-attachment-migrate', 'a0', ?, ?, ?)`
      )
      .run(now, now, now)

    const filePart = {
      type: 'file',
      url: 'file:///old/location/report.pdf',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      providerMetadata: { cherry: { fileEntryId } }
    }
    const missingPart = {
      ...filePart,
      filename: 'missing.pdf',
      providerMetadata: { cherry: { fileEntryId: '99999999-9999-7999-8999-999999999999' } }
    }
    insertPrePartStorageRoot('session-attachment-migrate')
    sqlite
      .prepare(
        `INSERT INTO agent_session_message
          (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES (?, 'session-attachment-migrate', (SELECT id FROM agent_session_message WHERE session_id = 'session-attachment-migrate' AND role = 'root'), 'user', ?, '', 'success', ?, ?)`
      )
      .run(messageId, JSON.stringify({ parts: [filePart, filePart, missingPart] }), now, now)

    expect(sqlite.prepare(`SELECT count(*) AS count FROM agent_session_message_file_ref`).get()).toEqual({ count: 0 })
    applyMigrations(db, resolveMigrationsPath())
    new LegacyFileCleanupPolicySeeder().run(db)

    const refs = sqlite
      .prepare(
        `SELECT id, file_entry_id, source_id, role
         FROM agent_session_message_file_ref
         ORDER BY file_entry_id`
      )
      .all() as Array<{ id: string; file_entry_id: string; source_id: string; role: string }>
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({ file_entry_id: fileEntryId, source_id: messageId, role: 'attachment' })
    expect(refs[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(sqlite.prepare(`SELECT cleanup_policy FROM file_entry WHERE id = ?`).get(fileEntryId)).toEqual({
      cleanup_policy: 'delete_when_unreferenced'
    })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('does not backfill agent attachments when the source message changed after migration', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0042_agent_history_artifacts_and_mcp'))
    const now = Date.now()
    const completedAt = now + 1
    const fileEntryId = '56565656-5656-4565-8565-565656565656'
    const messageId = '67676767-6767-4676-8676-676767676767'

    sqlite
      .prepare(
        `INSERT INTO file_entry
          (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'updated-agent-report', 'pdf', 12, NULL, 'manual', ?, ?, NULL)`
      )
      .run(fileEntryId, now, now)
    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt, version: '2.0.0', error: null }),
        completedAt,
        completedAt
      )
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-agent-updated', 'Workspace', '/tmp/agent-updated', 'user', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('session-agent-updated', 'Session', 'workspace-agent-updated', 'a0', ?, ?, ?)`
      )
      .run(now, now, now)
    insertPrePartStorageRoot('session-agent-updated')
    sqlite
      .prepare(
        `INSERT INTO agent_session_message
          (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES (?, 'session-agent-updated', (SELECT id FROM agent_session_message WHERE session_id = 'session-agent-updated' AND role = 'root'), 'user', ?, '', 'success', ?, ?)`
      )
      .run(
        messageId,
        JSON.stringify({
          parts: [{ type: 'file', providerMetadata: { cherry: { fileEntryId } } }]
        }),
        now,
        completedAt + 1
      )

    applyMigrations(db, resolveMigrationsPath())
    new LegacyFileCleanupPolicySeeder().run(db)

    expect(sqlite.prepare(`SELECT count(*) AS count FROM agent_session_message_file_ref`).get()).toEqual({ count: 0 })
    expect(sqlite.prepare(`SELECT cleanup_policy FROM file_entry WHERE id = ?`).get(fileEntryId)).toEqual({
      cleanup_policy: 'manual'
    })
  })

  it('does not classify an existing agent ref as legacy when its message was created after migration', () => {
    applyMigrations(db, resolveMigrationsPath())
    const completedAt = Date.now() + 1
    const fileEntryId = '78787878-7878-4787-8787-787878787878'
    const messageId = '89898989-8989-4898-8989-898989898989'
    const refId = '9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a'

    sqlite
      .prepare(
        `INSERT INTO file_entry
          (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'post-boundary-agent', 'pdf', 12, NULL, 'manual', ?, ?, NULL)`
      )
      .run(fileEntryId, completedAt - 1, completedAt - 1)
    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt, version: '2.0.0', error: null }),
        completedAt,
        completedAt
      )
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-agent-existing-ref', 'Workspace', '/tmp/agent-existing-ref', 'user', 'a0', ?, ?)`
      )
      .run(completedAt + 10, completedAt + 10)
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('session-agent-existing-ref', 'Session', 'workspace-agent-existing-ref', 'a0', ?, ?, ?)`
      )
      .run(completedAt + 10, completedAt + 10, completedAt + 10)
    seedSessionRoot(db, 'session-agent-existing-ref')
    sqlite
      .prepare(
        `INSERT INTO agent_session_message
          (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES (?, 'session-agent-existing-ref', (SELECT id FROM agent_session_message WHERE session_id = 'session-agent-existing-ref' AND role = 'root'), 'user', ?, '', 'success', ?, ?)`
      )
      .run(messageId, JSON.stringify({ parts: [] }), completedAt + 10, completedAt + 10)
    sqlite
      .prepare(
        `INSERT INTO agent_session_message_file_ref
          (id, file_entry_id, source_id, role, created_at, updated_at)
         VALUES (?, ?, ?, 'attachment', ?, ?)`
      )
      .run(refId, fileEntryId, messageId, completedAt - 1, completedAt - 1)

    new LegacyFileCleanupPolicySeeder().run(db)

    expect(sqlite.prepare(`SELECT cleanup_policy FROM file_entry WHERE id = ?`).get(fileEntryId)).toEqual({
      cleanup_policy: 'manual'
    })
  })

  it('rolls back the agent reference backfill when the coupled cleanup-policy update fails', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0042_agent_history_artifacts_and_mcp'))
    const now = Date.now()
    const fileEntryId = '12121212-1212-7121-8121-121212121212'
    const messageId = '34343434-3434-4343-8343-343434343434'

    sqlite
      .prepare(
        `INSERT INTO file_entry
          (id, origin, name, ext, size, external_path, cleanup_policy, created_at, updated_at, deleted_at)
         VALUES (?, 'internal', 'rollback-report', 'pdf', 12, NULL, 'manual', ?, ?, NULL)`
      )
      .run(fileEntryId, now, now)
    sqlite
      .prepare(
        `INSERT INTO app_state (key, value, description, created_at, updated_at)
         VALUES ('migration_v2_status', ?, NULL, ?, ?)`
      )
      .run(
        JSON.stringify({ status: 'completed', completedAt: now + 1, version: '2.0.0', error: null }),
        now + 1,
        now + 1
      )
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-cleanup-rollback', 'Workspace', '/tmp/cleanup-rollback', 'user', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('session-cleanup-rollback', 'Session', 'workspace-cleanup-rollback', 'a0', ?, ?, ?)`
      )
      .run(now, now, now)
    insertPrePartStorageRoot('session-cleanup-rollback')
    sqlite
      .prepare(
        `INSERT INTO agent_session_message
          (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES (?, 'session-cleanup-rollback', (SELECT id FROM agent_session_message WHERE session_id = 'session-cleanup-rollback' AND role = 'root'), 'user', ?, '', 'success', ?, ?)`
      )
      .run(
        messageId,
        JSON.stringify({
          parts: [
            {
              type: 'file',
              providerMetadata: { cherry: { fileEntryId } }
            }
          ]
        }),
        now,
        now
      )
    applyMigrations(db, resolveMigrationsPath())
    sqlite.exec(`
      CREATE TRIGGER reject_cleanup_policy_update
      BEFORE UPDATE OF cleanup_policy ON file_entry
      WHEN NEW.id = '${fileEntryId}'
      BEGIN
        SELECT RAISE(ABORT, 'forced cleanup-policy failure');
      END;
    `)

    expect(() => new LegacyFileCleanupPolicySeeder().run(db)).toThrow()
    expect(sqlite.prepare(`SELECT count(*) AS count FROM agent_session_message_file_ref`).get()).toEqual({ count: 0 })
    expect(sqlite.prepare(`SELECT cleanup_policy FROM file_entry WHERE id = ?`).get(fileEntryId)).toEqual({
      cleanup_policy: 'manual'
    })
  })

  it('enables existing skills globally without changing per-agent preferences', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0008_abnormal_may_parker'))
    const now = Date.now()
    sqlite
      .prepare(
        `INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
         VALUES ('agent-skill-migrate', 'claude-code', 'Agent', '', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_global_skill
          (id, name, folder_name, source, tags, content_hash, is_enabled, created_at, updated_at)
         VALUES ('skill-migrate', 'Skill', 'skill', 'local', '[]', 'hash', 0, ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_skill (agent_id, skill_id, is_enabled, created_at, updated_at)
         VALUES ('agent-skill-migrate', 'skill-migrate', 1, ?, ?)`
      )
      .run(now, now)

    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare(`SELECT is_enabled FROM agent_global_skill WHERE id = 'skill-migrate'`).get()).toEqual({
      is_enabled: 1
    })
    expect(sqlite.prepare(`SELECT is_enabled FROM agent_skill WHERE skill_id = 'skill-migrate'`).get()).toEqual({
      is_enabled: 1
    })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('preserves populated prompts when adding visibility and bindings', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0015_chief_morgan_stark'))
    sqlite
      .prepare(
        `INSERT INTO prompt (id, title, content, order_key, created_at, updated_at)
         VALUES
          ('prompt-migrate-one', 'First title', 'First content', 'a0', 101, 201),
          ('prompt-migrate-two', 'Second title', 'Second content', 'a1', 102, 202)`
      )
      .run()

    applyMigrations(db, resolveMigrationsPath())

    expect(
      sqlite
        .prepare(
          `SELECT id, title, content, visibility, order_key, created_at, updated_at FROM prompt ORDER BY order_key`
        )
        .all()
    ).toEqual([
      {
        id: 'prompt-migrate-one',
        title: 'First title',
        content: 'First content',
        visibility: 'global',
        order_key: 'a0',
        created_at: 101,
        updated_at: 201
      },
      {
        id: 'prompt-migrate-two',
        title: 'Second title',
        content: 'Second content',
        visibility: 'global',
        order_key: 'a1',
        created_at: 102,
        updated_at: 202
      }
    ])

    const tableDefinitions = sqlite
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('prompt', 'prompt_binding')`)
      .all() as Array<{ name: string; sql: string }>
    expect(tableDefinitions.find((table) => table.name === 'prompt')?.sql).toContain('prompt_visibility_check')
    expect(tableDefinitions.find((table) => table.name === 'prompt_binding')?.sql).toContain(
      'prompt_binding_target_type_check'
    )
    expect(
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('prompt', 'prompt_binding')`)
        .all()
        .map((row) => (row as { name: string }).name)
    ).toEqual(
      expect.arrayContaining([
        'prompt_order_key_idx',
        'prompt_binding_target_idx',
        'prompt_binding_target_order_key_idx'
      ])
    )
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('moves legacy sticky session pointers into the constrained relation', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0005_slow_obadiah_stane'))
    const now = Date.now()
    sqlite
      .prepare(
        `INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
         VALUES ('agent-task-migrate', 'claude-code', 'Agent', '', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-task-migrate', 'Workspace', '/tmp/task-migrate', 'user', 'a0', ?, ?)`
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, agent_id, name, workspace_id, order_key, created_at, updated_at)
         VALUES ('session-task-migrate', 'agent-task-migrate', 'Session', 'workspace-task-migrate', 'a0', ?, ?)`
      )
      .run(now, now)

    const legacyReuse = JSON.stringify({ reuse: { enabled: true, sessionId: 'session-task-migrate', revision: 3 } })
    const template = JSON.stringify({ agentId: 'agent-task-migrate', prompt: 'test', timeoutMinutes: 0 })
    const trigger = JSON.stringify({ kind: 'interval', ms: 60_000 })
    const catchUpPolicy = JSON.stringify({ kind: 'skip-missed' })
    for (const [id, name, updatedAt] of [
      ['schedule-old', 'old', now],
      ['schedule-new', 'new', now + 1]
    ]) {
      sqlite
        .prepare(
          `INSERT INTO job_schedule
            (id, type, name, trigger, job_input_template, enabled, catch_up_policy, metadata, created_at, updated_at)
           VALUES (?, 'agent.task', ?, ?, ?, 0, ?, ?, ?, ?)`
        )
        .run(id, name, trigger, template, catchUpPolicy, legacyReuse, now, updatedAt)
    }

    // JSON columns predate shape validation and can contain hand-edited or
    // damaged text. One corrupt schedule must not brick the whole upgrade.
    sqlite
      .prepare(
        `INSERT INTO job_schedule
          (id, type, name, trigger, job_input_template, enabled, catch_up_policy, metadata, created_at, updated_at)
         VALUES ('schedule-bad-template', 'agent.task', 'bad-template', ?, '{broken', 0, ?, ?, ?, ?)`
      )
      .run(trigger, catchUpPolicy, legacyReuse, now, now + 2)
    sqlite
      .prepare(
        `INSERT INTO job_schedule
          (id, type, name, trigger, job_input_template, enabled, catch_up_policy, metadata, created_at, updated_at)
         VALUES ('schedule-bad-metadata', 'agent.task', 'bad-metadata', ?, ?, 0, ?, '{broken', ?, ?)`
      )
      .run(trigger, template, catchUpPolicy, now, now + 3)

    applyMigrations(db, resolveMigrationsPath())

    // 0061 moves the binding from agent_session.task_id into agent_task_conversation.
    const links = () =>
      sqlite
        .prepare(
          `SELECT task_id, is_bound, has_delivered FROM agent_task_conversation WHERE session_id = 'session-task-migrate'`
        )
        .all()
    expect(links()).toEqual([{ task_id: 'schedule-new', is_bound: 1, has_delivered: 0 }])
    expect(sqlite.prepare(`SELECT task_id FROM agent_session WHERE id = 'session-task-migrate'`).get()).toEqual({
      task_id: null
    })
    const metadata = sqlite
      .prepare(`SELECT id, metadata FROM job_schedule WHERE id IN ('schedule-old', 'schedule-new') ORDER BY id`)
      .all() as Array<{ id: string; metadata: string }>
    expect(metadata.map((row) => JSON.parse(row.metadata))).toEqual([
      { reuse: { enabled: true, revision: 3 } },
      { reuse: { enabled: true, revision: 3 } }
    ])

    // Each task binds at most one conversation; deleting the schedule drops its links and keeps the session.
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('session-duplicate-binding', 'agent-task-migrate', 'Duplicate', 'workspace-task-migrate', 'a1', 1, ?, ?)`
      )
      .run(now, now)
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO agent_task_conversation (task_id, session_id, is_bound, created_at, updated_at)
           VALUES ('schedule-new', 'session-duplicate-binding', 1, ?, ?)`
        )
        .run(now, now)
    ).toThrow(/UNIQUE/i)
    sqlite.prepare(`DELETE FROM job_schedule WHERE id = 'schedule-new'`).run()
    expect(links()).toEqual([])
    expect(sqlite.prepare(`SELECT id FROM agent_session WHERE id = 'session-task-migrate'`).get()).toEqual({
      id: 'session-task-migrate'
    })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('backfills cancel_requested_at from updated_at only for cancel-requested job rows', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0020_wooden_fat_cobra'))
    const now = Date.now()
    const insert = sqlite.prepare(
      `INSERT INTO job
        (id, type, status, priority, queue, scheduled_at, started_at, finished_at, attempt, max_attempts, input, cancel_requested, metadata, created_at, updated_at)
       VALUES (?, 'agent.task', ?, 0, 'agent.task', ?, ?, ?, 0, 1, '{}', ?, '{}', ?, ?)`
    )
    // Leftover cancel-requested running row: the cancel tx was its last write,
    // so updated_at approximates the request time the new column records.
    insert.run('job-leftover', 'running', now - 9_000, now - 8_000, null, 1, now - 9_000, now - 5_000)
    // Live-cancelled terminal row: settled at updated_at.
    insert.run('job-cancelled', 'cancelled', now - 20_000, now - 19_000, now - 15_000, 1, now - 20_000, now - 15_000)
    // Terminal row whose updated_at was bumped by a post-terminal no-op cancel:
    // the backfill must cap at finished_at, not adopt the later bump.
    insert.run('job-noop-bumped', 'cancelled', now - 50_000, now - 49_000, now - 40_000, 1, now - 50_000, now - 10_000)
    insert.run('job-completed', 'completed', now - 30_000, now - 29_000, now - 25_000, 0, now - 30_000, now - 25_000)

    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare(`SELECT id, cancel_requested_at FROM job ORDER BY id`).all()).toEqual([
      { id: 'job-cancelled', cancel_requested_at: now - 15_000 },
      { id: 'job-completed', cancel_requested_at: null },
      { id: 'job-leftover', cancel_requested_at: now - 5_000 },
      { id: 'job-noop-bumped', cancel_requested_at: now - 40_000 }
    ])
  })

  it('backfills conversation activity from message phases without losing populated rows', () => {
    // Pinned to the 0007 backfill migration: the default tip baseline would drift
    // forward past it once a later migration exists, and the NOT NULL
    // last_activity_at recreate would reject the seed rows below.
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0007_flimsy_mentor'))

    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('workspace-activity', 'Workspace', '/tmp/activity', 'user', 'a0', 100, 100)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, created_at, updated_at)
         VALUES ('session-activity', 'Session', 'workspace-activity', 'a0', 100, 1000)`
      )
      .run()
    for (const row of [
      ['asm-user', 'user', 'success', 250, 900],
      ['asm-assistant', 'assistant', 'success', 350, 650],
      ['asm-pending', 'assistant', 'pending', 400, 1200],
      ['asm-system', 'system', 'success', 950, 950]
    ] as const) {
      sqlite
        .prepare(
          `INSERT INTO agent_session_message
            (id, session_id, role, data, searchable_text, status, created_at, updated_at)
           VALUES (?, 'session-activity', ?, '{"parts":[]}', '', ?, ?, ?)`
        )
        .run(...row)
    }
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, name, workspace_id, order_key, created_at, updated_at)
         VALUES ('session-empty-activity', 'Empty Session', 'workspace-activity', 'a1', 125, 1000)`
      )
      .run()

    sqlite
      .prepare(
        `INSERT INTO topic (id, name, order_key, created_at, updated_at)
         VALUES ('topic-activity', 'Topic', 'a0', 100, 900)`
      )
      .run()
    for (const row of [
      ['message-root', null, 'root', 'success', 100, 100],
      ['message-user', 'message-root', 'user', 'success', 200, 800],
      ['message-assistant', 'message-user', 'assistant', 'success', 300, 700],
      ['message-pending', 'message-assistant', 'assistant', 'pending', 400, 1200],
      ['message-system', 'message-assistant', 'system', 'success', 900, 900]
    ] as const) {
      sqlite
        .prepare(
          `INSERT INTO message
            (id, parent_id, topic_id, role, data, searchable_text, status, siblings_group_id, created_at, updated_at, deleted_at)
           VALUES (?, ?, 'topic-activity', ?, '{"parts":[]}', '', ?, 0, ?, ?, NULL)`
        )
        .run(...row)
    }
    sqlite
      .prepare(
        `INSERT INTO message
          (id, parent_id, topic_id, role, data, searchable_text, status, siblings_group_id, created_at, updated_at, deleted_at)
         VALUES ('message-deleted', 'message-assistant', 'topic-activity', 'assistant', '{"parts":[]}', '', 'success', 0, 500, 2000, 2000)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO topic (id, name, order_key, created_at, updated_at)
         VALUES ('topic-empty-activity', 'Empty Topic', 'a1', 125, 900)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO topic (id, name, order_key, created_at, updated_at)
         VALUES ('topic-deleted-only-activity', 'Deleted History Topic', 'a2', 150, 900)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO message
          (id, parent_id, topic_id, role, data, searchable_text, status, siblings_group_id, created_at, updated_at, deleted_at)
         VALUES
          ('deleted-only-root', NULL, 'topic-deleted-only-activity', 'root', '{"parts":[]}', '', 'success', 0, 150, 150, NULL),
          ('deleted-only-user', 'deleted-only-root', 'topic-deleted-only-activity', 'user', '{"parts":[]}', '', 'success', 0, 550, 3000, 3000),
          ('deleted-only-assistant', 'deleted-only-user', 'topic-deleted-only-activity', 'assistant', '{"parts":[]}', '', 'success', 0, 600, 4000, 4000)`
      )
      .run()

    applyMigrations(db, resolveMigrationsPath())

    expect(sqlite.prepare(`SELECT last_activity_at FROM topic WHERE id = 'topic-activity'`).get()).toEqual({
      last_activity_at: 700
    })
    expect(sqlite.prepare(`SELECT last_activity_at FROM agent_session WHERE id = 'session-activity'`).get()).toEqual({
      last_activity_at: 650
    })
    expect(
      sqlite.prepare(`SELECT last_activity_at FROM agent_session WHERE id = 'session-empty-activity'`).get()
    ).toEqual({ last_activity_at: 125 })
    expect(sqlite.prepare(`SELECT last_activity_at FROM topic WHERE id = 'topic-empty-activity'`).get()).toEqual({
      last_activity_at: 125
    })
    expect(sqlite.prepare(`SELECT last_activity_at FROM topic WHERE id = 'topic-deleted-only-activity'`).get()).toEqual(
      { last_activity_at: 600 }
    )
    expect(sqlite.prepare(`SELECT count(*) AS count FROM message WHERE topic_id = 'topic-activity'`).get()).toEqual({
      count: 6
    })
    expect(
      sqlite
        .prepare(
          `SELECT count(*) AS count FROM agent_session_message WHERE session_id = 'session-activity' AND role != 'root'`
        )
        .get()
    ).toEqual({ count: 4 })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(String(sqlite.pragma('integrity_check', { simple: true }))).toBe('ok')
  })
  it('preserves pre-avatar chat data and refs while adding avatar ownership and the author role', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0036_assistant_avatar'))
    const emoji = '👩🏽‍💻'
    sqlite
      .prepare(
        'INSERT INTO assistant (id, name, emoji, settings, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('avatar-owner', 'Author', emoji, '{}', 'a0', 101, 202)
    sqlite
      .prepare(
        'INSERT INTO topic (id, name, assistant_id, order_key, last_activity_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('avatar-topic', 'History', 'avatar-owner', 'a0', 303, 101, 303)
    sqlite
      .prepare(
        'INSERT INTO message (id, topic_id, parent_id, role, data, searchable_text, status, siblings_group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('avatar-root', 'avatar-topic', null, 'root', '{"parts":[]}', '', 'success', 0, 101, 101)
    const parts = JSON.stringify({
      parts: [
        {
          type: 'file',
          mediaType: 'image/webp',
          url: 'file:///legacy/image.webp',
          providerMetadata: { cherry: { fileEntryId: 'avatar-file-1' } }
        },
        {
          type: 'tool-fetch',
          state: 'output-available',
          toolCallId: 'call',
          input: {},
          output: { $persistedToolOutput: { fileEntryId: 'avatar-file-2' } }
        }
      ]
    })
    sqlite
      .prepare(
        'INSERT INTO message (id, topic_id, parent_id, role, data, message_snapshot, searchable_text, status, siblings_group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'avatar-message',
        'avatar-topic',
        'avatar-root',
        'assistant',
        parts,
        JSON.stringify({ id: 'avatar-owner', name: 'Author', emoji, model: { id: 'm', name: 'M', provider: 'p' } }),
        'legacy bytes',
        'success',
        0,
        202,
        303
      )
    const insertFile = sqlite.prepare(
      "INSERT INTO file_entry (id, origin, name, ext, size, cleanup_policy, created_at, updated_at) VALUES (?, 'internal', 'image', 'webp', 3, 'delete_when_unreferenced', 100, 200)"
    )
    insertFile.run('avatar-file-1')
    insertFile.run('avatar-file-2')
    const insertRef = sqlite.prepare(
      'INSERT INTO chat_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, 111, 222)'
    )
    insertRef.run('legacy-attachment', 'avatar-file-1', 'avatar-message', 'attachment')
    insertRef.run('legacy-output', 'avatar-file-2', 'avatar-message', 'tool_output')
    const tables = ['assistant', 'topic', 'message', 'file_entry', 'chat_message_file_ref']
    const before = tables.map((table) => sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY id').all())
    sqlite.close()
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, resolveMigrationsPath())
    const expected = tables.map((table, index) =>
      table === 'topic'
        ? before[index].map((row) => ({ ...(row as Record<string, unknown>), group_id: null }))
        : before[index]
    )
    expect(tables.map((table) => sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY id').all())).toEqual(expected)
    expect(sqlite.prepare('SELECT hex(emoji) AS bytes FROM assistant').get()).toEqual({
      bytes: Buffer.from(emoji).toString('hex').toUpperCase()
    })
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
    const authorRef = sqlite.prepare(
      "INSERT INTO chat_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at) VALUES (?, ?, 'avatar-message', ?, 333, 444)"
    )
    authorRef.run('frozen-avatar', 'avatar-file-1', 'author_avatar')
    expect(() => authorRef.run('illegal', 'avatar-file-1', 'bad_role')).toThrow(/CHECK/)
    expect(() => authorRef.run('duplicate', 'avatar-file-1', 'author_avatar')).toThrow(/UNIQUE/)
    expect(() => authorRef.run('missing-file', 'missing', 'author_avatar')).toThrow(/FOREIGN KEY/)
    const ownerRef = sqlite.prepare(
      'INSERT INTO assistant_avatar_file_ref (id, file_entry_id, source_id, created_at, updated_at) VALUES (?, ?, ?, 333, 444)'
    )
    expect(() => ownerRef.run('missing-file', 'absent', 'avatar-owner')).toThrow(/FOREIGN KEY/)
    ownerRef.run('owner-slot', 'avatar-file-1', 'avatar-owner')
    expect(() => ownerRef.run('duplicate-slot', 'avatar-file-2', 'avatar-owner')).toThrow(/UNIQUE/)
    expect(() => ownerRef.run('missing-owner', 'avatar-file-1', 'absent')).toThrow(/FOREIGN KEY/)
    for (const [table, indexes] of [
      ['assistant_avatar_file_ref', ['aafr_entry_id_idx', 'aafr_source_id_idx']],
      ['chat_message_file_ref', ['cmfr_entry_id_idx', 'cmfr_source_id_idx', 'cmfr_unique_idx']]
    ] as const) {
      const actual = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name")
        .all(table)
      expect(actual).toEqual([...indexes].sort().map((name) => ({ name })))
      const fks = sqlite.pragma('foreign_key_list(' + table + ')') as Array<{ table: string; on_delete: string }>
      expect(
        fks.map((fk) => ({ table: fk.table, on_delete: fk.on_delete })).sort((a, b) => a.table.localeCompare(b.table))
      ).toEqual([
        { table: table === 'assistant_avatar_file_ref' ? 'assistant' : 'file_entry', on_delete: 'CASCADE' },
        { table: table === 'assistant_avatar_file_ref' ? 'file_entry' : 'message', on_delete: 'CASCADE' }
      ])
    }
    const after = tables.map((table) => sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY id').all())
    applyMigrations(db, resolveMigrationsPath())
    expect(tables.map((table) => sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY id').all())).toEqual(after)
    expect(sqlite.prepare('SELECT count(*) AS n FROM assistant_avatar_file_ref').get()).toEqual({ n: 1 })
    sqlite.prepare("DELETE FROM assistant WHERE id='avatar-owner'").run()
    expect(sqlite.prepare('SELECT * FROM assistant_avatar_file_ref').all()).toEqual([])
    expect(sqlite.prepare('SELECT count(*) AS n FROM chat_message_file_ref').get()).toEqual({ n: 3 })
    sqlite.prepare("DELETE FROM file_entry WHERE id='avatar-file-2'").run()
    expect(sqlite.prepare('SELECT count(*) AS n FROM chat_message_file_ref').get()).toEqual({ n: 2 })
    sqlite.prepare("DELETE FROM message WHERE id='avatar-message'").run()
    expect(sqlite.prepare('SELECT * FROM chat_message_file_ref').all()).toEqual([])
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
  it('migrates populated agent avatar ownership and message references', () => {
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0037_agent_avatar'))
    sqlite.exec(`INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at) VALUES ('agent', 'claude-code', 'Agent', '', 'a0', 1, 1);
      INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at) VALUES ('ws', 'Workspace', '/tmp/ws', 'user', 'a0', 1, 1);
      INSERT INTO agent_session (id, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at) VALUES ('session', 'agent', 'Session', 'ws', 'a0', 1, 1, 1);
      INSERT INTO agent_session_message (id, session_id, role, data, status, created_at, updated_at) VALUES ('message', 'session', 'assistant', '{"parts":[]}', 'success', 1, 1);
      INSERT INTO file_entry (id, origin, name, ext, size, cleanup_policy, created_at, updated_at) VALUES ('file', 'internal', 'image', 'webp', 3, 'delete_when_unreferenced', 1, 1);
      INSERT INTO agent_session_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at) VALUES ('attachment', 'file', 'message', 'attachment', 1, 1);`)
    applyMigrations(db, resolveMigrationsPath())
    expect(sqlite.prepare('SELECT role FROM agent_session_message_file_ref').all()).toEqual([{ role: 'attachment' }])
    sqlite.exec(`INSERT INTO agent_avatar_file_ref (id, file_entry_id, source_id, created_at, updated_at) VALUES ('slot', 'file', 'agent', 1, 1);
      INSERT INTO agent_session_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at) VALUES ('author', 'file', 'message', 'author_avatar', 1, 1);`)
    expect(() =>
      sqlite.exec(
        "INSERT INTO agent_avatar_file_ref (id, file_entry_id, source_id, created_at, updated_at) VALUES ('duplicate', 'file', 'agent', 1, 1)"
      )
    ).toThrow(/UNIQUE/)
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
  })
})
