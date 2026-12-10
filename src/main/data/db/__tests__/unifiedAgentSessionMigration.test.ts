import { join, resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { asc, eq } from 'drizzle-orm'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { backfillAssistantsAndTopicsToUnifiedAgents } from '@data/db/backfillUnifiedAgentSessions'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { assistantTable } from '@data/db/schemas/assistant'
import {
  agentKnowledgeBaseTable,
  agentMcpServerTable,
  assistantKnowledgeBaseTable,
  assistantMcpServerTable
} from '@data/db/schemas/assistantRelations'
import { groupTable } from '@data/db/schemas/group'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { attachAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import {
  AgentConfigurationSchema,
  AgentEntitySchema,
  LIGHT_CHAT_DEFAULT_DISABLED_TOOLS
} from '@shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '@shared/data/api/schemas/agentSessionMessages'
import { type AssistantSettings, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { CherryMessagePart } from '@shared/data/types/message'

const SYSTEM_WORKSPACE_BASE = '/tmp/cherry-system-workspaces'

describe('migration 0052 migrate-forward', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0052_slow_silver_sable' })

  it('adds unified columns without dropping legacy tables or auto-backfilling live rows', () => {
    const groupId = uuidv4()
    const assistantId = uuidv4()
    const agentId = uuidv4()
    const workspaceId = uuidv4()
    const sessionId = uuidv4()
    const rootMsgId = uuidv7()
    const userMsgId = uuidv7()

    dbh.db
      .insert(groupTable)
      .values({ id: groupId, entityType: 'assistant', name: 'Work', orderKey: 'a0', createdAt: 100, updatedAt: 100 })
      .run()

    dbh.db
      .insert(assistantTable)
      .values({
        id: assistantId,
        name: 'Legacy Assistant',
        prompt: 'Be concise.',
        emoji: '🤖',
        description: 'Legacy',
        groupId,
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: 'a0',
        createdAt: 100,
        updatedAt: 100
      })
      .run()

    dbh.sqlite
      .prepare(
        `INSERT INTO agent (id, type, name, description, instructions, disabled_tools, configuration, order_key, created_at, updated_at)
         VALUES (?, 'pi-durable', 'Pre-0052 Agent', '', 'Hello', '[]', '{}', 'a0', 100, 100)`
      )
      .run(agentId)

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'ws', path: '/tmp/pre-0052-ws', type: 'user', orderKey: 'a0' })
      .run()

    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, name: 'Existing Session', workspaceId, orderKey: 'a0' })
      .run()

    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session_message (id, session_id, role, parent_id, data, status, created_at, updated_at)
         VALUES (?, ?, 'root', NULL, '{}', 'success', 100, 100),
                (?, ?, 'user', ?, '{}', 'success', 101, 101)`
      )
      .run(rootMsgId, sessionId, userMsgId, sessionId, rootMsgId)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    // Pre-existing agent survives and accepts new groupId / emoji columns + ON DELETE SET NULL.
    dbh.db.update(agentTable).set({ groupId, emoji: '🦊' }).where(eq(agentTable.id, agentId)).run()
    const [updatedAgent] = dbh.db.select().from(agentTable).where(eq(agentTable.id, agentId)).all()
    expect(updatedAgent.groupId).toBe(groupId)
    expect(updatedAgent.emoji).toBe('🦊')

    dbh.db.delete(groupTable).where(eq(groupTable.id, groupId)).run()
    const [afterGroupDelete] = dbh.db.select().from(agentTable).where(eq(agentTable.id, agentId)).all()
    expect(afterGroupDelete.groupId).toBeNull()

    // Pre-existing messages keep default siblingsGroupId = 0.
    const [migratedMsg] = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, userMsgId))
      .all()
    expect(migratedMsg.siblingsGroupId).toBe(0)

    // Legacy tables are preserved and 0052 does NOT auto-backfill live rows.
    expect(dbh.db.select().from(assistantTable).where(eq(assistantTable.id, assistantId)).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, assistantId)).all()).toHaveLength(0)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
  })
})

describe('backfillAssistantsAndTopicsToUnifiedAgents', () => {
  const dbh = setupTestDatabase()

  const matchFtsIds = (term: string): string[] =>
    (
      dbh.sqlite
        .prepare(
          `SELECT m.id FROM agent_session_message m
           JOIN agent_session_message_fts fts ON m.fts_rowid = fts.rowid
           WHERE agent_session_message_fts MATCH ?`
        )
        .all(term) as Array<{ id: string }>
    ).map((row) => row.id)

  function seedModelAndProvider(providerId: string, modelId: string): string {
    const uniqueId = `${providerId}::${modelId}`
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, name: 'OpenAI', orderKey: 'a0', createdAt: 100, updatedAt: 100 })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: uniqueId,
        providerId,
        modelId,
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0',
        createdAt: 100,
        updatedAt: 100
      })
      .run()
    return uniqueId
  }

  it('backfills assistants, relations, topics, workspaces, multi-branch messages, parts, and FTS5 idempotently', () => {
    const modelId = seedModelAndProvider('openai', 'gpt-4o')
    const groupId = uuidv4()
    const mcpId = uuidv4()
    const kbId = uuidv4()

    dbh.db
      .insert(groupTable)
      .values({
        id: groupId,
        entityType: 'assistant',
        name: 'Research Group',
        orderKey: 'a0',
        createdAt: 100,
        updatedAt: 100
      })
      .run()

    dbh.db
      .insert(mcpServerTable)
      .values({ id: mcpId, name: 'Test MCP', isActive: true, createdAt: 100, updatedAt: 100 })
      .run()

    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: kbId,
        name: 'Test KB',
        orderKey: 'a0',
        status: 'completed',
        chunkSize: 1000,
        chunkOverlap: 200,
        createdAt: 100,
        updatedAt: 100
      })
      .run()

    const fullSettings: AssistantSettings = {
      temperature: 0.7,
      enableTemperature: true,
      topP: 0.9,
      enableTopP: true,
      maxTokens: 2048,
      enableMaxTokens: true,
      streamOutput: true,
      reasoning_effort: 'high',
      reasoning_summary: 'detailed',
      service_tier: 'fast',
      mcpMode: 'auto',
      enableBrowser: true,
      maxToolCalls: 25,
      enableMaxToolCalls: true,
      enableWebSearch: true,
      enableGenerateImage: false,
      replyLanguage: { mode: 'custom', language: 'Japanese' },
      contextSettings: {
        enabled: true,
        truncateThreshold: 12000,
        maxMessages: 30,
        compress: { enabled: true, modelId: null, thresholdPercent: 75 }
      }
    }

    const activeAssistantId = uuidv4()
    const deletedAssistantId = uuidv4()
    dbh.db
      .insert(assistantTable)
      .values([
        {
          id: activeAssistantId,
          name: 'Researcher',
          prompt: 'You are a research assistant.',
          emoji: '🔬',
          description: 'Helps with papers',
          modelId,
          groupId,
          settings: fullSettings,
          orderKey: 'a0',
          createdAt: 1000,
          updatedAt: 1100,
          deletedAt: null
        },
        {
          id: deletedAssistantId,
          name: 'Archived Assistant',
          prompt: 'Old prompt',
          emoji: '📦',
          description: '',
          modelId: null,
          groupId: null,
          settings: { ...DEFAULT_ASSISTANT_SETTINGS, contextSettings: null },
          orderKey: 'a1',
          createdAt: 900,
          updatedAt: 950,
          deletedAt: 1050
        }
      ])
      .run()

    dbh.db
      .insert(assistantMcpServerTable)
      .values({ assistantId: activeAssistantId, mcpServerId: mcpId, createdAt: 1000, updatedAt: 1000 })
      .run()
    dbh.db
      .insert(assistantKnowledgeBaseTable)
      .values({ assistantId: activeAssistantId, knowledgeBaseId: kbId, createdAt: 1000, updatedAt: 1000 })
      .run()

    const activeTopicId = uuidv4()
    const deletedTopicId = uuidv4()
    const rootMsgId = uuidv7()
    const userMsgId = uuidv7()
    const branch1MsgId = uuidv7()
    const branch2MsgId = uuidv7()
    const followUpUserMsgId = uuidv7()
    const softDeletedMsgId = uuidv7()
    const softDeletedRootId = uuidv7()

    dbh.db
      .insert(topicTable)
      .values([
        {
          id: activeTopicId,
          name: 'Paper Analysis',
          isNameManuallyEdited: true,
          assistantId: activeAssistantId,
          activeNodeId: followUpUserMsgId,
          traceId: 'trace-abc',
          orderKey: 'a0',
          lastActivityAt: 2500,
          createdAt: 2000,
          updatedAt: 2500,
          deletedAt: null
        },
        {
          id: deletedTopicId,
          name: 'Trashed Topic',
          isNameManuallyEdited: false,
          assistantId: deletedAssistantId,
          activeNodeId: null,
          traceId: null,
          orderKey: 'a1',
          lastActivityAt: 1500,
          createdAt: 1400,
          updatedAt: 1500,
          deletedAt: 1600
        }
      ])
      .run()

    const userParts: CherryMessagePart[] = [{ type: 'text', text: 'Find quantumneedle details please.' }]
    const branch1Parts: CherryMessagePart[] = [
      { type: 'reasoning', text: 'hiddenreasoningsecret should not be searchable' },
      {
        type: 'dynamic-tool',
        toolName: 'web_search',
        toolCallId: 'call-1',
        state: 'output-available',
        input: { q: 'quantum' },
        output: { hits: 2 }
      },
      { type: 'file', mediaType: 'image/png', url: 'file:///tmp/diagram.png', filename: 'diagram.png' },
      { type: 'text', text: 'Primary branch answer alphareply.' }
    ]
    const branch2Parts: CherryMessagePart[] = [{ type: 'text', text: 'Alternative sibling branch betareply.' }]
    const followUpParts: CherryMessagePart[] = [{ type: 'text', text: 'Follow up question.' }]

    // Insert messages including forbidden harness fields on raw JSON to verify stripping.
    dbh.db
      .insert(messageTable)
      .values([
        {
          id: softDeletedRootId,
          parentId: null,
          topicId: activeTopicId,
          role: 'root',
          data: { parts: [] },
          status: 'success',
          createdAt: 1990,
          updatedAt: 1990,
          deletedAt: 1995
        },
        {
          id: rootMsgId,
          parentId: null,
          topicId: activeTopicId,
          role: 'root',
          data: { parts: [] },
          status: 'success',
          createdAt: 2000,
          updatedAt: 2000
        },
        {
          id: userMsgId,
          parentId: rootMsgId,
          topicId: activeTopicId,
          role: 'user',
          data: {
            parts: userParts,
            nativeSessionId: 'legacy-native-id',
            runtimeAnchor: { checkpoint: 1 }
          } as unknown as typeof messageTable.$inferInsert.data,
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 2100,
          updatedAt: 2100
        },
        {
          id: branch1MsgId,
          parentId: userMsgId,
          topicId: activeTopicId,
          role: 'assistant',
          data: {
            parts: branch1Parts,
            modelSelection: 'explicit',
            runtimeHistoryOnly: true,
            runtimeResumeToken: 'tok-xyz'
          } as unknown as typeof messageTable.$inferInsert.data,
          status: 'success',
          siblingsGroupId: 1,
          modelId,
          messageSnapshot: {
            id: activeAssistantId,
            name: 'Researcher',
            emoji: '🔬',
            model: { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }
          },
          stats: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          compactionSummary: 'Compacted summary at branch 1',
          createdAt: 2200,
          updatedAt: 2200
        },
        {
          id: branch2MsgId,
          parentId: userMsgId,
          topicId: activeTopicId,
          role: 'assistant',
          data: { parts: branch2Parts },
          status: 'success',
          siblingsGroupId: 1,
          modelId,
          createdAt: 2250,
          updatedAt: 2250
        },
        {
          id: followUpUserMsgId,
          parentId: branch1MsgId,
          topicId: activeTopicId,
          role: 'user',
          data: { parts: followUpParts },
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 2300,
          updatedAt: 2300
        },
        {
          id: softDeletedMsgId,
          parentId: userMsgId,
          topicId: activeTopicId,
          role: 'assistant',
          data: { parts: [{ type: 'text', text: 'deleted message' }] },
          status: 'success',
          createdAt: 2350,
          updatedAt: 2350,
          deletedAt: 2360
        }
      ])
      .run()

    const result = backfillAssistantsAndTopicsToUnifiedAgents(dbh.db, {
      systemWorkspaceBaseDir: SYSTEM_WORKSPACE_BASE
    })

    expect(result).toEqual({
      agentsMigrated: 2,
      sessionsMigrated: 2,
      messagesMigrated: 5,
      partsMigrated: 8,
      workspacesCreated: 2
    })

    // 1. Verify Agent UUID preservation, unified configuration, disabledTools, groupId, emoji.
    const [migratedAgent] = dbh.db.select().from(agentTable).where(eq(agentTable.id, activeAssistantId)).all()
    expect(migratedAgent).toMatchObject({
      id: activeAssistantId,
      type: 'pi-durable',
      name: 'Researcher',
      description: 'Helps with papers',
      instructions: 'You are a research assistant.',
      model: modelId,
      groupId,
      emoji: '🔬',
      disabledTools: [...LIGHT_CHAT_DEFAULT_DISABLED_TOOLS],
      orderKey: 'a0',
      createdAt: 1000,
      updatedAt: 1100,
      deletedAt: null
    })

    const parsedConfig = AgentConfigurationSchema.parse(migratedAgent.configuration)
    expect(parsedConfig).toEqual({
      temperature: 0.7,
      enable_temperature: true,
      top_p: 0.9,
      enable_top_p: true,
      max_tokens: 2048,
      enable_max_tokens: true,
      stream_output: true,
      reasoning_effort: 'high',
      reasoning_summary: 'detailed',
      service_tier: 'fast',
      mcp_mode: 'auto',
      enable_browser: true,
      max_tool_calls: 25,
      enable_max_tool_calls: true,
      enable_web_search: true,
      enable_generate_image: false,
      reply_language: { mode: 'custom', language: 'Japanese' },
      context_settings: fullSettings.contextSettings,
      prompt_mode: 'instructions-only'
    })

    expect(
      AgentEntitySchema.parse({
        id: migratedAgent.id,
        type: migratedAgent.type,
        name: migratedAgent.name,
        description: migratedAgent.description,
        instructions: migratedAgent.instructions,
        model: migratedAgent.model,
        groupId: migratedAgent.groupId,
        emoji: migratedAgent.emoji,
        disabledTools: migratedAgent.disabledTools,
        configuration: parsedConfig,
        orderKey: migratedAgent.orderKey,
        createdAt: new Date(migratedAgent.createdAt).toISOString(),
        updatedAt: new Date(migratedAgent.updatedAt).toISOString(),
        modelName: 'GPT-4o'
      }).groupId
    ).toBe(groupId)

    const [migratedDeletedAgent] = dbh.db.select().from(agentTable).where(eq(agentTable.id, deletedAssistantId)).all()
    expect(migratedDeletedAgent.deletedAt).toBe(1050)
    expect(migratedDeletedAgent.configuration).toMatchObject({
      context_settings: null,
      prompt_mode: 'instructions-only'
    })

    // 2. Verify MCP & KB relation migration.
    expect(
      dbh.db.select().from(agentMcpServerTable).where(eq(agentMcpServerTable.agentId, activeAssistantId)).all()
    ).toEqual([{ agentId: activeAssistantId, mcpServerId: mcpId, createdAt: 1000, updatedAt: 1000 }])
    expect(
      dbh.db.select().from(agentKnowledgeBaseTable).where(eq(agentKnowledgeBaseTable.agentId, activeAssistantId)).all()
    ).toEqual([{ agentId: activeAssistantId, knowledgeBaseId: kbId, createdAt: 1000, updatedAt: 1000 }])

    // 3. Verify implicit system workspace & session UUID/field preservation (active + soft-deleted).
    const [migratedSession] = dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, activeTopicId))
      .all()
    expect(migratedSession).toMatchObject({
      id: activeTopicId,
      type: 'conversation',
      agentId: activeAssistantId,
      name: 'Paper Analysis',
      isNameManuallyEdited: true,
      activeNodeId: followUpUserMsgId,
      traceId: 'trace-abc',
      orderKey: 'a0',
      lastActivityAt: 2500,
      createdAt: 2000,
      updatedAt: 2500,
      deletedAt: null
    })

    const [workspace] = dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, migratedSession.workspaceId))
      .all()
    expect(workspace).toMatchObject({
      id: migratedSession.workspaceId,
      type: 'system',
      path: join(SYSTEM_WORKSPACE_BASE, activeTopicId)
    })

    const [migratedDeletedSession] = dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, deletedTopicId))
      .all()
    expect(migratedDeletedSession.deletedAt).toBe(1600)

    // 4. Verify message metadata, siblingsGroupId, compactionSummary -> data-compaction-anchor part, ForbiddenHarnessFields stripping, and parts.
    const sessionMessages = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.sessionId, activeTopicId))
      .orderBy(asc(agentSessionMessageTable.createdAt))
      .all()
    expect(sessionMessages.map((m) => m.id)).toEqual([
      rootMsgId,
      userMsgId,
      branch1MsgId,
      branch2MsgId,
      followUpUserMsgId
    ])

    const migratedUser = sessionMessages.find((m) => m.id === userMsgId)!
    expect(migratedUser.data).toEqual({})
    expect(migratedUser.data).not.toHaveProperty('parts')
    expect(migratedUser.data).not.toHaveProperty('nativeSessionId')
    expect(migratedUser.data).not.toHaveProperty('runtimeAnchor')

    const migratedBranch1 = sessionMessages.find((m) => m.id === branch1MsgId)!
    expect(migratedBranch1.siblingsGroupId).toBe(1)
    expect(migratedBranch1.modelId).toBe(modelId)
    expect(migratedBranch1.messageSnapshot).toEqual({
      id: activeAssistantId,
      name: 'Researcher',
      emoji: '🔬',
      model: { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }
    })
    expect(migratedBranch1.stats).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 })
    expect(migratedBranch1.data).toEqual({ modelSelection: 'explicit' })
    expect(migratedBranch1.data).not.toHaveProperty('parts')
    expect(migratedBranch1.data).not.toHaveProperty('runtimeHistoryOnly')
    expect(migratedBranch1.data).not.toHaveProperty('runtimeResumeToken')

    // Entity schema validates with siblingsGroupId and converted data-compaction-anchor part.
    const expectedCompactionAnchor = {
      type: 'data-compaction-anchor',
      id: `compaction-backfill-${branch1MsgId}`,
      data: {
        status: 'done',
        phase: 'turn-start',
        summary: 'Compacted summary at branch 1'
      }
    }
    expect(
      AgentSessionMessageEntitySchema.parse({
        id: migratedBranch1.id,
        sessionId: migratedBranch1.sessionId,
        role: 'assistant',
        data: { parts: [...branch1Parts, expectedCompactionAnchor], modelSelection: 'explicit' },
        searchableText: migratedBranch1.searchableText,
        status: 'success',
        modelId: migratedBranch1.modelId,
        messageSnapshot: migratedBranch1.messageSnapshot,
        stats: migratedBranch1.stats,
        siblingsGroupId: migratedBranch1.siblingsGroupId,
        createdAt: new Date(migratedBranch1.createdAt).toISOString(),
        updatedAt: new Date(migratedBranch1.updatedAt).toISOString()
      }).siblingsGroupId
    ).toBe(1)

    // Verify normalized parts order and reassembly via attachAgentSessionMessagePartsTx.
    const branch1PartRows = dbh.db
      .select()
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, branch1MsgId))
      .orderBy(asc(agentSessionMessagePartTable.seq))
      .all()
    expect(branch1PartRows.map((p) => [p.seq, p.type])).toEqual([
      [0, 'reasoning'],
      [1, 'dynamic-tool'],
      [2, 'file'],
      [3, 'text'],
      [4, 'data-compaction-anchor']
    ])
    const [attached] = attachAgentSessionMessagePartsTx(dbh.db, [migratedBranch1])
    expect(attached.data.parts).toEqual([...branch1Parts, expectedCompactionAnchor])

    // 5. Verify FTS5 indexing (text parts indexed, reasoning & compactionSummary excluded).
    expect(matchFtsIds('quantumneedle')).toEqual([userMsgId])
    expect(matchFtsIds('alphareply')).toEqual([branch1MsgId])
    expect(matchFtsIds('betareply')).toEqual([branch2MsgId])
    expect(matchFtsIds('hiddenreasoningsecret')).toEqual([])
    expect(matchFtsIds('Compacted summary at branch')).toEqual([])

    // 6. Verify idempotency when executed a second time.
    const secondRun = backfillAssistantsAndTopicsToUnifiedAgents(dbh.db, {
      systemWorkspaceBaseDir: SYSTEM_WORKSPACE_BASE
    })
    expect(secondRun).toEqual({
      agentsMigrated: 0,
      sessionsMigrated: 0,
      messagesMigrated: 0,
      partsMigrated: 0,
      workspacesCreated: 0
    })

    // 7. Verify incremental backfill for a new child message added later.
    const incrementalMsgId = uuidv7()
    dbh.db
      .insert(messageTable)
      .values({
        id: incrementalMsgId,
        parentId: followUpUserMsgId,
        topicId: activeTopicId,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'Incremental reply text' }] },
        status: 'success',
        createdAt: 2600,
        updatedAt: 2600
      })
      .run()

    const incrementalRun = backfillAssistantsAndTopicsToUnifiedAgents(dbh.db, {
      systemWorkspaceBaseDir: SYSTEM_WORKSPACE_BASE
    })
    expect(incrementalRun).toEqual({
      agentsMigrated: 0,
      sessionsMigrated: 0,
      messagesMigrated: 1,
      partsMigrated: 1,
      workspacesCreated: 0
    })

    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
