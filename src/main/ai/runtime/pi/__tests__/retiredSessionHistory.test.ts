import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  insertAgentSessionMessages,
  linkSessionMessageChain,
  setupTestDatabase,
  seedSessionRoot
} from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { eq, ne } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { AgentSessionContextSeeder } from '@data/db/seeding/seeders/AgentSessionContextSeeder'
import { AgentSessionMessageTreeSeeder } from '@data/db/seeding/seeders/AgentSessionMessageTreeSeeder'
import { RetiredAgentRuntimeSeeder } from '@data/db/seeding/seeders/RetiredAgentRuntimeSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import {
  attachAgentSessionMessagePartsTx,
  replaceAgentSessionMessagePartsTx
} from '@data/services/agentSessionMessageTree'
import {
  getRetiredAgentSessionMigration,
  listRetiredAgentSessionMigrations
} from '@data/services/retiredAgentRuntimeMigration'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'
import { recoverSessionDeliveries } from '@main/ai/agentSession/recoverSessionDeliveries'
import { RuntimeForkAnchorSchema } from '@main/ai/runtime/fork'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeConnectInput, AgentRuntimeEvent } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import type { CherryMessagePart } from '@shared/data/types/message'
import { AsyncEventQueue } from '@shared/utils/async'

import { forkPiSession } from '../piFork'
import { PiRuntimeConnection } from '../PiRuntimeConnection'
import { PiRuntimeDriver } from '../PiRuntimeDriver'
import { resolveResumeTokenSessionFile } from '../piSessionFile'
import { ensureRetiredSessionHistory, migrateRetiredSessionHistories } from '../retiredSessionHistory'

