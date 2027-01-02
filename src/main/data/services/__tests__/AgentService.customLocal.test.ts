import '@data/services/AgentGlobalSkillService'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentProviderTable, localRuntimeTable } from '@data/db/schemas/agentProvider'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { createAgent } from '@main/ai/agents/createAgent'
import { usesLocalRuntimeDefaultAvatar } from '@shared/ai/localAgent'

describe('first-class local runtimes and unified local agents on migrated SQLite', () => {
  const database = setupTestDatabase()
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cherry-local-runtime-'))
    vi.mocked(application.getPath).mockReturnValue(directory)
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  async function seedSharedRuntimeAndAgents() {
    const runtime = agentService.createLocalRuntime({
      name: 'Codex',
      settings: {
        presetId: 'codex',
        enabled: true,
        nativeModel: 'gpt-5.4',
        args: [],
        env: {}
      }
    })
    const agent1 = await createAgent({
      type: 'local',
      name: 'Codex',
      model: null,
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    const agent2 = await createAgent({
      type: 'local',
      name: 'Codex Reviewer',
      model: null,
      instructions: 'Review carefully.',
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    const agent3 = await createAgent({
      type: 'local',
      name: 'Codex Docs',
      model: null,
      instructions: 'Write clear docs.',
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    return { runtime, agent1, agent2, agent3 }
  }

  it('shares one local_runtime and agent_provider row across equal agents and allows deleting any agent independently', async () => {
    const { runtime, agent1, agent2, agent3 } = await seedSharedRuntimeAndAgents()

    expect(new Set([agent1.id, agent2.id, agent3.id]).size).toBe(3)
    expect(database.db.select().from(localRuntimeTable).all()).toHaveLength(1)
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)

    for (const agent of [agent1, agent2, agent3]) {
      expect(agent.localRuntime?.runtimeId).toBe(runtime.id)
      expect(agent.localRuntime?.providerId).toBe(runtime.providerId)
      expect(agent.localRuntime?.nativeModel).toBe('gpt-5.4')
    }

    // Deleting the initially created agent leaves the runtime, credentials, and sibling agents untouched.
    agentService.deleteAgent(agent1.id)
    agentService.deleteAgent(agent1.id, { permanent: true })

    expect(agentProviderService.getRuntime(runtime.id)?.enabled).toBe(true)
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)
    expect(agentService.getAgent(agent2.id)?.localRuntime?.enabled).toBe(true)
    expect(agentService.getAgent(agent3.id)?.localRuntime?.enabled).toBe(true)
    const remainingIds = database.db
      .select({ id: agentTable.id })
      .from(agentTable)
      .all()
      .map((row) => row.id)
    expect(remainingIds).toEqual(expect.arrayContaining([agent2.id, agent3.id]))
    expect(remainingIds).not.toContain(agent1.id)
  })

  it('allows identical capabilities on every local agent while keeping local skills opt-in and rejecting generic models', async () => {
    const { agent1, agent2 } = await seedSharedRuntimeAndAgents()

    database.db
      .insert(agentGlobalSkillTable)
      .values({
        id: 'skill-1',
        name: 'Review Skill',
        description: 'Reviews diffs',
        folderName: 'review-skill',
        source: 'local',
        contentHash: 'hash-1',
        isEnabled: true
      })
      .run()
    database.db
      .insert(mcpServerTable)
      .values({
        id: 'mcp-1',
        name: 'GitHub',
        type: 'streamableHttp',
        baseUrl: 'https://example.com/mcp',
        isActive: true
      })
      .run()
    database.db
      .insert(knowledgeBaseTable)
      .values({
        id: 'kb-1',
        name: 'Docs',
        status: 'completed',
        chunkSize: 1000,
        chunkOverlap: 200,
        orderKey: 'a0'
      })
      .run()

    // Local agents default unselected skills to disabled.
    expect(agentGlobalSkillService.list({ agentId: agent1.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(false)
    expect(agentGlobalSkillService.list({ agentId: agent2.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(false)

    for (const target of [agent1, agent2]) {
      agentService.updateAgent(target.id, {
        instructions: 'Updated prompt.',
        mcps: ['mcp-1'],
        skillUpdates: [{ skillId: 'skill-1', isEnabled: true }],
        knowledgeBaseIds: ['kb-1'],
        disabledTools: ['mcp__gen-ui__render_ui'],
        configuration: { env_vars: { MY_VAR: '1' }, language: 'English' }
      })
      const updated = agentService.getAgent(target.id)
      expect(updated?.instructions).toBe('Updated prompt.')
      expect(updated?.mcps).toEqual(['mcp-1'])
      expect(agentGlobalSkillService.list({ agentId: target.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(true)
      expect(updated?.knowledgeBaseIds).toEqual(['kb-1'])
      expect(updated?.disabledTools).toEqual(['mcp__gen-ui__render_ui'])
      expect(updated?.configuration?.env_vars).toEqual({ MY_VAR: '1' })
      expect(updated?.configuration?.language).toBe('English')
      expect(() => agentService.updateAgent(target.id, { model: 'openai::gpt-4o' })).toThrow()
    }
  })

  function scheduleFor(agentId: string, name = 'Review') {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId, prompt: 'Review', timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
  }

  it('pauses bound schedules when disabling a runtime and rearms timers on re-enable without soft-deleting agents', async () => {
    const { runtime, agent1, agent2 } = await seedSharedRuntimeAndAgents()
    const schedule1Id = scheduleFor(agent1.id, 'Task 1')
    const schedule2Id = scheduleFor(agent2.id, 'Task 2')

    const armedTimers = new Set<string>([schedule1Id, schedule2Id])
    const syncedEvents: string[][] = []
    const sub = agentService.onAgentUpdated(({ taskScheduleIds }) => {
      if (!taskScheduleIds?.length) return
      syncedEvents.push([...taskScheduleIds])
      for (const id of taskScheduleIds) {
        if (jobScheduleService.getById(id)?.enabled) armedTimers.add(id)
        else armedTimers.delete(id)
      }
    })

    try {
      expect(jobScheduleService.getById(schedule1Id)?.enabled).toBe(true)
      expect(jobScheduleService.getById(schedule2Id)?.enabled).toBe(true)

      agentService.updateLocalRuntime(runtime.id, { settings: { enabled: false } })
      expect(agentService.getAgent(agent1.id)?.deletedAt).toBeUndefined()
      expect(agentService.getAgent(agent2.id)?.deletedAt).toBeUndefined()
      expect(agentService.getAgent(agent1.id)?.localRuntime?.enabled).toBe(false)
      expect(agentService.getAgent(agent2.id)?.localRuntime?.enabled).toBe(false)
      expect(jobScheduleService.getById(schedule1Id)?.enabled).toBe(false)
      expect(jobScheduleService.getById(schedule2Id)?.enabled).toBe(false)
      expect([...armedTimers]).toEqual([])
      expect(syncedEvents.flat().sort()).toEqual([schedule1Id, schedule2Id].sort())

      // Simulate restart while disabled: startup reconciliation keeps schedules disabled and timers empty.
      armedTimers.clear()
      syncedEvents.length = 0
      database.db.transaction((tx) => agentTaskService.reconcileOwnerStatesTx(tx, Date.now()))
      expect(jobScheduleService.getById(schedule1Id)?.enabled).toBe(false)
      expect(agentTaskService.getTaskOwnerStateTx(database.db, agent1.id)).toBe('disabled')

      // Re-enabling after restart must emit taskScheduleIds so AgentJobsService rearms both timers.
      agentService.updateLocalRuntime(runtime.id, { settings: { enabled: true } })
      expect(agentService.getAgent(agent1.id)?.localRuntime?.enabled).toBe(true)
      expect(agentService.getAgent(agent2.id)?.localRuntime?.enabled).toBe(true)
      expect(jobScheduleService.getById(schedule1Id)?.enabled).toBe(true)
      expect(jobScheduleService.getById(schedule2Id)?.enabled).toBe(true)
      expect([...armedTimers].sort()).toEqual([schedule1Id, schedule2Id].sort())
      expect(syncedEvents.flat().sort()).toEqual([schedule1Id, schedule2Id].sort())
    } finally {
      sub.dispose()
    }
  })

  it('hard-deletes unbound custom ACP runtimes, soft-deletes bound ones, and prunes once the last bound agent is permanently deleted', async () => {
    const unbound = agentService.createLocalRuntime({
      name: 'Unbound ACP',
      settings: { enabled: true, executableOverride: '/bin/echo', args: [], env: {} }
    })
    expect(agentService.deleteLocalRuntime(unbound.id)).toMatchObject({ deleted: true, softDeleted: false })
    expect(database.db.select().from(localRuntimeTable).all()).toHaveLength(0)
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(0)

    const bound = agentService.createLocalRuntime({
      name: 'Bound ACP',
      settings: { enabled: true, executableOverride: '/bin/echo', args: [], env: {} }
    })
    const agent = await createAgent({
      type: 'local',
      name: 'Bound ACP Agent',
      model: null,
      localRuntime: { runtimeId: bound.id, enabled: true }
    })

    // Deleting custom ACP with bound agent soft-deletes & disables the runtime without deleting the agent.
    expect(agentService.deleteLocalRuntime(bound.id)).toMatchObject({
      deleted: true,
      softDeleted: true,
      affectedAgentIds: [agent.id]
    })
    expect(agentProviderService.listRuntimes()).toHaveLength(0)
    expect(agentProviderService.getRuntime(bound.id, { includeDeleted: true })?.deletedAt).toBeDefined()
    expect(agentService.getAgent(agent.id)?.localRuntime?.enabled).toBe(false)

    // Permanently deleting the last bound agent automatically prunes the soft-deleted runtime and provider snapshot.
    agentService.deleteAgent(agent.id)
    agentService.deleteAgent(agent.id, { permanent: true })
    expect(database.db.select().from(localRuntimeTable).all()).toHaveLength(0)
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(0)
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('clears incompatible session local models across all bound agents when runtime launch settings rotate provider', async () => {
    const { runtime, agent1, agent2 } = await seedSharedRuntimeAndAgents()
    const s1 = agentSessionService.create({ name: 'S1', agentId: agent1.id, workspace: { type: 'system' } })
    const s2 = agentSessionService.create({ name: 'S2', agentId: agent2.id, workspace: { type: 'system' } })
    agentSessionService.updateLocalModel(s1.id, { kind: 'native', modelId: 'gpt-5.4' })
    agentSessionService.updateLocalModel(s2.id, { kind: 'native', modelId: 'gpt-5.4' })

    const updated = agentService.updateLocalRuntime(runtime.id, { settings: { args: ['--new-profile'] } })
    expect(updated.providerChanged).toBe(true)
    expect(updated.clearedLocalModelSessionIds.sort()).toEqual([s1.id, s2.id].sort())
    expect(agentSessionService.getLocalModelTx(database.db, s1.id)).toBeUndefined()
    expect(agentSessionService.getLocalModelTx(database.db, s2.id)).toBeUndefined()
  })

  it('rejects deleting preset runtimes and detects default vs customized local agent avatars', () => {
    const preset = agentService.createLocalRuntime({
      name: 'Antigravity',
      settings: { presetId: 'antigravity-acp', enabled: true, args: [], env: {} }
    })
    expect(() => agentService.deleteLocalRuntime(preset.id)).toThrow(/Preset runtimes cannot be deleted/i)

    expect(usesLocalRuntimeDefaultAvatar({ type: 'local', configuration: {} })).toBe(true)
    expect(usesLocalRuntimeDefaultAvatar({ type: 'local', configuration: { avatar: '🚀' } })).toBe(false)
    expect(usesLocalRuntimeDefaultAvatar({ type: 'local', avatarSrc: 'file:///a.png', configuration: {} })).toBe(false)
    expect(usesLocalRuntimeDefaultAvatar({ type: 'pi-durable', configuration: {} })).toBe(false)
  })
})
