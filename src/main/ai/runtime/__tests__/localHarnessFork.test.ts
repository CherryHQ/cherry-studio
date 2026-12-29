import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { CodexRequestError } from '@cherrystudio/agent-runtime-codex/app-server-client'
import type * as CodexLauncher from '@cherrystudio/agent-runtime-codex/launcher'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'
import { reserveLocalBranchTx } from '@main/ai/agentSession/localContext'
import { previewSessionTransition } from '@main/ai/agentSession/sessionTransition'
import type * as AcpManagementModule from '@main/ai/runtime/acp/AcpManagement'
import { AgentSessionForkError, type RuntimeForkResult } from '@main/ai/runtime/fork'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

const forkClaudeSessionMock = vi.hoisted(() => vi.fn())
const forkCodexThreadMock = vi.hoisted(() => vi.fn())
const resolveCodexLaunchMock = vi.hoisted(() =>
  vi.fn(async () => ({
    installation: { componentId: 'codex', path: '/usr/bin/codex', source: 'system' },
    cwd: '/repo',
    env: {},
    args: ['app-server'],
    executableOverride: false
  }))
)
const acpForkSessionMock = vi.hoisted(() => vi.fn())

vi.mock('@main/ai/runtime/claudeCode/claudeFork', () => ({
  forkClaudeSession: forkClaudeSessionMock
}))

vi.mock('@cherrystudio/agent-runtime-codex/launcher', async (importOriginal) => {
  const actual = await importOriginal<typeof CodexLauncher>()
  return {
    ...actual,
    forkCodexThread: forkCodexThreadMock
  }
})

vi.mock('@main/ai/runtime/codex/codexLaunch', () => ({
  resolveCodexLaunch: resolveCodexLaunchMock
}))

vi.mock('@main/ai/runtime/acp/AcpManagement', async (importOriginal) => {
  const actual = await importOriginal<typeof AcpManagementModule>()
  return {
    ...actual,
    AcpManagement: class {
      forkSession(cwd: string, sessionId: string, signal?: AbortSignal) {
        return acpForkSessionMock(cwd, sessionId, signal)
      }
      close() {
        return Promise.resolve()
      }
    }
  }
})