describe('retired DSH session migration', () => {
  const dbh = setupTestDatabase()
  const setParts = (messageId: string, parts: CherryMessagePart[]) =>
    replaceAgentSessionMessagePartsTx(dbh.db, { sessionId: 'conversation', messageId, parts, timestampMs: Date.now() })
  let directory: string
  const seeder = new RetiredAgentRuntimeSeeder()

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'cherry-runtime-migration-'))
    vi.mocked(application.getPath).mockImplementation((key, filename) =>
      path.join(directory, key === 'feature.agents.forks' ? 'forks' : 'sessions', filename ?? '')
    )
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'legacy-provider', name: 'Preserved provider', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'legacy-provider::legacy-model',
        providerId: 'legacy-provider',
        modelId: 'legacy-model',
        name: 'Original model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'legacy',
          type: 'dsh',
          name: 'Existing agent',
          instructions: 'Keep this instruction',
          model: 'legacy-provider::legacy-model',
          orderKey: 'a0',
          configuration: { permission_mode: 'plan', language: 'zh-cn' },
          disabledTools: ['read', 'read_image', 'pwsh', 'subagent', 'mcp__server__tool']
        },
        {
          id: 'archived',
          type: 'dsh',
          name: 'Archived agent',
          instructions: '',
          orderKey: 'a1',
          deletedAt: 100,
          configuration: { permission_mode: 'bypassPermissions' }
        },
        { id: 'untouched', type: 'pi', name: 'Pi agent', instructions: '', orderKey: 'a2' }
      ])
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'conversation',
          name: 'Old conversation',
          workspaceId: 'workspace',
          agentId: 'legacy',
          orderKey: 'a0',
          lastActivityAt: 100
        },
        { id: 'empty', name: 'Empty conversation', workspaceId: 'workspace', agentId: 'legacy', orderKey: 'a1' },
        {
          id: 'archived-session',
          name: 'Archived conversation',
          workspaceId: 'workspace',
          agentId: 'archived',
          orderKey: 'a2',
          deletedAt: 100
        }
      ])
      .run()
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'user-1',
        sessionId: 'conversation',
        role: 'user',
        status: 'success',
        createdAt: 10,
        data: {
          nativeSessionId: 'old-edit-id',
          parts: [
            { type: 'text', text: 'Remember the migration marker: cherry-pi-928.' },
            // Built via pathToFileURL so the fixture is a valid absolute file
            // URL on every host — a hardcoded `file:///tmp/…` URL makes
            // `fileURLToPath` throw on Windows ("File URL path must be
            // absolute"), failing the whole migration suite there.
            {
              type: 'file',
              mediaType: 'text/plain',
              filename: 'notes.txt',
              url: pathToFileURL(path.join(directory, 'cherry-notes.txt')).href
            }
          ]
        } as unknown as Record<string, unknown>
      },
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'assistant-1',
        sessionId: 'conversation',
        role: 'assistant',
        status: 'success',
        createdAt: 20,
        data: {
          runtimeAnchor: { checkpoint: { runtime: 'dsh', runtimeSessionId: 'old-dsh-token', boundary: 1 } },
          parts: [
            { type: 'text', text: 'The marker is cherry-pi-928.' },
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'old-tool',
              state: 'output-available',
              input: { command: 'touch forbidden-replay' },
              output: 'finished previously'
            }
          ]
        } as unknown as Record<string, unknown>
      },
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'user-2',
        sessionId: 'conversation',
        role: 'user',
        status: 'success',
        createdAt: 30,
        data: { parts: [{ type: 'text', text: 'Second turn' }] }
      },
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'assistant-2',
        sessionId: 'conversation',
        role: 'assistant',
        status: 'success',
        createdAt: 40,
        data: { parts: [{ type: 'text', text: 'Second response' }] }
      }
    ])
    linkSessionMessageChain(dbh.db, 'conversation', ['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    new AgentSessionMessageTreeSeeder().run(dbh.db)
  })

  afterEach(() => {
    vi.mocked(application.getPath).mockReset()
    rmSync(directory, { recursive: true, force: true })
  })

  it.each(['dispatch', 'prewarm'])(
    'retains imported context and resume identity after %s retries migration',
    async (retry) => {
      BaseService.resetInstances()
      seeder.run(dbh.db)
      const migration = getRetiredAgentSessionMigration(dbh.db, 'conversation')!
      const sessions = path.join(directory, 'sessions')
      writeFileSync(sessions, 'blocked history directory')
      await migrateRetiredSessionHistories()

      const events = new AsyncEventQueue<AgentRuntimeEvent>()
      const contexts: string[] = []
      const start = vi
        .spyOn(PiRuntimeConnection.prototype, 'start')
        .mockImplementation(async function (this: PiRuntimeConnection) {
          const input = (this as unknown as { input: AgentRuntimeConnectInput }).input
          const file = resolveResumeTokenSessionFile(input.resumeToken!, sessions)
          const manager = file
            ? SessionManager.open(file, sessions, directory)
            : SessionManager.inMemory(directory, { id: input.resumeToken })
          contexts.push(JSON.stringify(manager.buildContextEntries()))
          return Object.assign(this, { events, send: () => {}, close: () => events.close() })
        })
      const runtime = new AgentSessionRuntimeService()
      runtimeDriverRegistry.register(new PiRuntimeDriver())
      try {
        await expect(runtime['ensureSessionConnection']('conversation')).rejects.toThrow()
        expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toEqual(migration)
        expect(contexts).toEqual([])

        rmSync(sessions)
        mkdirSync(sessions)
        if (retry === 'dispatch') await ensureRetiredSessionHistory('conversation')
        await runtime['ensureSessionConnection']('conversation')
        await vi.waitFor(() => expect(contexts[0]).toContain('cherry-pi-928'))
        expect(runtime.inspect('conversation')?.resumeToken).toBe(migration.resumeToken)
        expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeUndefined()
      } finally {
        await runtime.closeSession('conversation')
        start.mockRestore()
        runtimeDriverRegistry.clearForTest()
      }
    }
  )

  it('converts active and archived agents while preserving identity, permissions, workspace and history', () => {
    const original = dbh.db.select().from(agentTable).where(eq(agentTable.id, 'legacy')).get()!
    new SeedRunner(dbh.db).runAll([seeder])
    const migrated = dbh.db.select().from(agentTable).where(eq(agentTable.id, 'legacy')).get()!
    expect(migrated.updatedAt).toBe(original.updatedAt)
    expect(migrated.model).toBe('legacy-provider::legacy-model')
    expect(migrated).toMatchObject({
      type: 'pi',
      name: 'Existing agent',
      instructions: 'Keep this instruction',
      configuration: { permission_mode: 'default', language: 'zh-cn' },
      disabledTools: ['read', 'bash', 'legacy-dsh:mcp__server__tool']
    })
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'archived')).get()).toMatchObject({
      type: 'pi',
      deletedAt: 100,
      configuration: { permission_mode: 'bypassPermissions' }
    })
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'conversation')).get()).toMatchObject(
      { agentId: 'legacy', workspaceId: 'workspace', lastActivityAt: 100 }
    )
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'assistant-1')).get()
        ?.contextId
    ).toBeNull()
    expect(listRetiredAgentSessionMigrations(dbh.db)).toHaveLength(3)
    const journal = listRetiredAgentSessionMigrations(dbh.db)
    new SeedRunner(dbh.db).runAll([seeder])
    expect(listRetiredAgentSessionMigrations(dbh.db)).toEqual(journal)
  })

  it('persists resumable context, attachments and inert tool history and regenerates historical fork boundaries', async () => {
    seeder.run(dbh.db)
    new AgentSessionContextSeeder().run(dbh.db)
    const intent = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, 'conversation'))
      .get()!
    const migration = getRetiredAgentSessionMigration(dbh.db, 'conversation')!
    await ensureRetiredSessionHistory('conversation')
    expect(
      agentSessionContextService.resolveBranchContextTx(dbh.db, 'conversation', 'assistant-1').branchContext?.row
    ).toMatchObject({
      id: intent.id,
      status: 'active',
      nativeThreadId: migration.resumeToken
    })
    const file = resolveResumeTokenSessionFile(migration.resumeToken, path.join(directory, 'sessions'))!
    const manager = SessionManager.open(file, path.dirname(file), directory)
    expect(manager.getSessionId()).toBe(migration.resumeToken)
    const serialized = JSON.stringify(manager.buildContextEntries())
    expect(serialized).toContain('cherry-pi-928')
    // Basename only: the serialized JSON escapes Windows path separators, so a
    // full host path would not match across platforms.
    expect(serialized).toContain('cherry-notes.txt')
    expect(serialized).toContain('finished previously')
    expect(serialized).not.toContain('"type":"toolCall"')
    expect(existsSync(path.join(directory, 'forbidden-replay'))).toBe(false)
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'assistant-1'))
      .get()!
    expect(agentSessionContextService.context(row.contextId!).nativeThreadId).toBe(migration.resumeToken)
    expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeUndefined()
    expect(
      (
        dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'user-1')).get()?.data as
          | Record<string, unknown>
          | undefined
      )?.nativeSessionId
    ).toBeUndefined()
    const checkpointRow = agentSessionContextService
      .listCheckpointsBySessionTx(dbh.db, 'conversation')
      .find((entry) => entry.messageId === 'assistant-1')
    expect(checkpointRow).toBeDefined()
    const checkpoint = (
      checkpointRow!.checkpoint as { checkpoint: { runtime: string; runtimeSessionId: string; leafId: string } }
    ).checkpoint
    expect(checkpoint).toMatchObject({ runtime: 'pi', runtimeSessionId: migration.resumeToken })
    const artifactDirectory = path.join(directory, 'fork-artifacts')
    mkdirSync(artifactDirectory)
    const forked = await forkPiSession({
      sourceSessionId: 'conversation',
      checkpoint,
      checkpoints: [checkpoint],
      targetSessionId: 'child',
      targetCwd: directory,
      artifactDirectory,
      signal: new AbortController().signal
    })
    const fork = SessionManager.open(forked.publish[0].source, path.dirname(forked.publish[0].source), directory)
    const forkContext = JSON.stringify(fork.buildContextEntries())
    expect(forkContext).toContain('cherry-pi-928')
    expect(forkContext).not.toContain('Second response')
    const before = readFileSync(file, 'utf8')
    await ensureRetiredSessionHistory('conversation')
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('preserves the browser capability opt-out instead of requiring legacy tool repair', () => {
    dbh.db
      .update(agentTable)
      .set({ disabledTools: [BROWSER_TOOL_GROUP] })
      .where(eq(agentTable.id, 'legacy'))
      .run()
    seeder.run(dbh.db)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'legacy')).get()?.disabledTools).toEqual([
      BROWSER_TOOL_GROUP
    ])
  })

  it('preserves mixed-case native restrictions and case-sensitive MCP identities under bypass permissions', () => {
    dbh.db
      .update(agentTable)
      .set({
        configuration: { permission_mode: 'bypassPermissions' },
        disabledTools: ['Bash', 'Write', 'READ', 'Edit', 'Read_Image', 'PwSh', 'mcp__Server__Tool']
      })
      .where(eq(agentTable.id, 'legacy'))
      .run()
    seeder.run(dbh.db)
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'legacy')).get()).toMatchObject({
      configuration: { permission_mode: 'bypassPermissions' },
      disabledTools: ['bash', 'write', 'read', 'edit', 'legacy-dsh:mcp__Server__Tool']
    })
  })

  it.each([false, true])('preserves queued turn boundaries when the later turn completed: %s', async (completed) => {
    dbh.db
      .update(agentSessionMessageTable)
      .set({
        data: {
          runtimeAnchor: {
            checkpoint: { runtime: 'dsh', runtimeSessionId: 'old-dsh-token', boundary: 2 },
            excludedMessageIds: ['user-3']
          }
        } as unknown as typeof agentSessionMessageTable.$inferInsert.data
      })
      .where(eq(agentSessionMessageTable.id, 'assistant-2'))
      .run()
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'conversation'),
      id: 'user-3',
      sessionId: 'conversation',
      role: 'user',
      status: 'success',
      createdAt: 35,
      data: { parts: [{ type: 'text', text: 'Third queued prompt' }] }
    })
    if (completed) {
      insertAgentSessionMessages(dbh.db, {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'assistant-3',
        sessionId: 'conversation',
        role: 'assistant',
        status: 'success',
        createdAt: 50,
        data: { parts: [{ type: 'text', text: 'Third response' }] }
      })
    }
    linkSessionMessageChain(dbh.db, 'conversation', [
      'user-1',
      'assistant-1',
      'user-2',
      'user-3',
      'assistant-2',
      ...(completed ? ['assistant-3'] : [])
    ])
    seeder.run(dbh.db)
    await ensureRetiredSessionHistory('conversation')
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'assistant-2'))
      .get()!
    const anchor = RuntimeForkAnchorSchema.parse(
      agentSessionContextService.readCheckpointTx(dbh.db, row.contextId!, row.id)
    )
    expect(anchor.excludedMessageIds).toContain('user-3')
    const token = agentSessionContextService.context(row.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
    const manager = SessionManager.open(file, path.dirname(file), directory)
    const markers = ['Second turn', 'Second response', 'Third queued prompt', 'Third response']
    const order = manager
      .buildContextEntries()
      .map((entry) => markers.find((marker) => JSON.stringify(entry).includes(marker)))
      .filter(Boolean)
    expect(order).toEqual(completed ? markers : markers.slice(0, 2))
    const artifactDirectory = path.join(directory, 'queued-fork')
    mkdirSync(artifactDirectory)
    const forked = await forkPiSession({
      sourceSessionId: 'conversation',
      checkpoint: anchor.checkpoint,
      checkpoints: [anchor.checkpoint],
      targetSessionId: 'child',
      targetCwd: directory,
      artifactDirectory,
      signal: new AbortController().signal
    })
    const fork = SessionManager.open(forked.publish[0].source, path.dirname(forked.publish[0].source), directory)
    const context = JSON.stringify(fork.buildContextEntries())
    expect(context).toContain('Second response')
    expect(context).not.toContain('Third queued prompt')
    expect(context).not.toContain('Third response')
  })

  it('retains the old native identity on filesystem failure and safely retries without duplicating history', async () => {
    seeder.run(dbh.db)
    writeFileSync(path.join(directory, 'sessions'), 'not a directory')
    await expect(ensureRetiredSessionHistory('conversation')).rejects.toThrow()
    expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeDefined()
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'assistant-1')).get()
        ?.contextId
    ).toBeNull()
    rmSync(path.join(directory, 'sessions'))
    await Promise.all([ensureRetiredSessionHistory('conversation'), ensureRetiredSessionHistory('conversation')])
    expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeUndefined()
  })

  it('retries after a generated history file could not be committed to the database', async () => {
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'conversation'),
      id: 'unacknowledged-tail',
      sessionId: 'conversation',
      role: 'user',
      status: 'success',
      createdAt: 45,
      data: { parts: [{ type: 'text', text: 'Retain until explicitly handled' }] }
    })
    linkSessionMessageChain(dbh.db, 'conversation', [
      'user-1',
      'assistant-1',
      'user-2',
      'assistant-2',
      'unacknowledged-tail'
    ])
    seeder.run(dbh.db)
    const binding = vi.spyOn(agentSessionContextService, 'reserveBranchTx')
    binding.mockImplementationOnce(() => {
      throw new Error('interrupted before commit')
    })
    await expect(ensureRetiredSessionHistory('conversation')).rejects.toThrow('interrupted before commit')
    expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeDefined()
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'unacknowledged-tail')).get()
        ?.status
    ).toBe('success')
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'assistant-1')).get()
        ?.contextId
    ).toBeNull()
    expect(
      agentSessionContextService.resolveBranchContextTx(dbh.db, 'conversation', 'assistant-1').branchContext
    ).toBeUndefined()
    binding.mockRestore()
    await ensureRetiredSessionHistory('conversation')
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'assistant-1'))
      .get()!
    const token = agentSessionContextService.context(row.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
    expect(SessionManager.open(file, path.dirname(file), directory).buildContextEntries()).toHaveLength(4)
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'unacknowledged-tail')).get()
        ?.status
    ).toBe('pending')
  })

  it('does not commit stale history when database content changes during file generation', async () => {
    seeder.run(dbh.db)
    const migrating = ensureRetiredSessionHistory('conversation')
    setParts('user-1', [{ type: 'text', text: 'Updated history' }])
    await expect(migrating).rejects.toThrow('history changed')
    expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeDefined()
    await ensureRetiredSessionHistory('conversation')
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'assistant-1'))
      .get()!
    const token = agentSessionContextService.context(row.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
    expect(JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())).toContain(
      'Updated history'
    )
  })

  it('keeps queued messages out of imported model context and historical fork boundaries', async () => {
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'conversation'),
      id: 'queued',
      sessionId: 'conversation',
      role: 'user',
      status: 'pending',
      createdAt: 15,
      data: { parts: [{ type: 'text', text: 'Must wait for dispatch' }] }
    })
    linkSessionMessageChain(dbh.db, 'conversation', ['user-1', 'queued', 'assistant-1', 'user-2', 'assistant-2'])
    seeder.run(dbh.db)
    await ensureRetiredSessionHistory('conversation')
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'assistant-1'))
      .get()!
    const token = agentSessionContextService.context(row.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
    expect(
      JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())
    ).not.toContain('Must wait for dispatch')
    expect(agentSessionContextService.readCheckpointTx(dbh.db, row.contextId!, row.id)).toMatchObject({
      excludedMessageIds: ['queued']
    })
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'queued')).get()?.status
    ).toBe('pending')
  })

  it.each([
    { createdAt: 35, completedAfterCrash: false },
    { createdAt: 45, completedAfterCrash: false },
    { createdAt: 35, completedAfterCrash: true }
  ])('retains uncertain inputs ($createdAt/$completedAfterCrash)', async ({ createdAt, completedAfterCrash }) => {
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'pending' })
      .where(eq(agentSessionMessageTable.id, 'assistant-2'))
      .run()
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'conversation'),
      id: 'queued-after-crash',
      sessionId: 'conversation',
      role: 'user',
      status: 'success',
      createdAt,
      data: { parts: [{ type: 'text', text: 'Unconsumed FIFO prompt' }] }
    })
    const orphans = agentSessionMessageService.findCrashOrphanedAssistantMessages()
    agentSessionMessageService.resolveCrashOrphanedMessages(orphans, ['conversation'])
    const queued = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'queued-after-crash'))
      .get()!
    expect(queued).toMatchObject({ status: 'success', deliveryStatus: null })
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'assistant-2')).get()?.status
    ).toBe('error')
    if (completedAfterCrash) {
      insertAgentSessionMessages(dbh.db, [
        {
          parentId: seedSessionRoot(dbh.db, 'conversation'),
          id: 'user-after-restart',
          sessionId: 'conversation',
          role: 'user',
          status: 'success',
          createdAt: 50,
          data: { parts: [{ type: 'text', text: 'Confirmed turn after restart' }] }
        },
        {
          parentId: seedSessionRoot(dbh.db, 'conversation'),
          id: 'assistant-after-restart',
          sessionId: 'conversation',
          role: 'assistant',
          status: 'success',
          createdAt: 55,
          data: { parts: [{ type: 'text', text: 'Confirmed answer after restart' }] }
        }
      ])
    }

    linkSessionMessageChain(dbh.db, 'conversation', [
      'user-1',
      'assistant-1',
      'user-2',
      ...(createdAt < 40 ? ['queued-after-crash', 'assistant-2'] : ['assistant-2', 'queued-after-crash']),
      ...(completedAfterCrash ? ['user-after-restart', 'assistant-after-restart'] : [])
    ])
    seeder.run(dbh.db)
    await ensureRetiredSessionHistory('conversation')
    const retained = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, queued.id))
      .get()!
    const retainedToken = agentSessionContextService.context(retained.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(retainedToken, path.join(directory, 'sessions'))!
    const manager = SessionManager.open(file, path.dirname(file), directory)
    expect(JSON.stringify(manager.buildContextEntries())).toContain('cherry-pi-928')
    expect(JSON.stringify(manager.buildContextEntries())).not.toContain('Unconsumed FIFO prompt')
    expect(JSON.stringify(manager.buildContextEntries())).not.toContain('Second turn')
    if (completedAfterCrash) {
      expect(JSON.stringify(manager.buildContextEntries())).toContain('Confirmed turn after restart')
      expect(JSON.stringify(manager.buildContextEntries())).toContain('Confirmed answer after restart')
    }
    expect(
      attachAgentSessionMessagePartsTx(
        dbh.db,
        dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'user-2')).all()
      )[0]
    ).toMatchObject({
      status: 'pending',
      data: { parts: [{ type: 'text', text: 'Second turn' }] }
    })
    expect(retained).toMatchObject({
      status: 'pending',
      data: queued.data,
      createdAt: queued.createdAt,
      updatedAt: queued.updatedAt
    })

    const answer = 'Continued after migration'
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: answer }],
      timestamp: 60,
      api: 'openai-completions',
      provider: 'cherry-history',
      model: 'imported-history',
      stopReason: 'stop',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }
    })
    const continued = agentSessionMessageService.saveMessage({
      sessionId: 'conversation',
      nativeContextId: agentSessionContextService.resolveBranchContextTx(dbh.db, 'conversation', 'assistant-1')
        .branchContext!.row.id,
      nativeThreadId: retainedToken,
      runtimeAnchor: {
        checkpoint: {
          runtime: 'pi',
          runtimeSessionId: retainedToken,
          leafId: manager.getLeafId()!
        }
      },
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: answer }] }
      }
    })
    runtimeDriverRegistry.register(new PiRuntimeDriver())
    try {
      const child = await new AgentSessionForkOperations().fork('conversation', continued.id)
      const rows = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, child))
        .all()
      const childFile = resolveResumeTokenSessionFile(
        agentSessionMessageService.getLastRuntimeResumeToken(child)!,
        path.join(directory, 'sessions')
      )!
      const context = JSON.stringify(
        SessionManager.open(childFile, path.dirname(childFile), directory).buildContextEntries()
      )
      expect(context).toContain(answer)
      expect(context).not.toContain('Unconsumed FIFO prompt')
      expect(context).not.toContain('Second turn')
      expect(JSON.stringify(rows)).toContain(answer)
      expect(JSON.stringify(rows)).not.toContain('Unconsumed FIFO prompt')
      expect(JSON.stringify(rows)).not.toContain('Second turn')
    } finally {
      runtimeDriverRegistry.clearForTest()
    }
  })

  it.each([35, 45])('imports an input with an explicit consumption receipt at %s', async (createdAt) => {
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'pending' })
      .where(eq(agentSessionMessageTable.id, 'assistant-2'))
      .run()
    agentSessionMessageService.resolveCrashOrphanedMessages(
      agentSessionMessageService.findCrashOrphanedAssistantMessages(),
      ['conversation']
    )
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'conversation'),
      id: 'consumed-tail',
      sessionId: 'conversation',
      role: 'user',
      status: 'success',
      deliveryStatus: 'consumed',
      createdAt,
      data: { parts: [{ type: 'text', text: 'Acknowledged steering input' }] }
    })
    linkSessionMessageChain(dbh.db, 'conversation', [
      'user-1',
      'assistant-1',
      'user-2',
      ...(createdAt < 40 ? ['consumed-tail', 'assistant-2'] : ['assistant-2', 'consumed-tail'])
    ])
    seeder.run(dbh.db)
    await ensureRetiredSessionHistory('conversation')
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, 'consumed-tail'))
      .get()!
    const token = agentSessionContextService.context(row.contextId!).nativeThreadId!
    const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
    expect(JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())).toContain(
      'Acknowledged steering input'
    )
    expect(row.status).toBe('success')
  })

  it.each([1, 2])('excludes all unconsumed rows in the prefix of fork boundary %s', async (boundary) => {
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'failed-first',
        sessionId: 'conversation',
        role: 'user',
        status: 'success',
        deliveryStatus: 'failed',
        createdAt: 15,
        data: { parts: [{ type: 'text', text: 'Never dispatched' }] }
      },
      {
        parentId: seedSessionRoot(dbh.db, 'conversation'),
        id: 'pending-second',
        sessionId: 'conversation',
        role: 'user',
        status: 'pending',
        createdAt: 35,
        data: { parts: [{ type: 'text', text: 'Never delivered' }] }
      }
    ])
    linkSessionMessageChain(dbh.db, 'conversation', [
      'user-1',
      'failed-first',
      'assistant-1',
      'user-2',
      'pending-second',
      'assistant-2'
    ])
    seeder.run(dbh.db)
    await ensureRetiredSessionHistory('conversation')
    runtimeDriverRegistry.register(new PiRuntimeDriver())
    try {
      const child = await new AgentSessionForkOperations().fork('conversation', `assistant-${boundary}`)
      const rows = dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, child))
        .all()
      const file = resolveResumeTokenSessionFile(
        agentSessionMessageService.getLastRuntimeResumeToken(child)!,
        path.join(directory, 'sessions')
      )!
      const context = JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())
      for (const text of ['Never dispatched', 'Never delivered']) {
        expect(context).not.toContain(text)
        expect(JSON.stringify(rows)).not.toContain(text)
      }
      expect(context).toContain('cherry-pi-928')
      expect(JSON.stringify(rows)).toContain('cherry-pi-928')
      if (boundary === 2) {
        expect(context).toContain('Second response')
        expect(JSON.stringify(rows)).toContain('Second response')
      }
    } finally {
      runtimeDriverRegistry.clearForTest()
    }
  })

  it('retains published DSH fork files after replacing their recovery tokens and restarting recovery', async () => {
    const sessionId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, name: 'Published fork', agentId: 'legacy', workspaceId: 'workspace', orderKey: 'a3' })
      .run()
    const messageId = randomUUID()
    const publishedContext = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi',
      nativeThreadId: 'published-old-token',
      status: 'active'
    })
    insertAgentSessionMessages(dbh.db, {
      id: messageId,
      parentId: seedSessionRoot(dbh.db, sessionId),
      sessionId,
      contextId: publishedContext.id,
      role: 'assistant',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Forked history' }] }
    })
    linkSessionMessageChain(dbh.db, sessionId, [messageId])
    seeder.run(dbh.db)
    const operationId = randomUUID()
    const forks = path.join(directory, 'forks')
    const artifactDirectory = path.join(forks, operationId)
    mkdirSync(artifactDirectory, { recursive: true })
    const source = path.join(artifactDirectory, 'source.jsonl')
    const target = path.join(directory, 'original-dsh-history.jsonl')
    writeFileSync(source, 'original DSH native history')
    writeFileSync(target, 'original DSH native history')
    const journal = path.join(forks, `${operationId}.json`)
    writeFileSync(
      journal,
      JSON.stringify({
        version: 1,
        operationId,
        targetSessionId: sessionId,
        resumeToken: 'published-old-token',
        createdAt: Date.now(),
        artifactDirectory,
        published: [{ source, target }]
      })
    )
    await new AgentSessionForkOperations().recover()
    expect(existsSync(journal)).toBe(false)
    await ensureRetiredSessionHistory(sessionId)
    await new AgentSessionForkOperations().recover()
    expect(readFileSync(target, 'utf8')).toBe('original DSH native history')
    expect(readFileSync(source, 'utf8')).toBe('original DSH native history')
  })

  it('migrates a restored pre-removal backup through the same startup seeder', async () => {
    const backupFile = path.join(directory, 'old-backup.db')
    await dbh.sqlite.backup(backupFile)
    new SeedRunner(dbh.db).runAll([seeder])
    await migrateRetiredSessionHistories()
    const restoredSqlite = new Database(backupFile)
    const restored = drizzle({ client: restoredSqlite, casing: 'snake_case' })
    try {
      MockMainDbServiceUtils.setDb(restored)
      new SeedRunner(restored).runAll([seeder])
      await migrateRetiredSessionHistories()
      expect(restored.select().from(agentTable).where(eq(agentTable.id, 'legacy')).get()?.type).toBe('pi')
      expect(listRetiredAgentSessionMigrations(restored)).toEqual([])
      const message = restored
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, 'assistant-1'))
        .get()!
      const token = restored
        .select()
        .from(agentSessionContextTable)
        .where(eq(agentSessionContextTable.id, message.contextId!))
        .get()!.nativeThreadId!
      const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
      expect(JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())).toContain(
        'cherry-pi-928'
      )
    } finally {
      restoredSqlite.close()
      MockMainDbServiceUtils.setDb(dbh.db)
    }
  })

  it('completes empty and archived sessions without discarding their database records', async () => {
    seeder.run(dbh.db)
    await migrateRetiredSessionHistories()
    expect(listRetiredAgentSessionMigrations(dbh.db)).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(3)
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(ne(agentSessionMessageTable.role, 'root')).all()
    ).toHaveLength(4)
  })

  it.each(['none', 'completion'] as const)(
    'recovers a completed delivery before importing history with reply policy %s',
    async (replyPolicy) => {
      dbh.db
        .update(agentSessionMessageTable)
        .set({
          deliveryStatus: 'delivering',
          deliveryTurnRef: 'assistant-2',
          delivery: {
            version: 1,
            sender: { agentId: 'legacy', sessionId: 'empty' },
            receiver: { agentId: 'legacy', sessionId: 'conversation' },
            replyPolicy,
            sourceMessageId: null,
            outcome: null,
            error: null,
            statusAt: new Date().toISOString()
          }
        })
        .where(eq(agentSessionMessageTable.id, 'user-2'))
        .run()
      setParts('user-2', [{ type: 'text', text: 'Durable delivery context 21400' }])
      const priorContext = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: 'conversation',
        runtimeKind: 'pi',
        nativeThreadId: 'old-dsh-token',
        status: 'active'
      })
      dbh.db
        .update(agentSessionMessageTable)
        .set({ contextId: priorContext.id })
        .where(eq(agentSessionMessageTable.id, 'assistant-1'))
        .run()
      seeder.run(dbh.db)
      new AgentSessionMessageTreeSeeder().run(dbh.db)
      BaseService.resetInstances()
      const runtime = new AgentSessionRuntimeService()
      try {
        if (replyPolicy === 'completion') {
          dbh.sqlite.exec(`CREATE TRIGGER reject_delivery_recovery
            BEFORE UPDATE OF delivery_status ON agent_session_message
            WHEN NEW.delivery_status = 'consumed'
            BEGIN SELECT RAISE(ABORT, 'delivery recovery interrupted'); END`)
          try {
            expect(() => recoverSessionDeliveries()).toThrow('delivery recovery interrupted')
          } finally {
            dbh.sqlite.exec('DROP TRIGGER reject_delivery_recovery')
          }
          expect(getRetiredAgentSessionMigration(dbh.db, 'conversation')).toBeDefined()
          expect(agentSessionMessageService.getLastRuntimeResumeToken('conversation')).toBe('old-dsh-token')
          expect(
            dbh.db
              .select()
              .from(agentSessionMessageTable)
              .where(eq(agentSessionMessageTable.deliveryInReplyTo, 'user-2'))
              .all()
          ).toHaveLength(0)
        }
        await runtime._doInit()
        recoverSessionDeliveries()
        await runtime._doAllReady()
        expect(agentSessionMessageService.getSessionMessage('conversation', 'user-2').delivery).toMatchObject({
          status: 'consumed',
          outcome: 'success'
        })
        agentSessionMessageService.finalizeSessionDelivery({
          requestSessionId: 'conversation',
          requestMessageId: 'user-2',
          assistantMessageId: 'assistant-2',
          outcome: 'success'
        })
        expect(agentSessionMessageService.getSessionMessage('conversation', 'user-2').delivery?.status).toBe('consumed')
        expect(
          dbh.db
            .select()
            .from(agentSessionMessageTable)
            .where(eq(agentSessionMessageTable.deliveryInReplyTo, 'user-2'))
            .all()
        ).toHaveLength(replyPolicy === 'completion' ? 1 : 0)
        const token = agentSessionMessageService.getLastRuntimeResumeToken('conversation')!
        const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
        const context = JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())
        expect(context).toContain('Durable delivery context 21400')
        expect(context).toContain('Second response')
        const child = await new AgentSessionForkOperations().fork('conversation', 'assistant-2')
        const rows = dbh.db
          .select()
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.sessionId, child))
          .all()
        const childFile = resolveResumeTokenSessionFile(
          agentSessionMessageService.getLastRuntimeResumeToken(child)!,
          path.join(directory, 'sessions')
        )!
        expect(
          JSON.stringify(SessionManager.open(childFile, path.dirname(childFile), directory).buildContextEntries())
        ).toContain('Durable delivery context 21400')
        expect(JSON.stringify(rows)).toContain('Durable delivery context 21400')
      } finally {
        await runtime._doDestroy()
        runtimeDriverRegistry.clearForTest()
      }
    }
  )

  it('hydrates oversized tool outputs offloaded during crash-orphan recovery before importing retired history', async () => {
    const oversizedOutput = `oversized-recovered-tool-output-${'x'.repeat(36 * 1024)}`
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'pending' })
      .where(eq(agentSessionMessageTable.id, 'assistant-2'))
      .run()
    setParts('assistant-2', [
      {
        type: 'dynamic-tool',
        toolName: 'bash',
        toolCallId: 'completed-large-tool',
        state: 'output-available',
        input: { command: 'cat large.txt' },
        output: oversizedOutput
      },
      {
        type: 'dynamic-tool',
        toolName: 'bash',
        toolCallId: 'interrupted-tool',
        state: 'input-available',
        input: { command: 'sleep 60' }
      }
    ])
    seeder.run(dbh.db)
    new AgentSessionMessageTreeSeeder().run(dbh.db)
    BaseService.resetInstances()
    runtimeDriverRegistry.register(new PiRuntimeDriver())
    const runtime = new AgentSessionRuntimeService()
    try {
      await runtime._doInit()
      await runtime._doAllReady()
      const token = agentSessionMessageService.getLastRuntimeResumeToken('conversation')!
      const file = resolveResumeTokenSessionFile(token, path.join(directory, 'sessions'))!
      const context = JSON.stringify(SessionManager.open(file, path.dirname(file), directory).buildContextEntries())
      expect(context).toContain(oversizedOutput)
      expect(context).not.toContain('$deferredToolResult')
    } finally {
      await runtime._doDestroy()
      runtimeDriverRegistry.clearForTest()
    }
  })
})
