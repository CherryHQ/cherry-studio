import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { MockApplicationUtils } from '@test-mocks/main/application'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import * as restoreJournal from '@data/db/restore/restoreJournal'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentProviderTable, agentProviderBindingTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { runScopedAutoGc, sweepAgentOrphans } from '@main/ai/agents/agentOrphanSweep'
import { readHistoryActions } from '@main/ai/agentSession/fork/readHistoryActions'
import { localContext } from '@main/ai/agentSession/localContext'
import { applyNativeSubmissionResult, prepareNativeSubmission } from '@main/ai/agentSession/nativeSubmission'
import { AgentSessionMessageBackend } from '@main/ai/agentSession/persistence/AgentSessionMessageBackend'
import { RootMessageProjection } from '@main/ai/agentSession/RootMessageProjection'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import {
  asHarnessContextId,
  asProductMessageId,
  inspectTurnBranchTx,
  planSessionTransitionTx,
  resolveBranchOwnership,
  resolveExecutionTransition
} from '@main/ai/agentSession/threadOwnership'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { registerRuntimeDrivers } from '@main/ai/runtime/registerDrivers'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import {
  agentChatContextProvider,
  type ValidatedAgentDispatch
} from '@main/ai/streamManager/context/AgentChatContextProvider'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY
} from '@shared/ai/agentSessionBackgroundTasks'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_COST_CACHE_KEY } from '@shared/ai/agentSessionCost'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY } from '@shared/ai/agentSessionFollowups'
import { AGENT_SESSION_GOAL_CACHE_KEY } from '@shared/ai/agentSessionGoal'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { UniqueModelId } from '@shared/data/types/model'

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