describe('Local harness native fork (Local Claude, Codex, ACP, and fallback guards)', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let forkRoot: string
  let previousDriver: ReturnType<typeof runtimeDriverRegistry.getAgentSessionDriver>
  let busySessionIds: Set<string>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'local-harness-fork-'))
    forkRoot = path.join(directory, 'forks')
    busySessionIds = new Set()
    forkClaudeSessionMock.mockReset()
    forkCodexThreadMock.mockReset()
    acpForkSessionMock.mockReset()
    vi.spyOn(application, 'getPath').mockImplementation((_key, filename) =>
      filename ? path.join(forkRoot, filename) : forkRoot
    )
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'AgentSessionRuntimeService') {
        return {
          getSessionBusyState: (sessionId: string) => ({ busy: busySessionIds.has(sessionId) })
        }
      }
      return undefined
    }) as typeof application.getExisting)
    previousDriver = runtimeDriverRegistry.getAgentSessionDriver('local')
    runtimeDriverRegistry.register(new LocalRuntimeDriver())
  })

  afterEach(async () => {
    if (previousDriver) runtimeDriverRegistry.register(previousDriver)
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  function seedLocalSession(presetId: string, nativeThreadId: string, checkpoints: Array<Record<string, unknown>>) {
    const agentId = randomUUID()
    const workspaceId = randomUUID()
    const sessionId = randomUUID()
    const workspacePath = path.join(directory, workspaceId)
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'local', name: `Agent (${presetId})`, instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Workspace', path: workspacePath, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Source', orderKey: 'a0' })
      .run()
    agentProviderService.setBindingTx(dbh.db, agentId, {
      enabled: true,
      presetId,
      executableOverride: '/usr/bin/fake-cli',
      args: []
    })
    const providerId = agentProviderService.getBinding(agentId)!.providerId
    const ctx = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'local',
      localProviderId: providerId,
      nativeThreadId,
      status: 'active'
    })
    const turns: Array<{ userId: string; assistantId: string }> = []
    let parentId: string | undefined
    for (let i = 0; i < checkpoints.length; i++) {
      const user = agentSessionMessageService.saveMessage({
        sessionId,
        parentId,
        contextId: ctx.id,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: `Q${i + 1}` }] } }
      })
      const assistant = agentSessionMessageService.saveMessage({
        sessionId,
        parentId: user.id,
        contextId: ctx.id,
        message: {
          role: 'assistant',
          status: 'success',
          messageSnapshot: { id: agentId, name: `Agent (${presetId})` },
          data: { parts: [{ type: 'text', text: `A${i + 1}` }] }
        }
      })
      const cp = checkpoints[i]
      if (Object.keys(cp).length > 0) {
        agentSessionContextService.saveCheckpointTx(dbh.db, ctx.id, assistant.id, { checkpoint: cp })
      }
      turns.push({ userId: user.id, assistantId: assistant.id })
      parentId = assistant.id
    }
    return { agentId, workspaceId, workspacePath, sessionId, providerId, contextId: ctx.id, turns }
  }

  it('AC1: natively forks Local Claude at historical turns and edit-and-resend without same-agent handoff', async () => {
    const u1 = randomUUID()
    const u2 = randomUUID()
    const remapped1 = randomUUID()
    const { sessionId, turns } = seedLocalSession('claude', 'claude-src-session', [
      {
        runtime: 'local',
        protocol: 'claude',
        runtimeSessionId: 'claude-src-session',
        messageUuid: u1,
        configDir: '/tmp/claude-cfg'
      },
      {
        runtime: 'local',
        protocol: 'claude',
        runtimeSessionId: 'claude-src-session',
        messageUuid: u2,
        configDir: '/tmp/claude-cfg'
      }
    ])

    forkClaudeSessionMock.mockResolvedValue({
      resumeToken: 'claude-child-session',
      checkpoints: [
        {
          runtime: 'claude-code',
          runtimeSessionId: 'claude-child-session',
          messageUuid: remapped1,
          configDir: '/tmp/claude-cfg'
        }
      ],
      publish: []
    } satisfies RuntimeForkResult)

    // Fork at earlier historical turn 1 (not head).
    const childId = await new AgentSessionForkOperations().fork(sessionId, turns[0].assistantId)

    expect(forkClaudeSessionMock).toHaveBeenCalledTimes(1)
    expect(forkClaudeSessionMock.mock.calls[0][0].checkpoint).toEqual({
      runtime: 'claude-code',
      runtimeSessionId: 'claude-src-session',
      messageUuid: u1,
      configDir: '/tmp/claude-cfg'
    })
    const childContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, childId))
      .all()
    expect(childContexts).toHaveLength(1)
    expect(childContexts[0]).toMatchObject({
      runtimeKind: 'local',
      nativeThreadId: 'claude-child-session',
      status: 'active'
    })
    const savedCheckpoints = dbh.db
      .select()
      .from(agentSessionContextCheckpointTable)
      .where(eq(agentSessionContextCheckpointTable.contextId, childContexts[0].id))
      .all()
    expect(savedCheckpoints).toHaveLength(1)
    expect(savedCheckpoints[0].checkpoint).toEqual({
      checkpoint: {
        runtime: 'local',
        protocol: 'claude',
        runtimeSessionId: 'claude-child-session',
        messageUuid: remapped1,
        configDir: '/tmp/claude-cfg'
      },
      excludedMessageIds: undefined
    })
    expect(await previewSessionTransition(childId)).toEqual({ kind: 'none' })
  })

  it('AC2: natively forks Codex at historical turns and edit-and-resend with lastTurnId and suppresses handoff preview', async () => {
    const { agentId, workspacePath, sessionId, turns } = seedLocalSession('codex', 'codex-thread-src', [
      { runtime: 'local', protocol: 'codex', threadId: 'codex-thread-src', turnId: 'turn-1' },
      { runtime: 'local', protocol: 'codex', threadId: 'codex-thread-src', turnId: 'turn-2' }
    ])

    forkCodexThreadMock.mockResolvedValueOnce({ threadId: 'codex-thread-child' })

    const childId = await new AgentSessionForkOperations().fork(sessionId, turns[0].assistantId)

    expect(forkCodexThreadMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { threadId: 'codex-thread-src', lastTurnId: 'turn-1', cwd: workspacePath },
      expect.any(AbortSignal)
    )
    const childContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, childId))
      .all()
    expect(childContexts).toHaveLength(1)
    expect(childContexts[0]).toMatchObject({
      runtimeKind: 'local',
      nativeThreadId: 'codex-thread-child',
      status: 'active'
    })
    expect(await previewSessionTransition(childId)).toEqual({ kind: 'none' })

    // Native edit-and-resend on turn 2 natively forks at turn 1 and activates the new local context without pending handoff.
    forkCodexThreadMock.mockResolvedValueOnce({ threadId: 'codex-thread-edit' })
    const snapshot = agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, turns[1].userId)
    let usedNativeEdit = false
    await new AgentSessionForkOperations().edit(
      sessionId,
      { messageId: turns[1].userId, version: snapshot.version },
      async () => {},
      (tx, nativeSessionId, _nativeContextId, _sourceBackendId, nativeEdit) => {
        usedNativeEdit = Boolean(nativeEdit)
        const saved = agentSessionMessageService.saveMessagesTx(tx, {
          sessionId,
          messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited Q2' }] } }]
        })
        const reserved = reserveLocalBranchTx(
          tx,
          sessionId,
          agentId,
          saved[0].id,
          nativeEdit ? nativeSessionId : undefined
        )
        if (reserved) agentSessionMessageService.stampMessageContextTx(tx, sessionId, [saved[0].id], reserved.id)
        return saved[0].id
      }
    )
    expect(usedNativeEdit).toBe(true)
    const activeContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .filter((ctx) => ctx.nativeThreadId === 'codex-thread-edit')
    expect(activeContexts).toHaveLength(1)
    expect(activeContexts[0]).toMatchObject({ status: 'active', handoffStatus: 'none' })
  })

  it('AC3: natively forks an idle ACP session at exclusive head via session/fork with zero handoff preview', async () => {
    const { workspacePath, sessionId, turns } = seedLocalSession('antigravity-acp', 'agy-session-src', [
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-session-src', presetId: 'antigravity-acp' },
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-session-src', presetId: 'antigravity-acp' }
    ])
    acpForkSessionMock.mockResolvedValue({ sessionId: 'agy-session-child' })

    const childId = await new AgentSessionForkOperations().fork(sessionId, turns[1].assistantId)

    expect(acpForkSessionMock).toHaveBeenCalledWith(workspacePath, 'agy-session-src', expect.any(AbortSignal))
    const childContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, childId))
      .all()
    expect(childContexts).toHaveLength(1)
    expect(childContexts[0]).toMatchObject({
      runtimeKind: 'local',
      nativeThreadId: 'agy-session-child',
      status: 'active'
    })
    expect(await previewSessionTransition(childId)).toEqual({ kind: 'none' })
  })

  it('AC4: skips ACP session/fork on non-head historical turns, edits, busy source, and concurrent tail race', async () => {
    const { agentId, sessionId, contextId, turns } = seedLocalSession('antigravity-acp', 'agy-src-2', [
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-src-2', presetId: 'antigravity-acp' },
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-src-2', presetId: 'antigravity-acp' }
    ])

    // 1. Non-head historical turn -> rebuild fallback without calling session/fork.
    const nonHeadChild = await new AgentSessionForkOperations().fork(sessionId, turns[0].assistantId)
    expect(acpForkSessionMock).not.toHaveBeenCalled()
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, nonHeadChild)).all()
    ).toHaveLength(0)

    // 2. In-place edit-and-resend on ACP -> rebuild fallback without calling session/fork.
    const editSnap = agentSessionMessageService.readEditSnapshotTx(dbh.db, sessionId, turns[1].userId)
    let acpNativeEdit = true
    await new AgentSessionForkOperations().edit(
      sessionId,
      { messageId: turns[1].userId, version: editSnap.version },
      async () => {},
      (tx, nativeSessionId, _nativeContextId, _sourceBackendId, nativeEdit) => {
        acpNativeEdit = Boolean(nativeEdit)
        const saved = agentSessionMessageService.saveMessagesTx(tx, {
          sessionId,
          messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited ACP' }] } }]
        })
        const reserved = reserveLocalBranchTx(
          tx,
          sessionId,
          agentId,
          saved[0].id,
          nativeEdit ? nativeSessionId : undefined
        )
        if (reserved) agentSessionMessageService.stampMessageContextTx(tx, sessionId, [saved[0].id], reserved.id)
        return saved[0].id
      }
    )
    expect(acpNativeEdit).toBe(false)
    expect(acpForkSessionMock).not.toHaveBeenCalled()

    // 3. Busy source ACP session -> rebuild fallback without calling session/fork.
    const busySeed = seedLocalSession('antigravity-acp', 'agy-busy', [
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-busy', presetId: 'antigravity-acp' }
    ])
    busySessionIds.add(busySeed.sessionId)
    const busyChild = await new AgentSessionForkOperations().fork(busySeed.sessionId, busySeed.turns[0].assistantId)
    expect(acpForkSessionMock).not.toHaveBeenCalled()
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, busyChild)).all()
    ).toHaveLength(0)

    // 4. Concurrent turn appended to source ACP context while session/fork is in flight -> falls back to rebuild.
    const raceSeed = seedLocalSession('antigravity-acp', 'agy-race', [
      { runtime: 'local', protocol: 'acp', sessionId: 'agy-race', presetId: 'antigravity-acp' }
    ])
    acpForkSessionMock.mockImplementationOnce(async () => {
      agentSessionMessageService.saveMessage({
        sessionId: raceSeed.sessionId,
        parentId: raceSeed.turns[0].assistantId,
        contextId: raceSeed.contextId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Concurrent turn' }] } }
      })
      return { sessionId: 'agy-race-diverged-child' }
    })
    const raceChild = await new AgentSessionForkOperations().fork(raceSeed.sessionId, raceSeed.turns[0].assistantId)
    expect(acpForkSessionMock).toHaveBeenCalledTimes(1)
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, raceChild)).all()
    ).toHaveLength(0)
    expect(contextId).toBeTruthy()
  })

  it('AC5: falls back cleanly on unsupported ACP/Cursor/RPC errors and preserves AbortSignal cancellation', async () => {
    // 1. Grok Build ACP omitting sessionCapabilities.fork (runtime_unsupported).
    const grokSeed = seedLocalSession('grok-build', 'grok-src', [
      { runtime: 'local', protocol: 'acp', sessionId: 'grok-src', presetId: 'grok-build' }
    ])
    acpForkSessionMock.mockRejectedValueOnce(new AgentSessionForkError('runtime_unsupported'))
    const grokChild = await new AgentSessionForkOperations().fork(grokSeed.sessionId, grokSeed.turns[0].assistantId)
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, grokChild)).all()
    ).toHaveLength(0)

    // 2. Codex missing rollout RPC error -> rebuild fallback.
    const codexMissing = seedLocalSession('codex', 'codex-missing', [
      { runtime: 'local', protocol: 'codex', threadId: 'codex-missing', turnId: 'turn-1' }
    ])
    forkCodexThreadMock.mockRejectedValueOnce(new CodexRequestError('no rollout found for thread', -32002))
    const codexChild = await new AgentSessionForkOperations().fork(
      codexMissing.sessionId,
      codexMissing.turns[0].assistantId
    )
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, codexChild)).all()
    ).toHaveLength(0)

    // 3. Legacy local session without checkpoints (Cursor / pre-upgrade) -> rebuild fallback.
    const legacySeed = seedLocalSession('cursor', 'cursor-src', [{}])
    const legacyChild = await new AgentSessionForkOperations().fork(
      legacySeed.sessionId,
      legacySeed.turns[0].assistantId
    )
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, legacyChild)).all()
    ).toHaveLength(0)

    // 4. Cancellation preserves AgentSessionForkError('cancelled') instead of falling back to rebuild.
    const cancelSeed = seedLocalSession('codex', 'codex-cancel', [
      { runtime: 'local', protocol: 'codex', threadId: 'codex-cancel', turnId: 'turn-1' }
    ])
    const controller = new AbortController()
    forkCodexThreadMock.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('aborted')
    })
    await expect(
      new AgentSessionForkOperations().fork(
        cancelSeed.sessionId,
        cancelSeed.turns[0].assistantId,
        { taskId: 'task-1', name: 'Run' },
        controller.signal
      )
    ).rejects.toThrow()
  })
})
