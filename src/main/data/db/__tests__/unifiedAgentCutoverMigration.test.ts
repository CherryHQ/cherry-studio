import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { runMigrations } from '@data/db/runMigrations'
import type { DbType } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { artifactService } from '@data/services/ArtifactService'
import { relocateSystemWorkspaces } from '@main/ai/agentSession/relocateSystemWorkspaces'
import { prepareAgentSessionWorkspaceDirectory } from '@main/ai/runtime/agentSessionWorkspace'
import { AgentConfigurationSchema } from '@shared/data/api/schemas/agents'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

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

describe('Migration 0073 atomic cutover (assistants/topics/messages -> unified system-workspace sessions)', () => {
  let tempDir: string
  let sqlite: Database.Database
  let db: DbType

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cs-cutover-0073-'))
    sqlite = new Database(join(tempDir, 'test.db'))
    db = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(db, baselineMigrationsFolder(join(tempDir, 'baseline'), '0074_unified_agent_session_cutover'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      sqlite.close()
    } catch {
      // ignore if already closed by test
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function seedBaseCatalog(): { providerId: string; modelId: string } {
    const providerId = 'wire'
    const modelId = 'wire::gpt-5'
    sqlite
      .prepare(
        `INSERT INTO user_provider (provider_id, name, is_enabled, order_key, endpoint_configs, default_chat_endpoint, created_at, updated_at)
         VALUES (?, 'Wire', 1, 'a0', ?, ?, 1, 1)`
      )
      .run(
        providerId,
        JSON.stringify({ [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://wire.test/v1' } }),
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )
    sqlite
      .prepare(
        `INSERT INTO user_model (id, provider_id, model_id, name, capabilities, supports_streaming, is_enabled, order_key, created_at, updated_at)
         VALUES (?, ?, 'gpt-5', 'GPT-5', '[]', 1, 1, 'a0', 1, 1)`
      )
      .run(modelId, providerId)
    return { providerId, modelId }
  }

  it('migrates groups, assistants, relations, system-workspace topics, messages, parts, compaction anchors, file refs, pins, tags, and FTS5', async () => {
    const { modelId } = seedBaseCatalog()

    // Existing native agent + session + message (must remain intact and searchable).
    sqlite
      .prepare(
        `INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
         VALUES ('existing-agent', 'pi-durable', 'Existing Agent', '', 'a0', 100, 100)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
         VALUES ('existing-ws', 'Workspace', '/tmp/existing-ws', 'user', 'a0', 100, 100)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO agent_session (id, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
         VALUES ('existing-session', 'existing-agent', 'Existing Session', 'existing-ws', 'a0', 100, 100, 100)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO agent_session_message (id, session_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES ('existing-root', 'existing-session', 'root', '{}', '', 'success', 100, 100)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO agent_session_message (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES ('existing-msg', 'existing-session', 'existing-root', 'assistant', '{}', 'albatross baseline answer', 'success', 101, 101)`
      )
      .run()

    // Legacy groups, tags, MCP, KB, files
    sqlite
      .prepare(
        `INSERT INTO "group" (id, entity_type, name, order_key, created_at, updated_at) VALUES
         ('grp-ast', 'assistant', 'Coding Assistants', 'a0', 200, 200),
         ('grp-top', 'topic', 'Research Topics', 'a0', 200, 200)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO tag (id, name, color, created_at, updated_at) VALUES ('tag-1', 'Work', '#123456', 200, 200)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO mcp_server (id, name, type, is_active, created_at, updated_at)
         VALUES ('mcp-1', 'Exa', 'stdio', 1, 200, 200)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO knowledge_base (id, name, status, order_key, chunk_size, chunk_overlap, created_at, updated_at)
         VALUES ('kb-1', 'Docs', 'completed', 'a0', 512, 64, 200, 200)`
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO file_entry (id, origin, name, ext, size, cleanup_policy, created_at, updated_at) VALUES
         ('file-avatar', 'internal', 'avatar', 'png', 100, 'delete_when_unreferenced', 200, 200),
         ('file-attach', 'internal', 'notes', 'txt', 50, 'delete_when_unreferenced', 200, 200),
         ('file-tool', 'internal', 'toolout', 'json', 500, 'delete_when_unreferenced', 200, 200)`
      )
      .run()

    const astCustomId = randomUUID()
    const astInheritId = randomUUID()
    sqlite
      .prepare(
        `INSERT INTO assistant (id, name, prompt, emoji, description, model_id, group_id, settings, order_key, created_at, updated_at)
         VALUES (?, 'Writer', 'You write clearly.', '✍️', 'Prose assistant', ?, 'grp-ast', ?, 'a0', 300, 300)`
      )
      .run(
        astCustomId,
        modelId,
        JSON.stringify({
          ...DEFAULT_ASSISTANT_SETTINGS,
          temperature: 0.4,
          enableTemperature: true,
          topP: 0.85,
          enableTopP: true,
          maxTokens: 2048,
          enableMaxTokens: true,
          reasoning_effort: 'high',
          reasoning_summary: 'concise',
          service_tier: 'flex',
          mcpMode: 'auto',
          enableBrowser: false,
          maxToolCalls: 1500,
          enableMaxToolCalls: true,
          enableWebSearch: true,
          enableGenerateImage: false,
          replyLanguage: { mode: 'custom', language: 'Japanese' },
          contextSettings: { maxMessages: 12, truncateThreshold: 4096 }
        })
      )
    sqlite
      .prepare(
        `INSERT INTO assistant (id, name, prompt, emoji, description, model_id, group_id, settings, order_key, created_at, updated_at)
         VALUES (?, 'Follower', 'Inherit global lang.', '🌟', '', ?, NULL, ?, 'a1', 301, 301)`
      )
      .run(
        astInheritId,
        modelId,
        JSON.stringify({
          ...DEFAULT_ASSISTANT_SETTINGS,
          replyLanguage: { mode: 'inherit' },
          enableWebSearch: false,
          enableGenerateImage: true
        })
      )
    sqlite
      .prepare(
        `INSERT INTO assistant_mcp_server (assistant_id, mcp_server_id, created_at, updated_at) VALUES (?, 'mcp-1', 300, 300)`
      )
      .run(astCustomId)
    sqlite
      .prepare(
        `INSERT INTO assistant_knowledge_base (assistant_id, knowledge_base_id, created_at, updated_at) VALUES (?, 'kb-1', 300, 300)`
      )
      .run(astCustomId)
    sqlite
      .prepare(
        `INSERT INTO assistant_avatar_file_ref (id, file_entry_id, source_id, created_at, updated_at) VALUES ('aafr-1', 'file-avatar', ?, 300, 300)`
      )
      .run(astCustomId)

    // Topics: (1) linked topic on 2026-06-15, (2) orphan topic missing a root row, (3) soft-deleted topic
    const createdJune15 = Date.UTC(2026, 5, 15, 12, 0, 0)
    const topicId = randomUUID()
    const orphanTopicId = randomUUID()
    const deletedTopicId = randomUUID()
    const rootMsgId = randomUUID()
    const userMsgId = randomUUID()
    const assistantMsgId = randomUUID()
    const softDeletedMsgId = randomUUID()
    const orphanDeletedRootId = randomUUID()
    const orphanChildMsgId = randomUUID()

    sqlite
      .prepare(
        `INSERT INTO topic (id, name, is_name_manually_edited, assistant_id, group_id, active_node_id, trace_id, order_key, last_activity_at, created_at, updated_at, deleted_at) VALUES
         (?, 'My Chat', 1, ?, 'grp-top', ?, 'trace-1', 'a0', ?, ?, ?, NULL),
         (?, 'Orphan Chat', 0, NULL, NULL, ?, NULL, 'a1', ?, ?, ?, NULL),
         (?, 'Deleted Chat', 0, ?, NULL, NULL, NULL, 'a2', ?, ?, ?, ?)`
      )
      .run(
        topicId,
        astCustomId,
        assistantMsgId,
        createdJune15,
        createdJune15,
        createdJune15,
        orphanTopicId,
        orphanChildMsgId,
        createdJune15,
        createdJune15,
        createdJune15,
        deletedTopicId,
        astCustomId,
        createdJune15,
        createdJune15,
        createdJune15,
        createdJune15 + 10
      )

    sqlite
      .prepare(
        `INSERT INTO message (id, parent_id, topic_id, role, data, searchable_text, status, siblings_group_id, model_id, compaction_summary, created_at, updated_at, deleted_at) VALUES
         (?, NULL, ?, 'root', '{"parts":[]}', '', 'success', 0, NULL, NULL, ?, ?, NULL),
         (?, ?, ?, 'user', ?, 'platypus question', 'success', 0, NULL, NULL, ?, ?, NULL),
         (?, ?, ?, 'assistant', ?, 'narwhal answer', 'success', 7, ?, 'Summary up to here', ?, ?, NULL),
         (?, ?, ?, 'assistant', '{"parts":[{"type":"text","text":"deleted text"}]}', 'deleted text', 'success', 0, ?, NULL, ?, ?, ?),
         (?, NULL, ?, 'root', '{"parts":[]}', '', 'success', 0, NULL, NULL, ?, ?, ?),
         (?, ?, ?, 'user', '{"parts":[{"type":"text","text":"flamingo orphan message"}]}', 'flamingo orphan message', 'success', 0, NULL, NULL, ?, ?, NULL)`
      )
      .run(
        rootMsgId,
        topicId,
        createdJune15,
        createdJune15,
        userMsgId,
        rootMsgId,
        topicId,
        JSON.stringify({ parts: [{ type: 'text', text: 'platypus question' }] }),
        createdJune15 + 1,
        createdJune15 + 1,
        assistantMsgId,
        userMsgId,
        topicId,
        JSON.stringify({
          parts: [
            { type: 'reasoning', text: 'hidden cot platypus' },
            { type: 'text', text: 'narwhal answer' }
          ]
        }),
        modelId,
        createdJune15 + 2,
        createdJune15 + 2,
        softDeletedMsgId,
        userMsgId,
        topicId,
        modelId,
        createdJune15 + 3,
        createdJune15 + 3,
        createdJune15 + 4,
        orphanDeletedRootId,
        orphanTopicId,
        createdJune15 + 4,
        createdJune15 + 4,
        createdJune15 + 5,
        orphanChildMsgId,
        orphanDeletedRootId,
        orphanTopicId,
        createdJune15 + 5,
        createdJune15 + 5
      )

    sqlite
      .prepare(
        `INSERT INTO chat_message_file_ref (id, file_entry_id, source_id, role, created_at, updated_at) VALUES
         ('cmfr-attach', 'file-attach', ?, 'attachment', 400, 400),
         ('cmfr-avatar', 'file-avatar', ?, 'author_avatar', 400, 400),
         ('cmfr-tool', 'file-tool', ?, 'tool_output', 400, 400)`
      )
      .run(userMsgId, assistantMsgId, assistantMsgId)

    sqlite
      .prepare(
        `INSERT INTO pin (id, entity_type, entity_id, order_key, created_at, updated_at) VALUES
         ('pin-ast', 'assistant', ?, 'a0', 400, 400),
         ('pin-top', 'topic', ?, 'a0', 400, 400)`
      )
      .run(astCustomId, topicId)
    sqlite
      .prepare(
        `INSERT INTO entity_tag (entity_type, entity_id, tag_id, created_at, updated_at) VALUES
         ('assistant', ?, 'tag-1', 400, 400),
         ('topic', ?, 'tag-1', 400, 400)`
      )
      .run(astCustomId, topicId)

    // Run 0054 forward migration
    const result = runMigrations(db, resolveMigrationsPath())
    expect(result.violations).toEqual([])
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')

    // Agents migrated & schema valid
    const customAgent = sqlite.prepare('SELECT * FROM agent WHERE id = ?').get(astCustomId) as Record<string, unknown>
    expect(customAgent).toMatchObject({
      id: astCustomId,
      type: 'pi-durable',
      name: 'Writer',
      description: 'Prose assistant',
      instructions: 'You write clearly.',
      model: modelId
    })
    const customConfig = AgentConfigurationSchema.parse(JSON.parse(String(customAgent.configuration)))
    expect(customConfig).toEqual({
      prompt_mode: 'instructions-only',
      avatar: '✍️',
      temperature: 0.4,
      enable_temperature: true,
      top_p: 0.85,
      enable_top_p: true,
      max_tokens: 2048,
      enable_max_tokens: true,
      reasoning_effort: 'high',
      reasoning_summary: 'concise',
      service_tier: 'flex',
      mcp_mode: 'auto',
      max_tool_calls: 1000,
      enable_max_tool_calls: true,
      context_settings: { maxMessages: 12, truncateThreshold: 4096 },
      language: 'Japanese'
    })
    expect(JSON.parse(String(customAgent.disabled_tools))).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'powershell',
      'codemode',
      'mcp__browser',
      'mcp__cherry-tools__generate_image'
    ])

    const inheritAgent = sqlite.prepare('SELECT * FROM agent WHERE id = ?').get(astInheritId) as Record<string, unknown>
    const inheritConfig = AgentConfigurationSchema.parse(JSON.parse(String(inheritAgent.configuration)))
    expect(inheritConfig).not.toHaveProperty('language')
    expect(JSON.parse(String(inheritAgent.disabled_tools))).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'powershell',
      'codemode',
      'mcp__cherry-tools__web_search',
      'mcp__cherry-tools__web_fetch'
    ])

    // Mirrored groups
    const agentGroup = sqlite
      .prepare(`SELECT * FROM "group" WHERE id = ? AND entity_type = 'agent'`)
      .get(customAgent.group_id) as { name: string } | undefined
    expect(agentGroup?.name).toBe('Coding Assistants')

    // Relations
    expect(sqlite.prepare('SELECT mcp_server_id FROM agent_mcp_server WHERE agent_id = ?').all(astCustomId)).toEqual([
      { mcp_server_id: 'mcp-1' }
    ])
    expect(
      sqlite.prepare('SELECT knowledge_base_id FROM agent_knowledge_base WHERE agent_id = ?').all(astCustomId)
    ).toEqual([{ knowledge_base_id: 'kb-1' }])
    expect(
      sqlite.prepare('SELECT file_entry_id FROM agent_avatar_file_ref WHERE source_id = ?').all(astCustomId)
    ).toEqual([{ file_entry_id: 'file-avatar' }])

    // Sessions & deferred system:// workspaces
    const migratedSession = sqlite.prepare('SELECT * FROM agent_session WHERE id = ?').get(topicId) as Record<
      string,
      unknown
    >
    expect(migratedSession).toMatchObject({
      id: topicId,
      agent_id: astCustomId,
      name: 'My Chat',
      is_name_manually_edited: 1,
      active_node_id: assistantMsgId,
      trace_id: 'trace-1',
      deleted_at: null
    })
    const sessionGroup = sqlite
      .prepare(`SELECT * FROM "group" WHERE id = ? AND entity_type = 'session'`)
      .get(migratedSession.group_id) as { name: string } | undefined
    expect(sessionGroup?.name).toBe('Research Topics')

    const migratedWs = sqlite
      .prepare('SELECT * FROM agent_workspace WHERE id = ?')
      .get(migratedSession.workspace_id) as Record<string, unknown>
    expect(migratedWs).toMatchObject({
      type: 'system',
      path: `system://2026-06-15/${topicId}`
    })

    const deletedSession = sqlite
      .prepare('SELECT deleted_at FROM agent_session WHERE id = ?')
      .get(deletedTopicId) as Record<string, unknown>
    expect(deletedSession.deleted_at).toBe(createdJune15 + 10)

    // Messages & synthetic root & stripped data.parts & compaction anchor part
    expect(sqlite.prepare('SELECT id FROM agent_session_message WHERE id = ?').get(softDeletedMsgId)).toBeUndefined()
    const migratedAssistantMsg = sqlite
      .prepare('SELECT * FROM agent_session_message WHERE id = ?')
      .get(assistantMsgId) as Record<string, unknown>
    expect(migratedAssistantMsg.siblings_group_id).toBe(7)
    expect(JSON.parse(String(migratedAssistantMsg.data))).toEqual({})
    const assistantParts = sqlite
      .prepare('SELECT seq, type, payload FROM agent_session_message_part WHERE message_id = ? ORDER BY seq')
      .all(assistantMsgId) as Array<{ seq: number; type: string; payload: string }>
    expect(assistantParts.map((p) => p.type)).toEqual(['reasoning', 'text', 'data-compaction-anchor'])
    expect(JSON.parse(assistantParts[2].payload)).toMatchObject({
      type: 'data-compaction-anchor',
      data: { status: 'done', phase: 'agent-session', summary: 'Summary up to here' }
    })

    // Orphan message received a valid synthetic root edge
    const orphanRoot = sqlite
      .prepare(`SELECT id, parent_id FROM agent_session_message WHERE session_id = ? AND role = 'root'`)
      .get(orphanTopicId) as { id: string; parent_id: string | null }
    expect(orphanRoot.parent_id).toBeNull()
    const orphanChild = sqlite
      .prepare('SELECT parent_id FROM agent_session_message WHERE id = ?')
      .get(orphanChildMsgId) as { parent_id: string }
    expect(orphanChild.parent_id).toBe(orphanRoot.id)

    // File refs skipped 'tool_output'
    const sessionFileRefs = sqlite
      .prepare('SELECT role, file_entry_id FROM agent_session_message_file_ref ORDER BY role')
      .all()
    expect(sessionFileRefs).toEqual([
      { role: 'attachment', file_entry_id: 'file-attach' },
      { role: 'author_avatar', file_entry_id: 'file-avatar' },
      { role: 'tool_output', file_entry_id: 'file-tool' }
    ])

    // Pins and tags copied
    expect(
      sqlite.prepare(`SELECT entity_type, entity_id FROM pin WHERE entity_type IN ('agent', 'session')`).all()
    ).toEqual(
      expect.arrayContaining([
        { entity_type: 'agent', entity_id: astCustomId },
        { entity_type: 'session', entity_id: topicId }
      ])
    )
    expect(
      sqlite.prepare(`SELECT entity_type, entity_id FROM entity_tag WHERE entity_type IN ('agent', 'session')`).all()
    ).toEqual(
      expect.arrayContaining([
        { entity_type: 'agent', entity_id: astCustomId },
        { entity_type: 'session', entity_id: topicId }
      ])
    )

    // FTS5 integrity + pre-existing & migrated matches + new trigger indexing
    expect(() =>
      sqlite.exec(`INSERT INTO agent_session_message_fts(agent_session_message_fts) VALUES('integrity-check')`)
    ).not.toThrow()
    const matchIds = (term: string) =>
      sqlite
        .prepare(
          `SELECT m.id FROM agent_session_message_fts AS f
           INNER JOIN agent_session_message AS m ON m.fts_rowid = f.rowid
           WHERE agent_session_message_fts MATCH ?
           ORDER BY m.id`
        )
        .all(`"${term}"`)
        .map((row) => (row as { id: string }).id)
    expect(matchIds('albatross')).toEqual(['existing-msg'])
    expect(matchIds('platypus')).toEqual([userMsgId])
    expect(matchIds('narwhal')).toEqual([assistantMsgId])
    expect(matchIds('flamingo')).toEqual([orphanChildMsgId])

    sqlite
      .prepare(
        `INSERT INTO agent_session_message (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES ('post-migration-msg', ?, ?, 'assistant', '{}', 'wombat post cutover', 'success', 999, 999)`
      )
      .run(topicId, assistantMsgId)
    expect(matchIds('wombat')).toEqual(['post-migration-msg'])

    // Materialize system://... workspaces in one tx via relocateSystemWorkspaces & lazy helper
    const agentsRoot = join(tempDir, 'Agents')
    const systemRoot = join(agentsRoot, 'system')
    mkdirSync(systemRoot, { recursive: true })
    vi.spyOn(application, 'get').mockImplementation((name) => {
      if (name === 'DbService') {
        return {
          getDb: () => db,
          withWriteTx: <T>(fn: (tx: DbType) => T): T => sqlite.transaction(() => fn(db))()
        } as never
      }
      if (name === 'FileManager') {
        return {
          getUrl: (id: string) => `cherry-file://${id}`
        } as never
      }
      if (name === 'AgentWorkspaceStorageService') {
        return {
          isRelocationBlocked: () => false
        } as never
      }
      throw new Error(`Unexpected service ${String(name)}`)
    })
    vi.spyOn(application, 'getPath').mockImplementation((key) => {
      if (key === 'feature.agents.data') return agentsRoot
      if (key === 'feature.agents.system_workspaces') return systemRoot
      return join(tempDir, String(key))
    })

    // First verify lazy open on one un-relocated session
    const orphanEntity = agentSessionService.getById(orphanTopicId)
    expect(orphanEntity.workspace.path).toBe(`system://2026-06-15/${orphanTopicId}`)
    await prepareAgentSessionWorkspaceDirectory(orphanEntity)
    const expectedOrphanPath = join(systemRoot, '2026-06-15', orphanTopicId)
    expect(existsSync(expectedOrphanPath)).toBe(true)
    expect(agentSessionService.getById(orphanTopicId).workspace.path).toBe(expectedOrphanPath)

    // Then batch-materialize remaining deferred system://... workspaces at startup
    const blocked = await relocateSystemWorkspaces()
    expect(blocked.size).toBe(0)
    expect(agentSessionService.getById(topicId).workspace.path).toBe(join(systemRoot, '2026-06-15', topicId))
    expect(agentService.getAgent(astCustomId)).toBeTruthy()
    expect(agentWorkspaceService.list({ includeSystem: true }).length).toBeGreaterThanOrEqual(4)
  })

  it('migrates 100 assistants, 500 topics, and 5,000 messages within SQLite performance breakpoints', () => {
    const { modelId } = seedBaseCatalog()
    const assistantCount = 100
    const topicCount = 500
    const msgsPerTopic = 10 // 5,000 non-root messages + 500 roots = 5,500 rows
    const now = Date.UTC(2026, 10, 1)

    const insertAst = sqlite.prepare(
      `INSERT INTO assistant (id, name, prompt, emoji, description, model_id, settings, order_key, created_at, updated_at)
       VALUES (?, ?, 'Prompt', '🤖', '', ?, ?, ?, ?, ?)`
    )
    const insertTopic = sqlite.prepare(
      `INSERT INTO topic (id, name, is_name_manually_edited, assistant_id, active_node_id, order_key, last_activity_at, created_at, updated_at)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`
    )
    const insertMsg = sqlite.prepare(
      `INSERT INTO message (id, parent_id, topic_id, role, data, searchable_text, status, siblings_group_id, model_id, compaction_summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'success', 0, ?, ?, ?, ?)`
    )

    const settingsJson = JSON.stringify(DEFAULT_ASSISTANT_SETTINGS)
    const seedStart = performance.now()
    sqlite.transaction(() => {
      const assistantIds: string[] = []
      for (let i = 0; i < assistantCount; i += 1) {
        const id = randomUUID()
        assistantIds.push(id)
        insertAst.run(id, `Assistant ${i}`, modelId, settingsJson, `a${i}`, now, now)
      }
      for (let t = 0; t < topicCount; t += 1) {
        const tId = randomUUID()
        const rootId = randomUUID()
        const astId = assistantIds[t % assistantCount]
        const msgIds = Array.from({ length: msgsPerTopic }, () => randomUUID())
        insertTopic.run(tId, `Topic ${t}`, astId, msgIds.at(-1)!, `t${t}`, now + t, now + t, now + t)
        insertMsg.run(rootId, null, tId, 'root', '{"parts":[]}', '', null, null, now + t, now + t)
        let prev = rootId
        for (let m = 0; m < msgsPerTopic; m += 1) {
          const mId = msgIds[m]
          const isAssistant = m % 2 === 1
          const summary = isAssistant && (t * msgsPerTopic + m) % 100 === 1 ? `compaction ${t}-${m}` : null
          const text = `benchmark topic ${t} message ${m} searchabletoken`
          insertMsg.run(
            mId,
            prev,
            tId,
            isAssistant ? 'assistant' : 'user',
            JSON.stringify({
              parts: [
                { type: 'text', text },
                { type: 'reasoning', text: `internal thought ${t}` }
              ]
            }),
            text,
            isAssistant ? modelId : null,
            summary,
            now + t + m + 1,
            now + t + m + 1
          )
          prev = mId
        }
      }
    })()
    const seedMs = performance.now() - seedStart

    const migStart = performance.now()
    const res = runMigrations(db, resolveMigrationsPath())
    const migMs = performance.now() - migStart

    expect(res.violations).toEqual([])
    expect((sqlite.prepare('SELECT count(*) AS c FROM agent').get() as { c: number }).c).toBe(assistantCount)
    expect((sqlite.prepare('SELECT count(*) AS c FROM agent_session').get() as { c: number }).c).toBe(topicCount)
    expect((sqlite.prepare('SELECT count(*) AS c FROM agent_session_message').get() as { c: number }).c).toBe(
      topicCount * (msgsPerTopic + 1)
    )
    expect((sqlite.prepare('SELECT count(*) AS c FROM agent_session_message_part').get() as { c: number }).c).toBe(
      topicCount * msgsPerTopic * 2 + 50
    )
    expect(() =>
      sqlite.exec(`INSERT INTO agent_session_message_fts(agent_session_message_fts) VALUES('integrity-check')`)
    ).not.toThrow()
    const hits = (
      sqlite
        .prepare(
          `SELECT count(*) AS c FROM agent_session_message_fts WHERE agent_session_message_fts MATCH '"searchabletoken"'`
        )
        .get() as { c: number }
    ).c
    expect(hits).toBe(topicCount * msgsPerTopic)

    console.log(
      `[PERF:Migration0054_500Topics_5000Msgs] seed=${seedMs.toFixed(2)}ms | cutover_0054=${migMs.toFixed(2)}ms`
    )
    expect(migMs).toBeLessThan(3000)
  })

  it('preserves generated-file artifacts for orphan topics retained after assistant deletion and restores them on reassignment', () => {
    const { modelId } = seedBaseCatalog()
    const now = Date.UTC(2026, 5, 16, 12, 0, 0)
    const deletedAssistantId = randomUUID()
    const targetAssistantId = randomUUID()
    const retainedTopicId = randomUUID()
    const rootMsgId = randomUUID()
    const fileEntryId = randomUUID()
    const artifactId = randomUUID()

    sqlite
      .prepare(
        `INSERT INTO assistant (id, name, prompt, emoji, description, model_id, settings, order_key, created_at, updated_at) VALUES
         (?, 'Deleted Assistant', '', '🤖', '', ?, ?, 'a0', ?, ?),
         (?, 'Target Assistant', '', '✨', '', ?, ?, 'a1', ?, ?)`
      )
      .run(
        deletedAssistantId,
        modelId,
        JSON.stringify(DEFAULT_ASSISTANT_SETTINGS),
        now,
        now,
        targetAssistantId,
        modelId,
        JSON.stringify(DEFAULT_ASSISTANT_SETTINGS),
        now,
        now
      )
    sqlite
      .prepare(
        `INSERT INTO file_entry (id, origin, name, ext, size, cleanup_policy, created_at, updated_at)
         VALUES (?, 'internal', 'generated', 'png', 2048, 'delete_when_unreferenced', ?, ?)`
      )
      .run(fileEntryId, now, now)
    sqlite
      .prepare(
        `INSERT INTO topic (id, name, is_name_manually_edited, assistant_id, order_key, last_activity_at, created_at, updated_at)
         VALUES (?, 'Retained Orphan Chat', 1, ?, 'a0', ?, ?, ?)`
      )
      .run(retainedTopicId, deletedAssistantId, now, now, now)
    sqlite
      .prepare(
        `INSERT INTO message (id, topic_id, role, data, searchable_text, status, created_at, updated_at)
         VALUES (?, ?, 'root', '{"parts":[]}', '', 'success', ?, ?)`
      )
      .run(rootMsgId, retainedTopicId, now, now)
    sqlite
      .prepare(
        `INSERT INTO artifact (id, topic_id, file_entry_id, title, size, reported_at)
         VALUES (?, ?, ?, 'generated.png', 2048, ?)`
      )
      .run(artifactId, retainedTopicId, fileEntryId, now)

    // Simulate permanent deletion of the assistant while retaining its topic (ON DELETE SET NULL).
    sqlite.prepare(`DELETE FROM assistant WHERE id = ?`).run(deletedAssistantId)
    expect(
      (sqlite.prepare(`SELECT assistant_id FROM topic WHERE id = ?`).get(retainedTopicId) as { assistant_id: null })
        .assistant_id
    ).toBeNull()

    const migrationResult = runMigrations(db, resolveMigrationsPath())
    expect(migrationResult.violations).toEqual([])
    expect(sqlite.pragma('foreign_key_check')).toEqual([])

    const migratedArtifact = sqlite
      .prepare(`SELECT id, agent_id, session_id, file_entry_id, title FROM artifact WHERE id = ?`)
      .get(artifactId) as
      | { id: string; agent_id: string | null; session_id: string; file_entry_id: string; title: string }
      | undefined
    expect(migratedArtifact).toEqual({
      id: artifactId,
      agent_id: null,
      session_id: retainedTopicId,
      file_entry_id: fileEntryId,
      title: 'generated.png'
    })

    vi.spyOn(application, 'get').mockImplementation((name) => {
      if (name === 'DbService') {
        return {
          getDb: () => db,
          withWriteTx: <T>(fn: (tx: DbType) => T): T => sqlite.transaction(() => fn(db))()
        } as never
      }
      if (name === 'FileManager') {
        return {
          getUrl: (id: string) => `cherry-file://${id}`
        } as never
      }
      return undefined as never
    })

    // While unassigned, no agent lists the artifact; once reassigned, it reappears under the new agent.
    expect(artifactService.list({ agentId: targetAssistantId }).items).toEqual([])

    agentSessionService.update(retainedTopicId, { agentId: targetAssistantId })

    const restoredArtifacts = artifactService.list({ agentId: targetAssistantId })
    expect(restoredArtifacts.items).toEqual([
      expect.objectContaining({
        id: artifactId,
        sourceId: retainedTopicId,
        fileEntryId,
        title: 'generated.png'
      })
    ])
  })
})