describe('agent thread ownership cutover, handoff, scoped autoGC, and post-upgrade flows (AC1-AC6, AC9)', () => {
  const dbh = setupTestDatabase()
  let tempRoot: string
  let durableDir: string
  let claudeProjectsDir: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'cs-cutover-'))
    durableDir = join(tempRoot, 'durable')
    claudeProjectsDir = join(tempRoot, 'claude-projects')
    mkdirSync(durableDir, { recursive: true })
    mkdirSync(claudeProjectsDir, { recursive: true })

    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.agents.durable.stores') return filename ? join(durableDir, filename) : durableDir
      if (key === 'feature.agents.claude.projects') {
        return filename ? join(claudeProjectsDir, filename) : claudeProjectsDir
      }
      if (key === 'feature.agents.data') return filename ? join(tempRoot, filename) : tempRoot
      if (key === 'feature.agents.system_workspaces') {
        return filename ? join(tempRoot, 'sys-ws', filename) : join(tempRoot, 'sys-ws')
      }
      if (key === 'feature.agents.pi.sessions') {
        return filename ? join(tempRoot, 'pi-sessions', filename) : join(tempRoot, 'pi-sessions')
      }
      return join(tempRoot, key.replace(/\./g, '-'), ...(filename ? [filename] : []))
    })

    runtimeDriverRegistry.clearForTest()
    registerRuntimeDrivers()
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())

    dbh.db.insert(userProviderTable).values({ providerId: 'openai', name: 'OpenAI', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'openai::gpt-4o',
        providerId: 'openai',
        modelId: 'gpt-4o',
        name: 'GPT-4o',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: tempRoot, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'ag-cc', type: 'claude-code', name: 'Claude Agent', instructions: '', orderKey: 'a0' },
        { id: 'ag-dur', type: 'pi-durable', name: 'Durable Agent', instructions: '', orderKey: 'a1' }
      ])
      .run()
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    runtimeDriverRegistry.clearForTest()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('resolves sibling branches sharing a common ancestor via immutable contextId without collision (AC1, AC2)', () => {
    const sessionId = 's-sib'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Siblings', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const u0 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'shared root' }] } }
    })
    const a0 = messages.saveMessage({
      sessionId,
      parentId: u0.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'shared answer' }] } }
    })

    const ctxLeft = contexts.activateContext(
      prepareClaudeBranch(sessionId, '/tmp/cc', 'cc-left', u0.id).id,
      'cc-left',
      {
        supersedeSession: false
      }
    ).activated
    const ctxRight = contexts.activateContext(prepareDurableBranch(sessionId, a0.id).id, '1', {
      supersedeSession: false
    }).activated

    const uLeft = messages.saveMessage({
      sessionId,
      parentId: a0.id,
      contextId: ctxLeft.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'left turn' }] } }
    })
    const aLeft = messages.saveMessage({
      sessionId,
      parentId: uLeft.id,
      contextId: ctxLeft.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'claude-code', runtimeSessionId: 'cc-left', messageUuid: uLeft.id, configDir: '/tmp/cc' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'left ans' }] } }
    })

    const uRight = messages.saveMessage({
      sessionId,
      parentId: a0.id,
      contextId: ctxRight.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'right turn' }] } }
    })
    const aRight = messages.saveMessage({
      sessionId,
      parentId: uRight.id,
      contextId: ctxRight.id,
      runtimeAnchor: {
        checkpoint: {
          runtime: 'pi-durable',
          backendId: ctxRight.durableStoreId,
          conversationId: '1',
          entryId: 'e-right'
        }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'right ans' }] } }
    })

    const leftRes = resolveBranchOwnership(sessionId, aLeft.id, 'claude-code')
    const rightRes = resolveBranchOwnership(sessionId, aRight.id, 'pi-durable')
    expect(leftRes.branchContext?.context.id).toBe(ctxLeft.id)
    expect(rightRes.branchContext?.context.id).toBe(ctxRight.id)

    expect(
      resolveExecutionTransition({
        target: { kind: 'claude-code', agentId: 'ag-cc', agentUpdatedAt: '1', claudeConfigDir: '/tmp/cc' },
        branchContext: leftRes.branchContext,
        branchHead: asProductMessageId(aLeft.id),
        hasVisibleHistory: leftRes.hasVisibleHistory
      })
    ).toMatchObject({ kind: 'reuse', context: { id: ctxLeft.id } })

    expect(
      resolveExecutionTransition({
        target: { kind: 'pi-durable', agentId: 'ag-dur', agentUpdatedAt: '1' },
        branchContext: rightRes.branchContext,
        branchHead: asProductMessageId(aRight.id),
        hasVisibleHistory: rightRes.hasVisibleHistory
      })
    ).toMatchObject({ kind: 'reuse', context: { id: ctxRight.id } })

    // Checkpoints stored solely in agent_session_context_checkpoint, never in message.data
    expect(
      dbh.db
        .select()
        .from(agentSessionContextCheckpointTable)
        .where(eq(agentSessionContextCheckpointTable.messageId, aRight.id))
        .get()
    ).toBeDefined()
    const rawARight = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, aRight.id))
      .get()!
    expect((rawARight.data as Record<string, unknown>).runtimeAnchor).toBeUndefined()
    expect((contexts.context(ctxRight.id).projectionState as Record<string, unknown> | null)?.fork).toBeUndefined()
  })

  it('keeps prior harness untouched on PATCH, supports lossless switch-back and failed first turn recovery (AC3)', () => {
    const sessionId = 's-switch'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Switch', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const h1 = contexts.activateContext(
      prepareClaudeBranch(sessionId, tempRoot, 'cc-thread-1', rootId).id,
      'cc-thread-1',
      { supersedeSession: false }
    ).activated
    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: h1.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'hello claude' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u1.id, h1.id))
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: h1.id,
      runtimeAnchor: {
        checkpoint: {
          runtime: 'claude-code',
          runtimeSessionId: 'cc-thread-1',
          messageUuid: 'uuid-1',
          configDir: tempRoot
        }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'hi from claude' }] } }
    })

    // 1. Reassign claude-code -> pi-durable: DB contexts & messages stay completely untouched.
    sessions.update(sessionId, { agentId: 'ag-dur' })
    expect(contexts.context(h1.id).status).toBe('active')
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, a1.id)).get()?.contextId
    ).toBe(h1.id)

    // 2. Switch back BEFORE sending -> lossless reuse of H1.
    sessions.update(sessionId, { agentId: 'ag-cc' })
    const backBeforeSend = resolveBranchOwnership(sessionId, a1.id, 'claude-code')
    expect(backBeforeSend.branchContext?.context.id).toBe(h1.id)
    expect(backBeforeSend.branchContext?.context.status).toBe('active')

    // 3. Switch to pi-durable again and attempt first turn which FAILS before native admission commits.
    sessions.update(sessionId, { agentId: 'ag-dur' })
    const h2 = prepareDurableBranch(sessionId, a1.id)
    expect(h2.status).toBe('pending')
    expect(h2.handoffStatus).toBe('pending')
    expect(h2.handoffCutoffMessageId).toBe(a1.id)

    const u2 = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      contextId: h2.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'hello durable' }] } }
    })
    prepareNativeSubmission(sessionId, u2.id, h2.id, { text: 'hello durable', parts: u2.data.parts })
    // Simulate rejected submission
    applyNativeSubmissionResult(sessionId, h2.id, {
      status: 'rejected',
      inputId: u2.id as never,
      error: { operation: 'submit-turn', code: 'unavailable', message: 'failed' }
    })
    const a2Failed = messages.saveMessage({
      sessionId,
      parentId: u2.id,
      contextId: h2.id,
      message: { role: 'assistant', status: 'error', data: { parts: [] } }
    })

    // H1 is STILL active and unharmed; switching back to Claude resolves H1 losslessly!
    expect(contexts.context(h1.id).status).toBe('active')
    expect(contexts.context(h2.id).status).toBe('pending')
    sessions.update(sessionId, { agentId: 'ag-cc' })
    const recovered = resolveBranchOwnership(sessionId, a2Failed.id, 'claude-code')
    expect(recovered.branchContext?.context.id).toBe(h1.id)
    expect(recovered.branchContext?.context.status).toBe('active')
  })

  it('commits cutover atomically, marks superseded context reclaimable, enforces legacy_history + autoGC safety (AC4, AC5, AC6)', async () => {
    const sessionId = 's-cutover'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Cutover', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))

    // Start on Pi Durable (H1) with a real sqlite file on disk
    const h1 = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '1', {
      supersedeSession: false
    }).activated
    expect(h1.runtimeKind).toBe('pi-durable')
    const durStore1 = contexts.durableStore(h1.durableStoreId!)
    const durFile1 = join(durableDir, durStore1.fileName)
    writeFileSync(durFile1, 'sqlite-dummy-1')
    const durWal1 = `${durFile1}-wal`
    writeFileSync(durWal1, 'wal-in-flight')

    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: h1.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'first durable prompt' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: h1.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: h1.durableStoreId, conversationId: '1', entryId: 'e1' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'durable answer' }] } }
    })

    // Also create a second session sharing the SAME Durable store (simulating an independent Session fork or child claim)
    const forkedSessionId = 's-shared-fork'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: forkedSessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Shared Fork', orderKey: 'a1' })
      .run()
    application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, forkedSessionId))
    const sharedCtx = application.get('DbService').withWriteTx((tx) => {
      const ctx = contexts.reserveBranchTx(tx, {
        sessionId: forkedSessionId,
        runtimeKind: 'pi-durable',
        durableStoreId: h1.durableStoreId,
        nativeThreadId: '2',
        status: 'active'
      })
      return ctx
    })

    // Switch primary session s-cutover to Claude Code (H2)
    sessions.update(sessionId, { agentId: 'ag-cc' })
    const h2 = prepareClaudeBranch(sessionId, join(tempRoot, 'claude-cfg'), 'cc-cutover-2', a1.id)
    expect(h2.status).toBe('pending')
    expect(h2.handoffStatus).toBe('pending')

    // Read handoff history before native admission
    const u2 = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      contextId: h2.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'continue in claude' }] } }
    })
    const handoffParts = await readSessionHistory(sessionId, u2.id, h2.id)
    expect(handoffParts?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('durable answer') })

    // Prepare & acknowledge first native submission -> atomic cutover!
    prepareNativeSubmission(sessionId, u2.id, h2.id, { text: 'continue in claude', parts: u2.data.parts })
    applyNativeSubmissionResult(sessionId, h2.id, {
      status: 'acknowledged',
      inputId: u2.id as never,
      facts: []
    })
    const a2 = messages.saveMessage({
      sessionId,
      parentId: u2.id,
      contextId: h2.id,
      runtimeAnchor: {
        checkpoint: {
          runtime: 'claude-code',
          runtimeSessionId: 'cc-cutover-2',
          messageUuid: 'cc-m2',
          configDir: join(tempRoot, 'claude-cfg')
        }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply 2' }] } }
    })

    const h2Active = contexts.context(h2.id)
    const h1Retained = contexts.context(h1.id)
    expect(h2Active.status).toBe('active')
    expect(h2Active.handoffStatus).toBe('delivered')
    // Cross-backend switch retains H1 as active for A -> B -> A resume_with_delta.
    expect(h1Retained.status).toBe('active')
    expect(
      planSessionTransitionTx(dbh.db, sessionId, { kind: 'pi-durable', agentId: 'ag-dur', agentUpdatedAt: '1' }, a2.id)
        .plan
    ).toMatchObject({
      kind: 'resume_with_delta',
      context: { id: asHarnessContextId(h1.id) },
      lastSeenMessageId: asProductMessageId(a1.id),
      deltaMessageCount: 2
    })

    // Second turn must NOT re-inject handoff history
    const u3 = messages.saveMessage({
      sessionId,
      parentId: a2.id,
      contextId: h2.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 2' }] } }
    })
    expect(await readSessionHistory(sessionId, u3.id, h2.id)).toBeUndefined()

    // Prior H1 message stays readable; while H1 is active on another runtime, Claude reports unsupported_checkpoint
    // and u2 (first input after switch) remains editable (boundary a1 is from H1 while u2 belongs to H2).
    expect(messages.getSessionMessage(sessionId, a1.id).data.parts).toEqual([{ type: 'text', text: 'durable answer' }])
    expect(readHistoryActions(sessionId, [a1.id, u2.id]).get(a1.id)?.fork).toBe('unsupported_checkpoint')
    expect(readHistoryActions(sessionId, [a1.id, u2.id]).get(u2.id)?.edit).toBeNull()

    // Both active contexts remain in the orphan keep-set until same-backend replacement or explicit reclaim.
    expect(messages.listAllRuntimeResumeTokens().has('1')).toBe(true)
    expect(messages.listAllRuntimeResumeTokens().has('cc-cutover-2')).toBe(true)

    // Referenced same-backend activation keeps H1 active until H1 is explicitly retired.
    const h1Replacement = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: contexts.createDurableStoreTx(dbh.db, 'dur-replacement.sqlite', 'bound').id
    })
    expect(
      application
        .get('DbService')
        .withWriteTx((tx) => contexts.activateContextTx(tx, h1Replacement.id, 'dur-replacement-1')).superseded
    ).toEqual([])
    const h1Reclaimable = application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, h1.id))
    expect(h1Reclaimable.status).toBe('reclaimable')
    expect(readHistoryActions(sessionId, [a1.id]).get(a1.id)?.fork).toBe('legacy_history')
    expect(messages.listAllRuntimeResumeTokens().has('1')).toBe(false)
    expect(messages.listAllRuntimeResumeTokens().has('cc-cutover-2')).toBe(true)

    // Scoped autoGC MUST preserve durFile1 while sharedCtx is active AND while -wal sidecar or needsRecoveryCheck exists
    await runScopedAutoGc([h1Reclaimable])
    expect(existsSync(durFile1)).toBe(true)

    // Retire the shared fork too, leaving ONLY the -wal sidecar & needsRecoveryCheck blocking
    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, sharedCtx.id))
    await runScopedAutoGc([h1Reclaimable])
    expect(existsSync(durFile1)).toBe(true) // Blocked by -wal sidecar!

    // Remove -wal sidecar, set needsRecoveryCheck = true -> still blocked!
    rmSync(durWal1)
    dbh.db
      .update(agentDurableStoreTable)
      .set({ needsRecoveryCheck: true })
      .where(eq(agentDurableStoreTable.id, h1.durableStoreId!))
      .run()
    await runScopedAutoGc([h1Reclaimable])
    expect(existsSync(durFile1)).toBe(true)

    // Clear needsRecoveryCheck, set pending restore -> still blocked!
    dbh.db
      .update(agentDurableStoreTable)
      .set({ needsRecoveryCheck: false })
      .where(eq(agentDurableStoreTable.id, h1.durableStoreId!))
      .run()
    const restoreSpy = vi.spyOn(restoreJournal, 'hasPendingRestore').mockReturnValue(true)
    await runScopedAutoGc([h1Reclaimable])
    expect(existsSync(durFile1)).toBe(true)

    // Once settled and no pending restore, scoped autoGC unlinks durFile1 immediately!
    restoreSpy.mockReturnValue(false)
    const unlinked = await runScopedAutoGc([h1Reclaimable])
    expect(unlinked).toEqual([durFile1])
    expect(existsSync(durFile1)).toBe(false)

    // Verify Claude transcript reclaim via sweep / runScopedAutoGc as well
    const projSlug = join(claudeProjectsDir, 'proj-1')
    mkdirSync(projSlug, { recursive: true })
    const ccFile = join(projSlug, 'cc-cutover-2.jsonl')
    writeFileSync(ccFile, '{"type":"user"}\n')
    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, h2.id))
    expect(await runScopedAutoGc([contexts.context(h2.id)])).toEqual([ccFile])
    expect(existsSync(ccFile)).toBe(false)
  })

  it('reclaims a Durable store file and row once permanent deletion drops its last context', async () => {
    const seedDurableSession = (sessionId: string, orderKey: string) => {
      dbh.db
        .insert(agentSessionTable)
        .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: sessionId, orderKey })
        .run()
      const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
      const context = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '1', {
        supersedeSession: false
      }).activated
      const storeId = context.durableStoreId!
      const file = join(durableDir, contexts.durableStore(storeId).fileName)
      writeFileSync(file, 'sqlite-dummy')
      return { sessionId, context, storeId, file }
    }
    const storeRow = (storeId: string) =>
      dbh.db.select().from(agentDurableStoreTable).where(eq(agentDurableStoreTable.id, storeId)).get()

    const purged = seedDurableSession('s-purged', 'a0')
    const purgedMidRecovery = seedDurableSession('s-purged-recovery', 'a1')
    const live = seedDurableSession('s-live', 'a2')
    const superseded = seedDurableSession('s-superseded', 'a3')
    dbh.db
      .update(agentDurableStoreTable)
      .set({ needsRecoveryCheck: true })
      .where(eq(agentDurableStoreTable.id, purgedMidRecovery.storeId))
      .run()
    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, superseded.context.id))

    for (const { sessionId } of [purged, purgedMidRecovery]) {
      sessions.delete(sessionId)
      sessions.delete(sessionId, { permanent: true })
    }

    const report = await sweepAgentOrphans()

    expect(report.removed).toEqual(expect.arrayContaining([purged.file, purgedMidRecovery.file, superseded.file]))
    for (const { file, storeId } of [purged, purgedMidRecovery]) {
      expect(existsSync(file)).toBe(false)
      expect(storeRow(storeId)).toBeUndefined()
    }
    expect(existsSync(live.file)).toBe(true)
    expect(storeRow(live.storeId)).toBeDefined()
    // The reclaimable context row outlives its file, so its store row has to stay.
    expect(existsSync(superseded.file)).toBe(false)
    expect(storeRow(superseded.storeId)).toBeDefined()
  })

  it('executes post-upgrade reads, handoffs, and new checkpoint saves cleanly across v2.1.6 and v2.2.4 migrations (AC9)', async () => {
    for (const baseline of ['0026_clammy_the_renegades', '0043_agent_session_head_recovery'] as const) {
      const subDir = join(tempRoot, `upg-${baseline}`)
      mkdirSync(subDir, { recursive: true })
      const sqlite = new Database(join(subDir, 'upg.db'))
      const db = drizzle({ client: sqlite, casing: 'snake_case' })
      try {
        applyMigrations(db, releaseBaselineFolder(join(subDir, 'base'), baseline))
        sqlite.exec(`
          INSERT INTO agent_workspace (id, name, path, type, order_key, created_at, updated_at)
          VALUES ('ws-u', 'Upgrade WS', '${subDir}', 'user', 'a0', 100, 100);
          INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
          VALUES ('ag-pi', 'pi', 'Old Pi', '', 'a0', 100, 100), ('ag-cc', 'claude-code', 'Claude', '', 'a1', 100, 100);
          INSERT INTO agent_session (id, type, agent_id, name, workspace_id, order_key, last_activity_at, created_at, updated_at)
          VALUES ('s-u', 'conversation', 'ag-pi', 'Old Session', 'ws-u', 'a0', 100, 100, 100);
        `)
        if (baseline === '0026_clammy_the_renegades') {
          sqlite.exec(`
            INSERT INTO agent_session_message (id, session_id, role, data, searchable_text, status, runtime_resume_token, created_at, updated_at)
            VALUES ('m-u-1', 's-u', 'assistant', '{"parts":[{"type":"text","text":"migrated reply"}]}', 'migrated reply', 'success', 'old-pi-tok', 101, 101);
          `)
        } else {
          sqlite.exec(`
            INSERT INTO agent_session_message (id, session_id, parent_id, role, data, searchable_text, status, created_at, updated_at)
            VALUES ('m-u-root', 's-u', NULL, 'root', '{"parts":[]}', '', 'success', 100, 100);
            INSERT INTO agent_session_message (id, session_id, parent_id, role, data, searchable_text, status, runtime_resume_token, created_at, updated_at)
            VALUES ('m-u-1', 's-u', 'm-u-root', 'assistant', '{"parts":[{"type":"text","text":"migrated reply"}]}', 'migrated reply', 'success', 'old-pi-tok', 101, 101);
            INSERT INTO agent_runtime_backend (id, locator, state, created_at, updated_at)
            VALUES ('b-pi', '{"version":1,"kind":"pi"}', 'bound', 100, 100);
            INSERT INTO agent_session_context (id, session_id, backend_id, native_thread_id, binding_state, anchor_message_id, created_at, updated_at)
            VALUES ('ctx-u', 's-u', 'b-pi', 'old-pi-tok', 'bound', 'm-u-1', 100, 100);
          `)
        }
        applyMigrations(db, resolveMigrationsPath())
        const msg = db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, 'm-u-1')).get()
        expect(msg).toBeDefined()
        expect(msg?.contextId).toBeNull()
        if (baseline === '0043_agent_session_head_recovery') {
          expect(
            db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.id, 'ctx-u')).get()
          ).toBeUndefined()
        }
      } finally {
        sqlite.close()
      }
    }
    // Sanity check sweepAgentOrphans runs cleanly on current DB without errors
    const report = await sweepAgentOrphans()
    expect(report.failedDrivers).toEqual([])
  })

  it('keeps cold first dispatch free of self-handoff history and clamps pending handoff slices', async () => {
    const modelId: UniqueModelId = 'openai::gpt-4o'
    const makeDispatch = (
      sessionId: string,
      agentId: string,
      agentType: string,
      parentMessageId: string,
      userMessageId: string,
      text: string
    ): ValidatedAgentDispatch => ({
      sessionId,
      topicId: `agent-session:${sessionId}`,
      agentId,
      parentMessageId,
      agentUpdatedAt: '1',
      agentType,
      agentName: agentId,
      agentDefaultModel: modelId,
      uniqueModelId: modelId,
      reasoningEffort: 'default',
      serviceTier: 'standard',
      headless: false,
      messageSnapshot: { id: agentId, name: agentId, emoji: '🤖' },
      userMessageId,
      userMessageParts: [{ type: 'text', text }],
      shouldAutoNameInitialTurn: true
    })

    // Cold Pi Durable first send: persistDispatchTx saves u1 + pending a1 before prepareDurableBranch(a1).
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 's-cold-dur', agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Cold Dur', orderKey: 'a0' })
      .run()
    const durRoot = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 's-cold-dur'))
    const durDispatched = application
      .get('DbService')
      .withWriteTx((tx) =>
        agentChatContextProvider.persistDispatchTx(
          tx,
          makeDispatch('s-cold-dur', 'ag-dur', 'pi-durable', durRoot, uuidv7(), 'First durable prompt')
        )
      )
    const durContext = prepareDurableBranch('s-cold-dur', durDispatched.assistantMessageId)
    expect(durContext.handoffCutoffMessageId).toBeNull()
    expect(durContext.handoffStatus).toBe('none')
    expect(await readSessionHistory('s-cold-dur', durDispatched.userMessage.id, durContext.id)).toBeUndefined()

    // Cold Claude Code first send: prepareClaudeBranch(a1) also inspects pre-turn root and skips handoff.
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 's-cold-cc', agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Cold CC', orderKey: 'a1' })
      .run()
    const ccRoot = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 's-cold-cc'))
    const ccDispatched = application
      .get('DbService')
      .withWriteTx((tx) =>
        agentChatContextProvider.persistDispatchTx(
          tx,
          makeDispatch('s-cold-cc', 'ag-cc', 'claude-code', ccRoot, uuidv7(), 'First Claude prompt')
        )
      )
    const ccContext = prepareClaudeBranch('s-cold-cc', tempRoot, undefined, ccDispatched.assistantMessageId)
    expect(ccContext.handoffCutoffMessageId).toBeNull()
    expect(ccContext.handoffStatus).toBe('none')
    expect(await readSessionHistory('s-cold-cc', ccDispatched.userMessage.id, ccContext.id)).toBeUndefined()

    // Even with a pending handoffCutoffMessageId >= beforeMessageId, readSessionHistory strictly clamps to beforeMessageId.
    const nextUser = messages.saveMessage({
      sessionId: 's-cold-dur',
      parentId: durDispatched.assistantMessageId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Second durable prompt' }] } }
    })
    const staleHandoffCtx = contexts.reserveBranchTx(dbh.db, {
      sessionId: 's-cold-dur',
      runtimeKind: 'pi-durable',
      durableStoreId: durContext.durableStoreId,
      nativeThreadId: 'stale-handoff-thread',
      status: 'pending',
      handoffCutoffMessageId: nextUser.id,
      handoffStatus: 'pending'
    })
    const clampedHistory = await readSessionHistory('s-cold-dur', nextUser.id, staleHandoffCtx.id)
    expect(
      clampedHistory?.some((part) => part.type === 'text' && part.text.includes('Second durable prompt')) ?? false
    ).toBe(false)
  })

  it('defers dispatch context_id when switching away from an archived agent so cutover reply lands on replacement context', () => {
    const modelId: UniqueModelId = 'openai::gpt-4o'
    const sessionId = 's-archived-cutover'
    const messageContextId = (messageId: string) =>
      dbh.db
        .select({ contextId: agentSessionMessageTable.contextId })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, messageId))
        .get()?.contextId
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Archived Switch', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'claude turn 1' }] } }
    })
    const h1 = contexts.activateContext(prepareClaudeBranch(sessionId, tempRoot, 'cc-old', rootId).id, 'cc-old', {
      supersedeSession: false
    }).activated
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u1.id, h1.id))
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: h1.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'claude-code', runtimeSessionId: 'cc-old', messageUuid: u1.id, configDir: tempRoot }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply 1' }] } }
    })

    // Archive old Claude agent while keeping session and re-targeting session to pi-durable replacement.
    dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, 'ag-cc')).run()
    dbh.db.update(agentSessionTable).set({ agentId: 'ag-dur' }).where(eq(agentSessionTable.id, sessionId)).run()

    const dispatched = application.get('DbService').withWriteTx((tx) =>
      agentChatContextProvider.persistDispatchTx(tx, {
        sessionId,
        topicId: `agent-session:${sessionId}`,
        agentId: 'ag-dur',
        parentMessageId: a1.id,
        agentUpdatedAt: '1',
        agentType: 'pi-durable',
        agentName: 'Durable Agent',
        agentDefaultModel: modelId,
        uniqueModelId: modelId,
        reasoningEffort: 'default',
        serviceTier: 'standard',
        headless: false,
        messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
        userMessageId: uuidv7(),
        userMessageParts: [{ type: 'text', text: 'durable turn 2' }],
        shouldAutoNameInitialTurn: false
      })
    )
    expect(messageContextId(dispatched.userMessage.id)).toBeNull()
    expect(messageContextId(dispatched.assistantMessageId)).toBeNull()

    const h2 = contexts.bindContext(prepareDurableBranch(sessionId, dispatched.assistantMessageId).id, '1')
    prepareNativeSubmission(sessionId, dispatched.userMessage.id, h2.id)
    const projection = new RootMessageProjection(h2.id, { lastPos: 0 })
    new AgentSessionMessageBackend({
      sessionId,
      assistantMessageId: dispatched.assistantMessageId,
      modelId,
      runtimeResumeToken: () => '1',
      contextId: () => h2.id,
      forkAnchor: () => ({
        checkpoint: { runtime: 'pi-durable', backendId: h2.durableStoreId!, conversationId: '1', entryId: '2' }
      }),
      projection: () => projection.checkpoint(new Set())
    }).persistAssistant({
      finalMessage: {
        id: dispatched.assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'durable reply 2' }]
      },
      status: 'success'
    })
    const settled = application.get('DbService').withWriteTx((tx) => contexts.activateContextTx(tx, h2.id, '1'))

    expect(settled.superseded).toEqual([])
    expect(contexts.context(h1.id).status).toBe('active')
    expect(messageContextId(dispatched.userMessage.id)).toBe(h2.id)
    expect(messageContextId(dispatched.assistantMessageId)).toBe(h2.id)
    const checkpoints = dbh.db
      .select()
      .from(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.messageId, dispatched.assistantMessageId))
      .all()
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]?.contextId).toBe(h2.id)
    expect(
      readHistoryActions(sessionId, [dispatched.assistantMessageId]).get(dispatched.assistantMessageId)?.fork
    ).toBeNull()
  })

  it('defers append context_id so a rebuilt Pi Durable context owns the first post-rebuild checkpoint and fork', () => {
    const modelId: UniqueModelId = 'openai::gpt-4o'
    const sessionId = 's-rebuild-dispatch'
    const messageContextId = (messageId: string) =>
      dbh.db
        .select({ contextId: agentSessionMessageTable.contextId })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, messageId))
        .get()?.contextId
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Rebuild Dispatch', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'durable turn 1' }] } }
    })
    const h1 = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '1', {
      supersedeSession: false
    }).activated
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u1.id, h1.id))
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: h1.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: h1.durableStoreId!, conversationId: '1', entryId: '1' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'durable reply 1' }] } }
    })

    const dispatched = application.get('DbService').withWriteTx((tx) =>
      agentChatContextProvider.persistDispatchTx(tx, {
        sessionId,
        topicId: `agent-session:${sessionId}`,
        agentId: 'ag-dur',
        parentMessageId: a1.id,
        agentUpdatedAt: '1',
        agentType: 'pi-durable',
        agentName: 'Durable Agent',
        agentDefaultModel: modelId,
        uniqueModelId: modelId,
        reasoningEffort: 'default',
        serviceTier: 'standard',
        headless: false,
        messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
        userMessageId: uuidv7(),
        userMessageParts: [{ type: 'text', text: 'durable turn 2 after missing store' }],
        shouldAutoNameInitialTurn: false
      })
    )
    expect(messageContextId(dispatched.userMessage.id)).toBeNull()
    expect(messageContextId(dispatched.assistantMessageId)).toBeNull()

    const h2 = contexts.bindContext(prepareDurableBranch(sessionId, dispatched.assistantMessageId, h1.id).id, '1')
    prepareNativeSubmission(sessionId, dispatched.userMessage.id, h2.id)
    const projection = new RootMessageProjection(h2.id, { lastPos: 0 })
    new AgentSessionMessageBackend({
      sessionId,
      assistantMessageId: dispatched.assistantMessageId,
      modelId,
      runtimeResumeToken: () => '1',
      contextId: () => h2.id,
      forkAnchor: () => ({
        checkpoint: { runtime: 'pi-durable', backendId: h2.durableStoreId!, conversationId: '1', entryId: '2' }
      }),
      projection: () => projection.checkpoint(new Set())
    }).persistAssistant({
      finalMessage: {
        id: dispatched.assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'rebuilt durable reply 2' }]
      },
      status: 'success'
    })
    contexts.confirmNativeAdmission(h2.id)

    expect(contexts.context(h1.id).status).toBe('reclaimable')
    expect(contexts.context(h2.id).status).toBe('active')
    expect(messageContextId(dispatched.userMessage.id)).toBe(h2.id)
    expect(messageContextId(dispatched.assistantMessageId)).toBe(h2.id)
    const checkpoints = dbh.db
      .select()
      .from(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.messageId, dispatched.assistantMessageId))
      .all()
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]?.contextId).toBe(h2.id)
    expect(
      readHistoryActions(sessionId, [dispatched.assistantMessageId]).get(dispatched.assistantMessageId)?.fork
    ).toBeNull()
  })

  it('protects Claude parent transcripts while any subagent child context remains claimed', async () => {
    const sessionId = 's-subagent-gc'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Subagent GC', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const parentCtx = contexts.activateContext(
      prepareClaudeBranch(sessionId, tempRoot, 'cc-parent-1', rootId).id,
      'cc-parent-1',
      { supersedeSession: false }
    ).activated
    const childCtx = contexts.child(parentCtx.id, 'cc-child-1', 'call-sub-1', 'explorer')

    const projSlug = join(claudeProjectsDir, 'proj-subagent')
    const parentJsonl = join(projSlug, 'cc-parent-1.jsonl')
    const childJsonl = join(projSlug, 'cc-parent-1', 'subagents', 'agent-cc-child-1.jsonl')
    mkdirSync(join(projSlug, 'cc-parent-1', 'subagents'), { recursive: true })
    writeFileSync(parentJsonl, '{"type":"user"}\n')
    writeFileSync(childJsonl, '{"type":"user"}\n')

    const parentReclaimable = application
      .get('DbService')
      .withWriteTx((tx) => contexts.markReclaimableTx(tx, parentCtx.id))
    expect(contexts.listActiveNativeThreadIds('claude-code').has('cc-parent-1')).toBe(true)
    expect(contexts.isNativeThreadClaimed('claude-code', 'cc-parent-1')).toBe(true)

    expect(await runScopedAutoGc([parentReclaimable])).toEqual([])
    expect(existsSync(parentJsonl)).toBe(true)
    expect(existsSync(childJsonl)).toBe(true)

    await sweepAgentOrphans()
    expect(existsSync(parentJsonl)).toBe(true)
    expect(existsSync(childJsonl)).toBe(true)

    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, childCtx.id))
    expect(contexts.isNativeThreadClaimed('claude-code', 'cc-parent-1')).toBe(false)
    const removed = await runScopedAutoGc([parentReclaimable])
    expect(removed).toEqual(expect.arrayContaining([parentJsonl, join(projSlug, 'cc-parent-1')]))
    expect(existsSync(parentJsonl)).toBe(false)
    expect(existsSync(childJsonl)).toBe(false)
  })

  it('stale invalidation keeps claimed subagent archives through the real scoped collector and sweep (#23519 blocking)', async () => {
    const sessionId = 's-stale-subagent-gc'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Stale Subagent GC', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const parentCtx = contexts.activateContext(
      prepareClaudeBranch(sessionId, tempRoot, 'cc-parent-stale', rootId).id,
      'cc-parent-stale',
      { supersedeSession: false }
    ).activated
    const childCtx = contexts.child(parentCtx.id, 'cc-child-stale', 'call-sub-stale', 'explorer')

    const projSlug = join(claudeProjectsDir, 'proj-stale-subagent')
    const parentJsonl = join(projSlug, 'cc-parent-stale.jsonl')
    const childJsonl = join(projSlug, 'cc-parent-stale', 'subagents', 'agent-cc-child-stale.jsonl')
    mkdirSync(join(projSlug, 'cc-parent-stale', 'subagents'), { recursive: true })
    writeFileSync(parentJsonl, '{"type":"user"}\n')
    writeFileSync(childJsonl, '{"type":"user"}\n')

    // Live stale recovery: the parent binding is retired, but its native id
    // must stay on the reclaimable row while the subagent child is claimed,
    // so the DB-seeded claim guards still see the lineage.
    const retired = messages.invalidateStaleResumeBindings(sessionId, ['cc-parent-stale'])
    expect(retired.map((row) => row.id)).toEqual([parentCtx.id])
    expect(contexts.context(parentCtx.id).status).toBe('reclaimable')
    expect(contexts.context(parentCtx.id).nativeThreadId).toBe('cc-parent-stale')
    expect(contexts.isNativeThreadClaimed('claude-code', 'cc-parent-stale')).toBe(true)
    expect(contexts.isContextSubtreeClaimed(parentCtx.id)).toBe(true)

    // The real collector (not a recording observer) must refuse to delete
    // the parent transcript directory containing the active subagent archive.
    expect(await runScopedAutoGc(retired)).toEqual([])
    expect(existsSync(parentJsonl)).toBe(true)
    expect(existsSync(childJsonl)).toBe(true)

    await sweepAgentOrphans()
    expect(existsSync(parentJsonl)).toBe(true)
    expect(existsSync(childJsonl)).toBe(true)

    // Once the subagent context settles, the same collector reclaims both.
    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, childCtx.id))
    expect(contexts.isContextSubtreeClaimed(parentCtx.id)).toBe(false)
    const removed = await runScopedAutoGc(retired)
    expect(removed).toEqual(expect.arrayContaining([parentJsonl, join(projSlug, 'cc-parent-stale')]))
    expect(existsSync(parentJsonl)).toBe(false)
    expect(existsSync(childJsonl)).toBe(false)
  })

  it('rejects malformed nativeThreadId traversal segments in LazyClaudeCodeRuntimeDriver.reclaimTranscript', async () => {
    const driver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
    const projSlug = join(claudeProjectsDir, 'proj-traversal')
    mkdirSync(projSlug, { recursive: true })
    const escapedJsonl = join(claudeProjectsDir, 'escape-victim.jsonl')
    writeFileSync(escapedJsonl, '{"type":"user"}\n')

    expect(await driver?.reclaimTranscript?.('missing-backend', '../escape-victim')).toEqual([])
    expect(await driver?.reclaimTranscript?.('missing-backend', 'sub/escape-victim')).toEqual([])
    expect(await driver?.reclaimTranscript?.('missing-backend', '..')).toEqual([])
    expect(existsSync(escapedJsonl)).toBe(true)
  })

  it('switches seamlessly between pi-durable, local providers (Codex <-> Cursor), and back with create_fresh handoff', async () => {
    dbh.db
      .insert(agentProviderTable)
      .values([
        { id: 'prov-codex', presetId: 'codex', createdAt: 100, updatedAt: 100 },
        { id: 'prov-cursor', presetId: 'cursor', createdAt: 100, updatedAt: 100 }
      ])
      .run()
    dbh.db
      .insert(agentTable)
      .values([{ id: 'ag-loc', type: 'local', name: 'Local CLI', instructions: '', orderKey: 'a2' }])
      .run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values({ agentId: 'ag-loc', providerId: 'prov-codex', enabled: true, model: { kind: 'native-default' } })
      .run()

    const sessionId = 's-local-seamless'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Seamless', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const hDur = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '1', {
      supersedeSession: false
    }).activated
    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: hDur.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'durable origin' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: hDur.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'durable reply' }] } }
    })

    // Switch pi-durable -> local (codex)
    sessions.update(sessionId, { agentId: 'ag-loc' })
    const u2 = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'switch to codex' }] } }
    })
    const hCodex = localContext(
      sessionId,
      'ag-loc',
      u2.id,
      {
        kind: 'new',
        providerId: 'prov-codex',
        model: { kind: 'native-default' },
        env: {},
        encryptedEnv: null,
        handoffCutoffMessageId: a1.id,
        supersedesPriorSessionContexts: true
      },
      undefined,
      'codex-thread-1'
    )!
    expect(hCodex.status).toBe('pending')
    expect(hCodex.handoffStatus).toBe('pending')
    expect(hCodex.handoffCutoffMessageId).toBe(a1.id)
    const codexHandoff = await readSessionHistory(sessionId, u2.id, hCodex.id)
    expect(codexHandoff?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('durable reply') })

    contexts.confirmNativeAdmission(hCodex.id)
    expect(contexts.context(hDur.id).status).toBe('active')
    expect(contexts.context(hCodex.id)).toMatchObject({ status: 'active', handoffStatus: 'delivered' })
    const a2 = messages.saveMessage({
      sessionId,
      parentId: u2.id,
      contextId: hCodex.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'codex reply' }] } }
    })

    // Switch local provider codex -> cursor on same non-empty session
    dbh.db
      .update(agentProviderBindingTable)
      .set({ providerId: 'prov-cursor' })
      .where(eq(agentProviderBindingTable.agentId, 'ag-loc'))
      .run()
    const u3 = messages.saveMessage({
      sessionId,
      parentId: a2.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'switch to cursor' }] } }
    })
    const hCursor = localContext(
      sessionId,
      'ag-loc',
      u3.id,
      {
        kind: 'new',
        providerId: 'prov-cursor',
        model: { kind: 'native-default' },
        env: {},
        encryptedEnv: null,
        handoffCutoffMessageId: a2.id,
        supersedesPriorSessionContexts: true
      },
      undefined,
      'cursor-thread-1'
    )!
    expect(hCursor.status).toBe('pending')
    expect(hCursor.handoffCutoffMessageId).toBe(a2.id)
    const cursorHandoff = await readSessionHistory(sessionId, u3.id, hCursor.id)
    expect(cursorHandoff?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('codex reply') })

    contexts.confirmNativeAdmission(hCursor.id)
    expect(contexts.context(hCodex.id).status).toBe('active')
    expect(contexts.context(hCursor.id)).toMatchObject({
      status: 'active',
      handoffStatus: 'delivered',
      localProviderId: 'prov-cursor'
    })
  })

  it('keeps prior Claude transcript claimed during post-/clear empty-segment bind until native admission', async () => {
    const sessionId = 's-clear-bind-admission'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Clear Cutover', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const h1 = contexts.activateContext(
      prepareClaudeBranch(sessionId, tempRoot, 'cc-clear-1', rootId).id,
      'cc-clear-1',
      {
        supersedeSession: false
      }
    ).activated

    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: h1.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'before clear' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: h1.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply' }] } }
    })

    const projSlug = join(claudeProjectsDir, 'proj-clear')
    const claudeTranscript = join(projSlug, 'cc-clear-1.jsonl')
    mkdirSync(projSlug, { recursive: true })
    writeFileSync(claudeTranscript, '{"type":"user"}\n')

    const clearMsg = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    })

    sessions.update(sessionId, { agentId: 'ag-dur' })
    const h2 = prepareDurableBranch(sessionId, clearMsg.id)
    expect(h2.handoffStatus).toBe('none')

    const boundH2 = contexts.bindContext(h2.id, '1')
    expect(boundH2.status).toBe('pending')
    expect(contexts.context(h1.id).status).toBe('active')
    expect(contexts.isNativeThreadClaimed('claude-code', 'cc-clear-1')).toBe(true)
    await sweepAgentOrphans()
    expect(existsSync(claudeTranscript)).toBe(true)

    const u2 = messages.saveMessage({
      sessionId,
      parentId: clearMsg.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'first prompt after clear' }] } }
    })
    prepareNativeSubmission(sessionId, u2.id, boundH2.id, { text: 'first prompt after clear', parts: u2.data.parts })
    applyNativeSubmissionResult(sessionId, boundH2.id, {
      status: 'acknowledged',
      inputId: u2.id as never,
      facts: []
    })

    // Cross-backend post-/clear admission keeps prior Claude transcript active until same-backend supersession,
    // while /clear isolates pathRows so switching back to Claude creates a fresh context rather than reusing h1.
    expect(contexts.context(h1.id).status).toBe('active')
    expect(
      planSessionTransitionTx(
        dbh.db,
        sessionId,
        { kind: 'claude-code', agentId: 'ag-cc', agentUpdatedAt: '1', claudeConfigDir: tempRoot },
        u2.id
      ).plan
    ).toMatchObject({ kind: 'create_fresh', supersedesPriorSessionContexts: false })

    const h3 = prepareClaudeBranch(sessionId, tempRoot, 'cc-clear-2', u2.id)
    expect(
      application.get('DbService').withWriteTx((tx) => contexts.activateContextTx(tx, h3.id, 'cc-clear-2')).superseded
    ).toEqual([])
    expect(contexts.context(h1.id).status).toBe('active')
    application.get('DbService').withWriteTx((tx) => contexts.markReclaimableTx(tx, h1.id))
    expect(contexts.context(h1.id).status).toBe('reclaimable')
    expect(contexts.isNativeThreadClaimed('claude-code', 'cc-clear-1')).toBe(false)
    await runScopedAutoGc([contexts.context(h1.id)])
    expect(existsSync(claudeTranscript)).toBe(false)
  })

  it('enforces idle/settled guards and closes live connections on both cross-type and same-type reassignSession', async () => {
    dbh.db
      .insert(agentProviderTable)
      .values([
        { id: 'prov-codex-r', presetId: 'codex', createdAt: 100, updatedAt: 100 },
        { id: 'prov-cursor-r', presetId: 'cursor', createdAt: 100, updatedAt: 100 }
      ])
      .run()
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'ag-loc-codex', type: 'local', name: 'Local Codex', instructions: '', orderKey: 'a3' },
        { id: 'ag-loc-cursor', type: 'local', name: 'Local Cursor', instructions: '', orderKey: 'a4' }
      ])
      .run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values([
        { agentId: 'ag-loc-codex', providerId: 'prov-codex-r', enabled: true, model: { kind: 'native-default' } },
        { agentId: 'ag-loc-cursor', providerId: 'prov-cursor-r', enabled: true, model: { kind: 'native-default' } }
      ])
      .run()

    const sessionId = 's-reassign-guards'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-cc', workspaceId: 'ws-1', name: 'Reassign Guards', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const hClaude = contexts.activateContext(
      prepareClaudeBranch(sessionId, tempRoot, 'cc-reassign-1', rootId).id,
      'cc-reassign-1',
      { supersedeSession: false }
    ).activated
    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: hClaude.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: hClaude.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 1' }] } }
    })

    const getSessionBusyState = vi.fn<() => { busy: boolean; reason?: 'background_work' }>(() => ({ busy: false }))
    const closeSessionForArchive = vi.fn().mockResolvedValue(undefined)
    const deleteShared = vi.fn()
    vi.spyOn(application, 'isReady').mockReturnValue(true)
    MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })
    MockApplicationUtils.setService('CacheService', { deleteShared })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getSessionBusyState,
      closeSessionForArchive
    })

    const lifecycle = new AgentLifecycleService()

    // 1. Rejects when runtime has an active turn, queued input, or secondary background work.
    getSessionBusyState.mockReturnValueOnce({ busy: true, reason: 'background_work' })
    await expect(lifecycle.reassignSession(sessionId, { agentId: 'ag-dur' })).rejects.toMatchObject({
      code: 'RESOURCE_LOCKED'
    })
    expect(getSessionBusyState).toHaveBeenCalledWith(sessionId, { scope: 'teardown' })
    expect(sessions.getById(sessionId).agentId).toBe('ag-cc')
    expect(contexts.context(hClaude.id).status).toBe('active')
    expect(closeSessionForArchive).not.toHaveBeenCalled()

    // 2. Rejects when product messages have unsettled work (pending assistant reply).
    const pendingTurn = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    await expect(lifecycle.reassignSession(sessionId, { agentId: 'ag-dur' })).rejects.toMatchObject({
      code: 'RESOURCE_LOCKED'
    })
    expect(sessions.getById(sessionId).agentId).toBe('ag-cc')
    expect(closeSessionForArchive).not.toHaveBeenCalled()

    messages.saveMessage({
      sessionId,
      parentId: a1.id,
      message: { id: pendingTurn.id, role: 'assistant', status: 'success', data: { parts: [] } }
    })

    // 3. Cross-runtime switch keeps live connection warm without closing it and clears stale runtime caches.
    await lifecycle.reassignSession(sessionId, { agentId: 'ag-loc-codex' })
    expect(closeSessionForArchive).not.toHaveBeenCalled()
    for (const key of [
      AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId),
      AGENT_SESSION_GOAL_CACHE_KEY(sessionId),
      AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId),
      AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(sessionId),
      AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(sessionId),
      AGENT_SESSION_TASK_EVENTS_CACHE_KEY(sessionId),
      AGENT_SESSION_COST_CACHE_KEY(sessionId),
      AGENT_SESSION_FOLLOWUPS_CACHE_KEY(buildAgentSessionTopicId(sessionId))
    ]) {
      expect(deleteShared).toHaveBeenCalledWith(key)
    }
    expect(sessions.getById(sessionId).agentId).toBe('ag-loc-codex')
    expect(contexts.context(hClaude.id).status).toBe('active')

    // 4. Same-type agent switch (local Codex agent -> local Cursor agent) also preserves warm connection and clears caches.
    deleteShared.mockClear()
    await lifecycle.reassignSession(sessionId, { agentId: 'ag-loc-cursor' })
    expect(closeSessionForArchive).not.toHaveBeenCalled()
    expect(deleteShared).toHaveBeenCalledTimes(8)
    expect(sessions.getById(sessionId).agentId).toBe('ag-loc-cursor')
    expect(contexts.context(hClaude.id).status).toBe('active')
  })

  it('keeps the newly forked Pi Durable context when connecting a pending edit-and-resend turn (#28533)', () => {
    const modelId: UniqueModelId = 'openai::gpt-4o'
    const sessionId = 's-edit-resend-preturn'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Edit Resend Pre-turn', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const ctxA = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '4', {
      supersedeSession: false
    }).activated

    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: ctxA.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 1' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u1.id, ctxA.id))
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: ctxA.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: ctxA.durableStoreId!, conversationId: '4', entryId: '10' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 1' }] } }
    })
    const u2 = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      contextId: ctxA.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 2 original' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u2.id, ctxA.id))
    messages.saveMessage({
      sessionId,
      parentId: u2.id,
      contextId: ctxA.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: ctxA.durableStoreId!, conversationId: '4', entryId: '20' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 2 original' }] } }
    })

    // Mirror AgentChatContextProvider + AgentSessionForkOperations edit-and-resend persistence:
    // replaceEditBranchTx -> persistDispatchTx (user + pending assistant) -> reserveDurableBranchTx -> stamp -> activate.
    const ctxBId = uuidv7()
    const edited = application.get('DbService').withWriteTx((tx) => {
      const snapshot = messages.readEditSnapshotTx(tx, sessionId, u2.id)
      messages.replaceEditBranchTx(tx, sessionId, snapshot.plan)
      const persisted = agentChatContextProvider.persistDispatchTx(
        tx,
        {
          sessionId,
          topicId: `agent-session:${sessionId}`,
          agentId: 'ag-dur',
          parentMessageId: a1.id,
          agentUpdatedAt: '1',
          agentType: 'pi-durable',
          agentName: 'Durable Agent',
          agentDefaultModel: modelId,
          uniqueModelId: modelId,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          headless: false,
          messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
          userMessageId: uuidv7(),
          userMessageParts: [{ type: 'text', text: 'turn 2 edited' }],
          shouldAutoNameInitialTurn: false
        },
        undefined,
        'edit'
      )
      const reserved = reserveDurableBranchTx(tx, sessionId, persisted.userMessage.id, '205', ctxBId)
      messages.stampMessageContextTx(tx, sessionId, [persisted.userMessage.id], reserved.id)
      contexts.saveCheckpointsTx(tx, reserved.id, [
        {
          messageId: a1.id,
          checkpoint: {
            checkpoint: {
              runtime: 'pi-durable',
              backendId: ctxA.durableStoreId!,
              conversationId: '205',
              entryId: '210'
            }
          }
        }
      ])
      contexts.activateContextTx(tx, reserved.id, '205', { supersedeSession: false })
      return { persisted, reserved }
    })

    const preTurnView = inspectTurnBranchTx(dbh.db, sessionId, edited.persisted.assistantMessageId, 'pi-durable')
    expect(preTurnView.kind).toBe('reserved_pending')
    expect(preTurnView.settledHead).toBe(asProductMessageId(a1.id))
    expect(preTurnView.branchContext?.row.id).toBe(edited.reserved.id)

    // Connecting the pending edit-and-resend turn must select the newly forked context (thread 205), not old thread 4.
    const connected = prepareDurableBranch(sessionId, edited.persisted.assistantMessageId)
    expect(connected.id).toBe(edited.reserved.id)
    expect(connected.nativeThreadId).toBe('205')

    // Complete the edited reply and send turn 3; turn 3 must stay on thread 205 and remain editable.
    prepareNativeSubmission(sessionId, edited.persisted.userMessage.id, connected.id)
    new AgentSessionMessageBackend({
      sessionId,
      assistantMessageId: edited.persisted.assistantMessageId,
      modelId,
      runtimeResumeToken: () => connected.nativeThreadId!,
      contextId: () => connected.id,
      forkAnchor: () => ({
        checkpoint: {
          runtime: 'pi-durable',
          backendId: connected.durableStoreId!,
          conversationId: connected.nativeThreadId!,
          entryId: '215'
        }
      })
    }).persistAssistant({
      finalMessage: {
        id: edited.persisted.assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'reply 2 edited' }]
      },
      status: 'success'
    })

    const turn3 = application.get('DbService').withWriteTx((tx) =>
      agentChatContextProvider.persistDispatchTx(tx, {
        sessionId,
        topicId: `agent-session:${sessionId}`,
        agentId: 'ag-dur',
        parentMessageId: edited.persisted.assistantMessageId,
        agentUpdatedAt: '1',
        agentType: 'pi-durable',
        agentName: 'Durable Agent',
        agentDefaultModel: modelId,
        uniqueModelId: modelId,
        reasoningEffort: 'default',
        serviceTier: 'standard',
        headless: false,
        messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
        userMessageId: uuidv7(),
        userMessageParts: [{ type: 'text', text: 'turn 3' }],
        shouldAutoNameInitialTurn: false
      })
    )
    const turn3View = inspectTurnBranchTx(dbh.db, sessionId, turn3.assistantMessageId, 'pi-durable')
    expect(turn3View.kind).toBe('unclaimed_pending')
    expect(turn3View.settledHead).toBe(asProductMessageId(edited.persisted.assistantMessageId))
    const connectedTurn3 = prepareDurableBranch(sessionId, turn3.assistantMessageId)
    expect(connectedTurn3.id).toBe(edited.reserved.id)
    expect(connectedTurn3.nativeThreadId).toBe('205')
    expect(readHistoryActions(sessionId, [turn3.userMessage.id]).get(turn3.userMessage.id)?.edit).toBeNull()
    const checkpointRow = dbh.db
      .select()
      .from(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.messageId, edited.persisted.assistantMessageId))
      .get()
    expect(checkpointRow?.contextId).toBe(edited.reserved.id)
    expect(
      new PiDurableRuntimeDriver().isForkCheckpoint(
        (checkpointRow?.checkpoint as { checkpoint?: unknown })?.checkpoint,
        connected
      )
    ).toBe(true)
  })

  it('rebuilds missing Pi Durable storage on edited turns using pre-edit settled history without falling back to prior active threads', () => {
    const modelId: UniqueModelId = 'openai::gpt-4o'
    const sessionId = 's-edit-rebuild-dur'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Edit Rebuild Durable', orderKey: 'a0' })
      .run()
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sessionId))
    const ctxA = contexts.activateContext(prepareDurableBranch(sessionId, rootId).id, '4', {
      supersedeSession: false
    }).activated

    const u1 = messages.saveMessage({
      sessionId,
      parentId: rootId,
      contextId: ctxA.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 1' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u1.id, ctxA.id))
    const a1 = messages.saveMessage({
      sessionId,
      parentId: u1.id,
      contextId: ctxA.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: ctxA.durableStoreId!, conversationId: '4', entryId: '10' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 1' }] } }
    })
    const u2 = messages.saveMessage({
      sessionId,
      parentId: a1.id,
      contextId: ctxA.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'turn 2 original' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, sessionId, u2.id, ctxA.id))
    messages.saveMessage({
      sessionId,
      parentId: u2.id,
      contextId: ctxA.id,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: ctxA.durableStoreId!, conversationId: '4', entryId: '20' }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 2 original' }] } }
    })

    const ctxBId = uuidv7()
    const editedTurn2 = application.get('DbService').withWriteTx((tx) => {
      const snapshot = messages.readEditSnapshotTx(tx, sessionId, u2.id)
      messages.replaceEditBranchTx(tx, sessionId, snapshot.plan)
      const persisted = agentChatContextProvider.persistDispatchTx(
        tx,
        {
          sessionId,
          topicId: `agent-session:${sessionId}`,
          agentId: 'ag-dur',
          parentMessageId: a1.id,
          agentUpdatedAt: '1',
          agentType: 'pi-durable',
          agentName: 'Durable Agent',
          agentDefaultModel: modelId,
          uniqueModelId: modelId,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          headless: false,
          messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
          userMessageId: uuidv7(),
          userMessageParts: [{ type: 'text', text: 'turn 2 edited' }],
          shouldAutoNameInitialTurn: false
        },
        undefined,
        'edit'
      )
      const reserved = reserveDurableBranchTx(tx, sessionId, persisted.userMessage.id, '205', ctxBId)
      messages.stampMessageContextTx(tx, sessionId, [persisted.userMessage.id], reserved.id)
      contexts.activateContextTx(tx, reserved.id, '205', { supersedeSession: false })
      return { persisted, reserved }
    })

    // Missing-store rebuild on Turn 2+ edit detaches ctxB, anchors replacement at a1 (not pending assistant),
    // and keeps subsequent retries on replacement instead of falling back to ctxA (thread 4).
    const replacement = prepareDurableBranch(
      sessionId,
      editedTurn2.persisted.assistantMessageId,
      editedTurn2.reserved.id
    )
    expect(contexts.context(editedTurn2.reserved.id).status).toBe('reclaimable')
    expect(replacement.id).not.toBe(ctxA.id)
    expect(replacement.id).not.toBe(editedTurn2.reserved.id)
    expect(replacement.handoffCutoffMessageId).toBe(a1.id)
    expect(replacement.handoffStatus).toBe('pending')

    const retried = prepareDurableBranch(sessionId, editedTurn2.persisted.assistantMessageId)
    expect(retried.id).toBe(replacement.id)

    const boundReplacement = contexts.bindContext(replacement.id, '1')
    prepareNativeSubmission(sessionId, editedTurn2.persisted.userMessage.id, boundReplacement.id)
    new AgentSessionMessageBackend({
      sessionId,
      assistantMessageId: editedTurn2.persisted.assistantMessageId,
      modelId,
      runtimeResumeToken: () => '1',
      contextId: () => boundReplacement.id,
      forkAnchor: () => ({
        checkpoint: {
          runtime: 'pi-durable',
          backendId: boundReplacement.durableStoreId!,
          conversationId: '1',
          entryId: '2'
        }
      })
    }).persistAssistant({
      finalMessage: {
        id: editedTurn2.persisted.assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'rebuilt reply 2' }]
      },
      status: 'success'
    })
    contexts.confirmNativeAdmission(boundReplacement.id)

    const reattributedUser = dbh.db
      .select({ contextId: agentSessionMessageTable.contextId })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, editedTurn2.persisted.userMessage.id))
      .get()
    const reattributedAssistant = dbh.db
      .select({ contextId: agentSessionMessageTable.contextId })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, editedTurn2.persisted.assistantMessageId))
      .get()
    const checkpointRow = dbh.db
      .select()
      .from(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.messageId, editedTurn2.persisted.assistantMessageId))
      .get()
    expect(reattributedUser?.contextId).toBe(boundReplacement.id)
    expect(reattributedAssistant?.contextId).toBe(boundReplacement.id)
    expect(checkpointRow?.contextId).toBe(boundReplacement.id)

    // Turn 1 edit + missing-store rebuild must have no visible prior history (handoffCutoffMessageId = null).
    const sTurn1 = 's-edit-rebuild-turn1'
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sTurn1, agentId: 'ag-dur', workspaceId: 'ws-1', name: 'Turn 1 Rebuild', orderKey: 'a1' })
      .run()
    const turn1Root = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, sTurn1))
    const turn1Edit = application.get('DbService').withWriteTx((tx) => {
      const persisted = agentChatContextProvider.persistDispatchTx(
        tx,
        {
          sessionId: sTurn1,
          topicId: `agent-session:${sTurn1}`,
          agentId: 'ag-dur',
          parentMessageId: turn1Root,
          agentUpdatedAt: '1',
          agentType: 'pi-durable',
          agentName: 'Durable Agent',
          agentDefaultModel: modelId,
          uniqueModelId: modelId,
          reasoningEffort: 'default',
          serviceTier: 'standard',
          headless: false,
          messageSnapshot: { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' },
          userMessageId: uuidv7(),
          userMessageParts: [{ type: 'text', text: 'turn 1 edited' }],
          shouldAutoNameInitialTurn: false
        },
        undefined,
        'edit'
      )
      const reserved = reserveDurableBranchTx(tx, sTurn1, persisted.userMessage.id, '1')
      messages.stampMessageContextTx(tx, sTurn1, [persisted.userMessage.id], reserved.id)
      return { persisted, reserved }
    })
    const turn1Replacement = prepareDurableBranch(sTurn1, turn1Edit.persisted.assistantMessageId, turn1Edit.reserved.id)
    expect(turn1Replacement.handoffCutoffMessageId).toBeNull()
    expect(turn1Replacement.handoffStatus).toBe('none')
    expect(prepareDurableBranch(sTurn1, turn1Edit.persisted.assistantMessageId).id).toBe(turn1Replacement.id)
  })
})
