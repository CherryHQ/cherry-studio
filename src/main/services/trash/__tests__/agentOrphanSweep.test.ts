import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase, seedSessionRoot } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { loggerService } from '@logger'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { registerRuntimeDrivers } from '@main/ai/runtime/registerDrivers'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentSessionRuntimeDriver } from '@main/ai/runtime/types'
import { BaseService } from '@main/core/lifecycle'

const { restoreJournalMock, closeSessionForArchive } = vi.hoisted(() => ({
  restoreJournalMock: { hasPendingRestore: vi.fn(() => false) },
  closeSessionForArchive: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@data/db/restore/restoreJournal', () => restoreJournalMock)

const { sweepAgentOrphans } = await import('@main/ai/agents/agentOrphanSweep')

/** Older than the sweep's 5-minute freshness gate. */
const STALE_SECONDS = (Date.now() - 60 * 60 * 1000) / 1000

/** Backdate a whole tree past the gate — `newestMtimeMs` walks children, so each one has to move. */
function makeStale(target: string) {
  if (statSync(target).isDirectory()) {
    for (const child of readdirSync(target)) makeStale(path.join(target, child))
  }
  utimesSync(target, STALE_SECONDS, STALE_SECONDS)
}

const AGENT_LIVE = '11111111-1111-4111-8111-111111111111'
const AGENT_TRASHED = '22222222-2222-4222-8222-222222222222'
const AGENT_GONE = '33333333-3333-4333-8333-333333333333'

describe('sweepAgentOrphans', () => {
  const dbh = setupTestDatabase()
  const applicationGet = application.get as Mock
  const originalApplicationGet = applicationGet.getMockImplementation()!
  const runtimeClaimedResumeTokens = new Set<string>()
  const warmClaimedResumeTokens = new Set<string>()
  let storage: AgentWorkspaceStorageService
  let root: string
  let workspacesRoot: string

  beforeEach(() => {
    BaseService.resetInstances()
    storage = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', storage)
    restoreJournalMock.hasPendingRestore.mockReturnValue(false)
    runtimeClaimedResumeTokens.clear()
    warmClaimedResumeTokens.clear()
    closeSessionForArchive.mockResolvedValue(undefined)
    applicationGet.mockImplementation((name: string) => {
      if (name === 'AgentSessionRuntimeService') {
        return {
          listClaimedResumeTokens: () => new Set(runtimeClaimedResumeTokens),
          cancelSessionForks: async () => {},
          closeSessionForArchive
        }
      }
      if (name === 'ClaudeCodeWarmQueryManager') {
        return {
          listClaimedResumeTokens: () => new Set(warmClaimedResumeTokens)
        }
      }
      return originalApplicationGet(name)
    })
    // Mirrors pathRegistry: system workspaces live *inside* the agents data root.
    root = mkdtempSync(path.join(tmpdir(), 'cs-agent-sweep-'))
    workspacesRoot = path.join(root, 'system')
    ;(application.getPath as Mock).mockImplementation((key: string, file?: string) => {
      if (key === 'feature.agents.data') return file ? path.join(root, file) : root
      if (key === 'feature.agents.system_workspaces') return workspacesRoot
      if (key === 'feature.agents.claude.projects') return path.join(root, '.claude', 'projects')
      return `/mock/${key}`
    })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    applicationGet.mockImplementation(originalApplicationGet)
    vi.mocked(application.getPath as Mock).mockReset()
  })

  async function seedAgent(id: string, deletedAt: number | null = null) {
    await dbh.db.insert(agentTable).values({
      id,
      type: 'claude-code',
      name: id,
      instructions: 'i',
      orderKey: 'a0',
      deletedAt
    })
  }

  async function seedSessionWithToken(sessionId: string, resumeToken: string) {
    await dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: `ws-${sessionId}`, name: 'ws', path: `/tmp/${sessionId}`, orderKey: 'a0' })
    await dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: null, name: sessionId, workspaceId: `ws-${sessionId}`, orderKey: 'a0' })
    const ctx = dbh.db
      .insert(agentSessionContextTable)
      .values({
        sessionId,
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: `/tmp/${sessionId}` },
        nativeThreadId: resumeToken,
        status: 'active'
      })
      .returning()
      .get()
    const msgId = `msg-${sessionId}`
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, sessionId),
      id: msgId,
      sessionId,
      contextId: ctx.id,
      role: 'user',
      data: { parts: [{ type: 'text', text: 'hi' }] },
      searchableText: 'hi',
      status: 'success'
    })
  }

  async function seedWorkspace(id: string, workspacePath: string) {
    await dbh.db.insert(agentWorkspaceTable).values({ id, name: id, path: workspacePath, orderKey: 'a0' })
  }

  it('never touches the runtime roots that sit beside the per-agent dirs', async () => {
    for (const name of ['.claude', '.pi', '.dsh', 'system']) {
      mkdirSync(path.join(root, name), { recursive: true })
      writeFileSync(path.join(root, name, 'keep.json'), '{}')
    }

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([])
    for (const name of ['.claude', '.pi', '.dsh', 'system']) {
      expect(existsSync(path.join(root, name, 'keep.json'))).toBe(true)
    }
  })

  it('keeps agent-id dirs (live and trashed) and removes ones whose agent row is gone', async () => {
    await seedAgent(AGENT_LIVE)
    await seedAgent(AGENT_TRASHED, Date.now())
    mkdirSync(path.join(root, AGENT_LIVE))
    mkdirSync(path.join(root, AGENT_TRASHED))
    const orphan = path.join(root, AGENT_GONE)
    mkdirSync(orphan)
    writeFileSync(path.join(orphan, 'residue.txt'), 'x')
    makeStale(orphan)

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([orphan])
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(path.join(root, AGENT_LIVE))).toBe(true)
    expect(existsSync(path.join(root, AGENT_TRASHED))).toBe(true)
  })

  it('keeps a warm agent dir — its agent row may not have committed when the keep-set was read', async () => {
    const racing = path.join(root, AGENT_GONE)
    mkdirSync(racing)
    writeFileSync(path.join(racing, 'identity.json'), '{}')

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([])
    expect(existsSync(racing)).toBe(true)
  })

  it('keeps a warm session workspace dir whose agent_workspace row has not committed yet', async () => {
    const racing = path.join(workspacesRoot, '2026-08-19', 'session-being-created')
    mkdirSync(racing, { recursive: true })

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([])
    expect(existsSync(racing)).toBe(true)
  })

  it('removes session workspace dirs whose agent_workspace row was purged, and the emptied date dir', async () => {
    const dateDir = path.join(workspacesRoot, '2026-08-19')
    const claimed = path.join(dateDir, 'session-claimed')
    const orphan = path.join(dateDir, 'session-purged')
    mkdirSync(claimed, { recursive: true })
    mkdirSync(orphan, { recursive: true })
    writeFileSync(path.join(orphan, 'agent-output.md'), 'x')
    makeStale(claimed)
    makeStale(orphan)
    await seedWorkspace('ws-1', claimed)

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([orphan])
    expect(existsSync(claimed)).toBe(true)

    // Purge the workspace row: the whole date dir goes on the next run.
    await dbh.db.delete(agentWorkspaceTable)
    const second = await sweepAgentOrphans()
    expect(second.removed).toEqual([claimed, dateDir])
    expect(existsSync(dateDir)).toBe(false)
  })

  it('defers reclaim for retained work without closing the conversation by its old directory name', async () => {
    const orphan = path.join(workspacesRoot, '2026-08-19', 'session-purged')
    mkdirSync(orphan, { recursive: true })
    writeFileSync(path.join(orphan, 'output.txt'), 'recoverable output')
    makeStale(orphan)
    const usageId = await storage.acquireUsage({
      sessionId: 'session-purged',
      cwd: orphan,
      owner: { kind: 'runtime', contextId: 'retained' }
    })
    closeSessionForArchive.mockRejectedValue(new Error('GC must not close a conversation'))
    await sweepAgentOrphans()
    expect(existsSync(path.join(orphan, 'output.txt'))).toBe(true)
    expect(closeSessionForArchive).not.toHaveBeenCalled()
    storage.releaseUsage(usageId)
    await sweepAgentOrphans()
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(`${orphan}.storage.json`)).toBe(false)
  })

  it('stands aside while a restore is staged — its dirs are on disk before the DB claims them', async () => {
    restoreJournalMock.hasPendingRestore.mockReturnValue(true)
    const orphan = path.join(root, AGENT_GONE)
    mkdirSync(orphan)
    writeFileSync(path.join(orphan, 'residue.txt'), 'x')
    makeStale(orphan)

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([])
    expect(existsSync(orphan)).toBe(true)
  })

  it('leaves plain files untouched at either root', async () => {
    const stray = path.join(root, 'stray.txt')
    const strayWorkspace = path.join(workspacesRoot, '2026-08-19', 'notes.txt')
    mkdirSync(path.dirname(strayWorkspace), { recursive: true })
    writeFileSync(stray, 'keep me')
    writeFileSync(strayWorkspace, 'keep me')

    const { removed } = await sweepAgentOrphans()

    expect(removed).toEqual([])
    expect(existsSync(stray)).toBe(true)
    expect(existsSync(strayWorkspace)).toBe(true)
  })

  it('returns without touching anything when the roots do not exist', async () => {
    ;(application.getPath as Mock).mockImplementation((key: string) => path.join(root, `missing-${key}`))

    await expect(sweepAgentOrphans()).resolves.toEqual({ removed: [], failedDrivers: [] })
  })

  describe('runtime session reclaim', () => {
    function registerDriver(type: string, reclaim: AgentSessionRuntimeDriver['reclaimOrphanSessions']) {
      runtimeDriverRegistry.register({
        type,
        validateSession: vi.fn(),
        connect: vi.fn(),
        reclaimOrphanSessions: reclaim
      })
    }

    afterEach(() => runtimeDriverRegistry.clearForTest())

    it('hands each driver the resume tokens of surviving sessions', async () => {
      await seedSessionWithToken('session-live', 'token-live')
      let seen: ReadonlySet<string> | undefined
      registerDriver('claude-code', async (tokens) => {
        seen = tokens
        return { removed: ['/tmp/reclaimed.jsonl'] }
      })

      const { removed } = await sweepAgentOrphans()

      expect([...(seen ?? [])]).toEqual(['token-live'])
      expect(removed).toContain('/tmp/reclaimed.jsonl')
    })

    it('isolates a failing runtime so the others still reclaim', async () => {
      registerDriver('failing-runtime', async () => {
        throw new Error('runtime reclaim exploded')
      })
      registerDriver('claude-code', async () => ({ removed: ['/tmp/claude.jsonl'] }))

      const { removed, failedDrivers } = await sweepAgentOrphans()

      expect(failedDrivers).toEqual(['failing-runtime'])
      expect(removed).toContain('/tmp/claude.jsonl')
    })

    it('logs removed paths alongside counts for post-hoc auditability', async () => {
      const infoSpy = vi.spyOn(loggerService, 'info')
      const reclaimedPaths = Array.from({ length: 55 }, (_, i) => `/tmp/reclaimed-${i}.jsonl`)
      registerDriver('claude-code', async () => ({ removed: reclaimedPaths }))

      try {
        await sweepAgentOrphans()
        const sweepCall = infoSpy.mock.calls.find((call) => call[0] === 'agent-orphan-sweep')
        expect(sweepCall).toBeDefined()
        expect(sweepCall?.[1]).toMatchObject({
          event: 'agent-orphan-sweep',
          runtimeSessions: { 'claude-code': 55 },
          removedCount: 55,
          removed: reclaimedPaths.slice(0, 50),
          removedTruncated: true
        })
      } finally {
        infoSpy.mockRestore()
      }
    })

    it('includes ClaudeCodeWarmQueryManager claimed tokens in keptResumeTokens and retries reclaimable Claude contexts', async () => {
      const warmToken = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const reclaimableToken = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      warmClaimedResumeTokens.add(warmToken)
      await seedSessionWithToken('session-live', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')
      const reclaimableCtx = dbh.db
        .insert(agentSessionContextTable)
        .values({
          sessionId: 'session-live',
          runtimeKind: 'claude-code',
          runtimeMeta: { configDir: '/tmp/session-live' },
          nativeThreadId: reclaimableToken,
          status: 'reclaimable'
        })
        .returning()
        .get()

      let seenTokens: ReadonlySet<string> | undefined
      let seenSurviving: ReadonlySet<string> | undefined
      const reclaimTranscript = vi.fn(async () => ['/tmp/retried-claude.jsonl'])
      runtimeDriverRegistry.register({
        type: 'claude-code',
        validateSession: vi.fn(),
        connect: vi.fn(),
        reclaimTranscript,
        reclaimOrphanSessions: async (tokens, options) => {
          seenTokens = tokens
          seenSurviving = options.survivingSessionIds
          return { removed: [] }
        }
      })

      const { removed } = await sweepAgentOrphans()

      expect(seenTokens?.has(warmToken)).toBe(true)
      expect(seenTokens?.has('cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toBe(true)
      expect(seenTokens?.has(reclaimableToken)).toBe(false)
      expect(seenSurviving?.has('session-live')).toBe(true)
      expect(reclaimTranscript).toHaveBeenCalledWith(reclaimableCtx.id, reclaimableToken, '/tmp/session-live')
      expect(removed).toContain('/tmp/retried-claude.jsonl')
    })

    it('reclaims explicitly reclaimable Claude transcripts via DB retry while preserving untracked transcripts under a live system-workspace session', async () => {
      registerRuntimeDrivers()
      const liveSessionId = 'eacfd105-924e-4bec-940a-8f471027f98d'
      const activeToken = '11111111-1111-4111-8111-111111111111'
      const reclaimableToken = '22222222-2222-4222-8222-222222222222'
      const untrackedToken = '33333333-3333-4333-8333-333333333333'
      await seedSessionWithToken(liveSessionId, activeToken)
      const reclaimableCtx = dbh.db
        .insert(agentSessionContextTable)
        .values({
          sessionId: liveSessionId,
          runtimeKind: 'claude-code',
          nativeThreadId: reclaimableToken,
          status: 'reclaimable'
        })
        .returning()
        .get()

      const projectDir = path.join(root, '.claude', 'projects', `-tmp-Agents-system-2026-10-11-${liveSessionId}`)
      mkdirSync(projectDir, { recursive: true })
      const activeFile = path.join(projectDir, `${activeToken}.jsonl`)
      const reclaimableFile = path.join(projectDir, `${reclaimableToken}.jsonl`)
      const untrackedFile = path.join(projectDir, `${untrackedToken}.jsonl`)
      const memoryFile = path.join(projectDir, 'memory', 'MEMORY.md')
      mkdirSync(path.dirname(memoryFile), { recursive: true })
      for (const file of [activeFile, reclaimableFile, untrackedFile, memoryFile]) {
        writeFileSync(file, '{"type":"user"}\n')
        makeStale(file)
      }

      const { removed } = await sweepAgentOrphans()

      expect(removed).toContain(reclaimableFile)
      expect(existsSync(reclaimableFile)).toBe(false)
      expect(existsSync(activeFile)).toBe(true)
      expect(existsSync(untrackedFile)).toBe(true)
      expect(existsSync(memoryFile)).toBe(true)
      // Once confirmed unlinked, nativeThreadId is cleared so future sweeps skip the already-reclaimed row.
      const updated = dbh.db
        .select()
        .from(agentSessionContextTable)
        .all()
        .find((row) => row.id === reclaimableCtx.id)
      expect(updated?.nativeThreadId).toBeNull()
    })
  })
})
