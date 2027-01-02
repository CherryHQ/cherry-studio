import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { ClaudeForkCheckpointSchema } from '@main/ai/runtime/claudeCode/forkCheckpoint'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { AgentSessionForkOperations } from '../AgentSessionForkOperations'

const configDir = '/test/claude'

function claudeCheckpoint(nativeId: string) {
  return {
    runtime: 'claude-code',
    runtimeSessionId: nativeId,
    messageUuid: randomUUID(),
    configDir
  }
}

describe('fork stale reset multi-context', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let sessionId: string
  let previous: ReturnType<typeof runtimeDriverRegistry.getAgentSessionDriver>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'fork-stale-multi-'))
    const original = application.getPath.bind(application)
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.agents.forks') return path.join(directory, 'forks', filename ?? '')
      return original(key, filename)
    })
    const agentId = randomUUID()
    const workspaceId = randomUUID()
    sessionId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Claude', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, type: 'user', name: 'Work', path: directory, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Source', orderKey: 'a0' })
      .run()
    previous = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
    runtimeDriverRegistry.register({
      type: 'claude-code',
      isForkCheckpoint: (value) => ClaudeForkCheckpointSchema.safeParse(value).success,
      validateSession() {},
      async connect() {
        throw new Error('Fork test must not connect')
      },
      async fork(input) {
        const resumeToken = randomUUID()
        return {
          resumeToken,
          checkpoints: input.checkpoints.map((checkpoint) => ({ ...checkpoint, runtimeSessionId: resumeToken })),
          publish: []
        }
      }
    })
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    if (previous) runtimeDriverRegistry.register(previous)
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  async function seedStaleResetSession() {
    // Healthy root context + first answer (group A).
    const rootCtx = prepareClaudeBranch(sessionId, configDir)
    const nativeRoot = rootCtx.nativeThreadId!
    const parent = messages.saveMessage({
      sessionId,
      nativeContextId: rootCtx.id,
      runtimeAnchor: { checkpoint: claudeCheckpoint(nativeRoot) },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'old answer' }] } }
    })

    // `/clear` rotates to a newer native (group B, soon stale).
    const descendant = messages.saveMessage({
      sessionId,
      parentId: parent.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'q' }] } }
    })
    const clearedNative = randomUUID()
    const clearedCtx = prepareClaudeBranch(sessionId, configDir, clearedNative, descendant.id)
    const staleChild = messages.saveMessage({
      sessionId,
      parentId: descendant.id,
      nativeContextId: clearedCtx.id,
      runtimeAnchor: { checkpoint: claudeCheckpoint(clearedNative) },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'new answer' }] } }
    })

    // Only the newer archive goes missing: stale recovery reconnects fresh.
    messages.clearRuntimeResumeTokens(sessionId, clearedNative)
    messages.markStaleResumeResetBoundary(sessionId, staleChild.id)
    const reconnected = prepareClaudeBranch(sessionId, configDir, undefined, staleChild.id)
    const recoveredNative = reconnected.nativeThreadId!

    // Two replies complete on the recovered native.
    const user3 = messages.saveMessage({
      sessionId,
      parentId: staleChild.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'follow-up 1' }] } }
    })
    messages.saveMessage({
      sessionId,
      parentId: user3.id,
      nativeContextId: reconnected.id,
      runtimeAnchor: { checkpoint: claudeCheckpoint(recoveredNative) },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'recovered 1' }] } }
    })
    const user4 = messages.saveMessage({
      sessionId,
      parentId: getAgentSessionHead(dbh.db, sessionId)!,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'follow-up 2' }] } }
    })
    const selected = messages.saveMessage({
      sessionId,
      parentId: user4.id,
      nativeContextId: reconnected.id,
      runtimeAnchor: { checkpoint: claudeCheckpoint(recoveredNative) },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'recovered 2' }] } }
    })

    return { staleChild, selected }
  }

  it('skips stale-cleared rows so the recovered child forks with two contexts', async () => {
    const { selected } = await seedStaleResetSession()

    const childId = await new AgentSessionForkOperations().fork(sessionId, selected.id)

    const childContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, childId))
      .all()
    expect(childContexts).toHaveLength(2)

    const childRows = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.sessionId, childId))
      .all()
    const resetCopyId = childRows.find((row) => (row.data as { staleResumeReset?: unknown }).staleResumeReset)?.id
    expect(resetCopyId).toBeTruthy()

    // Child first send reuses its forked native instead of throwing.
    const childHead = getAgentSessionHead(dbh.db, childId)!
    const childBranch = contexts.resolveBranchContextTx(dbh.db, childId, childHead).branchContext?.row
    expect(childBranch).toBeTruthy()
    expect(() => prepareClaudeBranch(childId, configDir, childBranch!.nativeThreadId!, childHead)).not.toThrow()
    expect(prepareClaudeBranch(childId, configDir, childBranch!.nativeThreadId!, childHead).id).toBe(childBranch!.id)
  })

  it('rebuilds the whole child when the selected reply itself was stale-cleared', async () => {
    const { staleChild } = await seedStaleResetSession()

    const childId = await new AgentSessionForkOperations().fork(sessionId, staleChild.id)

    const childContexts = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, childId))
      .all()
    expect(childContexts).toHaveLength(0)

    const childRows = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.sessionId, childId))
      .all()
    expect(childRows.find((row) => (row.data as { staleResumeReset?: unknown }).staleResumeReset)).toBeTruthy()
    expect(childRows.every((row) => row.contextId === null)).toBe(true)
  })
})
