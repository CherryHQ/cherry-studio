import '@data/services/AgentGlobalSkillService'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { createAgent } from '@main/ai/agents/createAgent'
import { isBaseLocalAgent, isCustomLocalAgent, resolveBaseLocalRuntimeAgent } from '@shared/ai/localAgent'

describe('custom local agents on migrated SQLite', () => {
  const database = setupTestDatabase()
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cherry-custom-local-'))
    vi.mocked(application.getPath).mockReturnValue(directory)
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  async function seedBaseAndCustomPair() {
    const base = await createAgent({
      type: 'local',
      name: 'Codex Base',
      model: null,
      localRuntime: {
        presetId: 'codex',
        enabled: true,
        nativeModel: 'gpt-5.4',
        browserControl: 'readonly',
        args: [],
        env: {}
      }
    })
    const providerId = base.localRuntime!.providerId
    const custom1 = await createAgent({
      type: 'local',
      name: 'Codex Reviewer',
      model: null,
      instructions: 'Review carefully.',
      localRuntime: { providerId, presetId: 'codex', enabled: true },
      configuration: { local_profile: true }
    })
    const custom2 = await createAgent({
      type: 'local',
      name: 'Codex Docs',
      model: null,
      instructions: 'Write clear docs.',
      localRuntime: { providerId, presetId: 'codex', enabled: true },
      configuration: { local_profile: true }
    })
    return { base, custom1, custom2, providerId }
  }

  it('shares one agent_provider row, inherits defaults, and preserves siblings on permanent delete', async () => {
    const { base, custom1, custom2, providerId } = await seedBaseAndCustomPair()

    expect(new Set([base.id, custom1.id, custom2.id]).size).toBe(3)
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)
    expect(custom1.localRuntime?.providerId).toBe(providerId)
    expect(custom2.localRuntime?.providerId).toBe(providerId)
    expect(custom1.localRuntime?.nativeModel).toBe('gpt-5.4')
    expect(custom1.localRuntime?.browserControl).toBe('readonly')
    expect(custom2.localRuntime?.nativeModel).toBe('gpt-5.4')
    expect(custom2.localRuntime?.browserControl).toBe('readonly')

    agentService.deleteAgent(custom1.id)
    agentService.deleteAgent(custom1.id, { permanent: true })

    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)
    const remainingIds = database.db
      .select({ id: agentTable.id })
      .from(agentTable)
      .all()
      .map((row) => row.id)
    expect(remainingIds).toContain(base.id)
    expect(remainingIds).toContain(custom2.id)
    expect(remainingIds).not.toContain(custom1.id)
  })

  it('allows prompt, MCP, skills, knowledge bases, disabledTools, env_vars, and language while rejecting forbidden fields', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()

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

    // D1: Both base local singletons and custom local profiles default unselected skills to disabled.
    expect(agentGlobalSkillService.list({ agentId: base.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(false)
    expect(agentGlobalSkillService.list({ agentId: custom1.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(false)

    agentService.updateAgent(base.id, { instructions: 'Base prompt.' })
    agentService.updateAgent(base.id, { mcps: ['mcp-1'] })
    agentService.updateAgent(base.id, { skillUpdates: [{ skillId: 'skill-1', isEnabled: true }] })

    agentService.updateAgent(custom1.id, { instructions: 'Updated prompt.' })
    agentService.updateAgent(custom1.id, { mcps: ['mcp-1'] })
    agentService.updateAgent(custom1.id, { skillUpdates: [{ skillId: 'skill-1', isEnabled: true }] })
    agentService.updateAgent(custom1.id, { knowledgeBaseIds: ['kb-1'] })
    agentService.updateAgent(custom1.id, { disabledTools: ['mcp__web-search__web_search'] })
    agentService.updateAgent(custom1.id, {
      configuration: { env_vars: { MY_VAR: '1' }, language: 'English' }
    })

    const updated = agentService.getAgent(custom1.id)
    expect(updated?.instructions).toBe('Updated prompt.')
    expect(updated?.mcps).toEqual(['mcp-1'])
    expect(agentGlobalSkillService.list({ agentId: custom1.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(true)
    expect(updated?.knowledgeBaseIds).toEqual(['kb-1'])
    expect(updated?.disabledTools).toEqual(['mcp__web-search__web_search'])
    expect(updated?.configuration?.env_vars).toEqual({ MY_VAR: '1' })
    expect(updated?.configuration?.language).toBe('English')

    expect(() => agentService.updateAgent(custom1.id, { model: 'openai::gpt-4o' })).toThrow()
    expect(() => agentService.updateAgent(custom1.id, { configuration: { local_profile: false } })).toThrow()
    expect(() => agentService.updateAgent(base.id, { configuration: { local_profile: true } })).toThrow()
    expect(() =>
      agentService.updateAgent(custom1.id, {
        localRuntime: { args: ['--unsafe'] }
      })
    ).toThrow(/cannot modify shared provider/)
  })

  it('cascades base provider rotation across custom siblings and prunes the old provider row', async () => {
    const { base, custom1, custom2, providerId } = await seedBaseAndCustomPair()

    // Customize custom1's model override so we verify per-agent binding fields survive provider rotation.
    agentService.updateAgent(custom1.id, {
      localRuntime: { nativeModel: 'o3' }
    })

    // A third custom profile created after custom1 overrode nativeModel still inherits from the active base binding.
    const custom3 = await createAgent({
      type: 'local',
      name: 'Codex Triage',
      model: null,
      localRuntime: { providerId, presetId: 'codex', enabled: true },
      configuration: { local_profile: true }
    })
    expect(custom3.localRuntime?.nativeModel).toBe('gpt-5.4')

    // Edit launch args on the base runtime -> rotates providerId and cascades to custom1/custom2/custom3.
    const rotatedBase = agentService.updateAgent(base.id, {
      localRuntime: { args: ['--full-auto'] }
    })
    const nextProviderId = rotatedBase?.localRuntime?.providerId
    expect(nextProviderId).toBeDefined()
    expect(nextProviderId).not.toBe(providerId)

    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)
    expect(agentService.getAgent(custom1.id)?.localRuntime).toMatchObject({
      providerId: nextProviderId,
      args: ['--full-auto'],
      nativeModel: 'o3'
    })
    expect(agentService.getAgent(custom2.id)?.localRuntime).toMatchObject({
      providerId: nextProviderId,
      args: ['--full-auto'],
      nativeModel: 'gpt-5.4'
    })
  })

  it('projects custom local profiles as disabled while the base runtime is disabled or archived', async () => {
    const { base, custom1, providerId } = await seedBaseAndCustomPair()

    // Disabling the base binding projects custom1 as disabled too.
    agentService.updateAgent(base.id, { localRuntime: { enabled: false } })
    expect(agentService.getAgent(custom1.id)?.localRuntime?.enabled).toBe(false)
    await expect(
      createAgent({
        type: 'local',
        name: 'Blocked While Disabled',
        model: null,
        localRuntime: { providerId, presetId: 'codex', enabled: true },
        configuration: { local_profile: true }
      })
    ).rejects.toThrow(/selected local runtime is disabled/)

    // Re-enable base, then archive base -> custom1 projects enabled: false and blocks new custom profiles.
    agentService.updateAgent(base.id, { localRuntime: { enabled: true } })
    expect(agentService.getAgent(custom1.id)?.localRuntime?.enabled).toBe(true)

    agentService.deleteAgent(base.id)
    expect(agentService.getAgent(custom1.id)?.localRuntime?.enabled).toBe(false)
    await expect(
      createAgent({
        type: 'local',
        name: 'Blocked While Archived',
        model: null,
        localRuntime: { providerId, presetId: 'codex', enabled: true },
        configuration: { local_profile: true }
      })
    ).rejects.toThrow(/selected local runtime is disabled/)

    // Restoring base restores custom1's effective enabled projection.
    agentService.restoreAgent(base.id)
    expect(agentService.getAgent(custom1.id)?.localRuntime?.enabled).toBe(true)
  })

  it('blocks manual permanent delete of a base runtime while active custom profiles exist (D3)', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()
    agentService.deleteAgent(base.id)

    expect(() => agentService.deleteAgent(base.id, { permanent: true })).toThrow(/active custom profiles still use it/i)
    expect(agentService.getAgent(custom1.id)?.id).toBe(custom1.id)
  })

  it('defaults global and builtin skills to disabled for both base and custom local agents (D1)', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()
    database.db
      .insert(agentGlobalSkillTable)
      .values([
        {
          id: 'builtin-skill',
          name: 'Builtin Helper',
          description: 'Builtin',
          folderName: 'builtin-helper',
          source: 'builtin',
          contentHash: 'h1',
          isEnabled: true
        },
        {
          id: 'user-skill',
          name: 'User Skill',
          description: 'User',
          folderName: 'user-skill',
          source: 'local',
          contentHash: 'h2',
          isEnabled: true
        }
      ])
      .run()

    expect(agentGlobalSkillService.list({ agentId: base.id }).every((skill) => skill.isEnabled === false)).toBe(true)
    expect(agentGlobalSkillService.list({ agentId: custom1.id }).every((skill) => skill.isEnabled === false)).toBe(true)

    agentService.updateAgent(base.id, { skillUpdates: [{ skillId: 'user-skill', isEnabled: true }] })
    const baseSkills = agentGlobalSkillService.list({ agentId: base.id })
    expect(baseSkills.find((s) => s.id === 'user-skill')?.isEnabled).toBe(true)
    expect(baseSkills.find((s) => s.id === 'builtin-skill')?.isEnabled).toBe(false)
  })

  it('emits sibling onAgentUpdated on base soft delete and restore (D3)', async () => {
    const { base, custom1, custom2 } = await seedBaseAndCustomPair()
    const events: Array<{ agentId: string; enabled?: boolean }> = []
    const sub = agentService.onAgentUpdated((event) => {
      events.push({ agentId: event.agentId, enabled: event.updates.localRuntime?.enabled })
    })
    try {
      agentService.deleteAgent(base.id)
      expect(events).toEqual(
        expect.arrayContaining([
          { agentId: custom1.id, enabled: false },
          { agentId: custom2.id, enabled: false }
        ])
      )
      events.length = 0
      agentService.restoreAgent(base.id)
      expect(events).toEqual(
        expect.arrayContaining([
          { agentId: custom1.id, enabled: true },
          { agentId: custom2.id, enabled: true }
        ])
      )
    } finally {
      sub.dispose()
    }
  })

  it('retains an active custom ACP profile while its base is expired, then purges both once expired (D3)', async () => {
    const customAcpBase = await createAgent({
      type: 'local',
      name: 'My Custom ACP',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: 'my-acp-cli',
        args: ['--acp'],
        env: {}
      }
    })
    const customProfile = await createAgent({
      type: 'local',
      name: 'Custom ACP Profile',
      model: null,
      instructions: 'Be concise.',
      localRuntime: { providerId: customAcpBase.localRuntime!.providerId, enabled: true },
      configuration: { local_profile: true }
    })

    agentService.deleteAgent(customAcpBase.id)
    const retained = application
      .get('DbService')
      .withWriteTx((tx) => agentService.purgeExpiredTx(tx, Date.now() + 60_000, 50))

    expect(retained.purgedIds).toEqual([])
    expect(agentService.getLifecycleState(customAcpBase.id)).toBe('trashed')
    expect(agentService.getAgent(customProfile.id)).not.toBeNull()

    agentService.deleteAgent(customProfile.id)
    const impact = application
      .get('DbService')
      .withWriteTx((tx) => agentService.purgeExpiredTx(tx, Date.now() + 60_000, 50))

    expect(impact.purgedIds).toEqual(expect.arrayContaining([customAcpBase.id, customProfile.id]))
    expect(agentService.getAgent(customAcpBase.id)).toBeNull()
    expect(agentService.getAgent(customProfile.id)).toBeNull()
    expect(
      database.db
        .select({ id: agentTable.id })
        .from(agentTable)
        .all()
        .map((r) => r.id)
    ).not.toContain(customProfile.id)
  })

  it('retains an unarchived custom ACP profile and its memory when scheduled retention purges the archived base', async () => {
    const customAcpBase = await createAgent({
      type: 'local',
      name: 'My Custom ACP',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: 'my-acp-cli',
        args: ['--acp'],
        env: {}
      }
    })
    const customProfile = await createAgent({
      type: 'local',
      name: 'Custom ACP Profile',
      model: null,
      instructions: 'Keep my instructions.',
      localRuntime: { providerId: customAcpBase.localRuntime!.providerId, enabled: true },
      configuration: { local_profile: true }
    })
    const memoryFile = path.join(directory, customProfile.id, 'memory', 'FACT.md')
    await mkdir(path.dirname(memoryFile), { recursive: true })
    await writeFile(memoryFile, 'independent profile memory')

    agentService.deleteAgent(customAcpBase.id)
    expect(agentService.getAgent(customProfile.id)?.deletedAt ?? null).toBeNull()

    MockApplicationUtils.setService('AiStreamManager', { pauseRuntimeTurn: vi.fn() })
    MockApplicationUtils.setService('ChannelManager', { reconcileAgent: vi.fn() })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getSessionBusyState: () => ({ busy: false }),
      cancelSessionForks: async () => {},
      closeSession: async () => {},
      closeSessionForArchive: async () => {},
      recoverSessionForks: async () => {}
    })
    try {
      const lifecycle = new AgentLifecycleService()
      const result = await lifecycle.purgeExpiredAgents(Date.now() + 60_000, 50, {
        cascadeCustomAcpOrphans: true
      })

      expect(result.purgedIds).toEqual([])
      expect(agentService.getAgent(customProfile.id)).not.toBeNull()
      expect(agentService.getLifecycleState(customAcpBase.id)).toBe('trashed')
      expect(await readFile(memoryFile, 'utf8')).toBe('independent profile memory')

      // Once the profile is archived and expired too, the next retention run removes both.
      agentService.deleteAgent(customProfile.id)
      const cleanup = await lifecycle.purgeExpiredAgents(Date.now() + 60_000, 50, {
        cascadeCustomAcpOrphans: true
      })
      expect(cleanup.purgedIds).toEqual(expect.arrayContaining([customAcpBase.id, customProfile.id]))
      expect(agentService.getLifecycleState(customProfile.id)).toBe('missing')
      expect(agentService.getLifecycleState(customAcpBase.id)).toBe('missing')
    } finally {
      MockApplicationUtils.clearService('AiStreamManager')
      MockApplicationUtils.clearService('ChannelManager')
      MockApplicationUtils.clearService('AgentSessionRuntimeService')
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

  it('keeps schedules paused across startup reconciliation until the base is enabled again', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()
    const taskId = scheduleFor(custom1.id)
    agentService.updateAgent(base.id, { localRuntime: { enabled: false } })
    expect(jobScheduleService.getById(taskId)?.enabled).toBe(false)

    database.db.transaction((tx) => agentTaskService.reconcileOwnerStatesTx(tx, Date.now()))
    expect(jobScheduleService.getById(taskId)?.enabled).toBe(false)
    expect(agentTaskService.getTaskOwnerStateTx(database.db, custom1.id)).toBe('disabled')

    agentService.updateAgent(base.id, { localRuntime: { enabled: true } })
    expect(jobScheduleService.getById(taskId)?.enabled).toBe(true)
  })

  it('resumes only automatically paused schedules when the same base is re-created', async () => {
    const { base, custom1, providerId } = await seedBaseAndCustomPair()
    const auto = scheduleFor(custom1.id)
    const paused = scheduleFor(custom1.id, 'Paused')
    jobScheduleService.update(paused, { enabled: false })
    agentService.deleteAgent(base.id)
    application.get('DbService').withWriteTx((tx) => agentService.purgeExpiredTx(tx, Date.now() + 60_000, 50))
    expect(jobScheduleService.getById(auto)?.enabled).toBe(false)

    await createAgent({
      type: 'local',
      name: 'Codex Base',
      model: null,
      localRuntime: {
        presetId: 'codex',
        enabled: true,
        nativeModel: 'gpt-5.4',
        browserControl: 'readonly',
        args: [],
        env: {}
      }
    })
    expect(agentService.getAgent(custom1.id)?.localRuntime).toMatchObject({ providerId, enabled: true })
    expect(jobScheduleService.getById(auto)?.enabled).toBe(true)
    expect(jobScheduleService.getById(paused)?.enabled).toBe(false)
  })

  it('does not restart archived profile schedules when the base is re-enabled', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()
    const taskId = scheduleFor(custom1.id)
    agentService.updateAgent(base.id, { localRuntime: { enabled: false } })
    agentService.deleteAgent(custom1.id)
    agentService.updateAgent(base.id, { localRuntime: { enabled: true } })
    expect(jobScheduleService.getById(taskId)?.enabled).toBe(false)
  })

  it('evaluates partial projections safely without requiring full AgentEntity fields', async () => {
    const { base, custom1 } = await seedBaseAndCustomPair()

    const partialBase = { id: base.id, type: 'local' as const, configuration: base.configuration }
    const partialCustom = { id: custom1.id, type: 'local' as const, configuration: custom1.configuration }

    expect(isBaseLocalAgent(partialBase)).toBe(true)
    expect(isCustomLocalAgent(partialBase)).toBe(false)
    expect(isBaseLocalAgent(partialCustom)).toBe(false)
    expect(isCustomLocalAgent(partialCustom)).toBe(true)
    expect(resolveBaseLocalRuntimeAgent([base, custom1], custom1.localRuntime)?.id).toBe(base.id)
  })

  it('cascades deleteAgentStateTx orphan cleanup for custom ACP bases with full side effects (F3)', async () => {
    const customAcpBase = await createAgent({
      type: 'local',
      name: 'My Custom ACP',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: 'my-acp-cli',
        args: ['--acp'],
        env: {}
      }
    })
    const customProfile = await createAgent({
      type: 'local',
      name: 'Custom ACP Profile',
      model: null,
      instructions: 'Be concise.',
      localRuntime: { providerId: customAcpBase.localRuntime!.providerId, enabled: true },
      configuration: { local_profile: true }
    })
    const orphanTaskId = scheduleFor(customProfile.id, 'Orphan task')
    const orphanSession = agentSessionService.create({
      agentId: customProfile.id,
      name: 'Orphan session',
      workspace: { type: 'system' }
    })

    agentService.deleteAgent(customAcpBase.id)
    const impact = application.get('DbService').withWriteTx((tx) =>
      agentService.deleteAgentStateTx(tx, customAcpBase.id, {
        permanent: true,
        deleteSessions: false,
        targetState: 'trashed',
        cascadeCustomAcpOrphans: true
      })
    )

    expect(impact.deleted).toBe(true)
    expect(impact.cascadedPurgedIds).toEqual([customProfile.id])
    expect(impact.retainedSessionIds).toContain(orphanSession.id)
    expect(impact.taskScheduleIds).toContain(orphanTaskId)
    expect(agentTaskService.getTaskOwnerStateTx(database.db, customProfile.id)).toBe('not-found')
    expect(jobScheduleService.getById(orphanTaskId)).toBeNull()
    expect(agentService.getAgent(customProfile.id)).toBeNull()
  })

  it('migrates surviving custom profiles when recreating a purged preset Base with changed launch settings (F5)', async () => {
    const { base, custom1, providerId: oldProviderId } = await seedBaseAndCustomPair()

    agentService.deleteAgent(base.id)
    application.get('DbService').withWriteTx((tx) =>
      agentService.deleteAgentStateTx(tx, base.id, {
        permanent: true,
        deleteSessions: true,
        targetState: 'trashed',
        cascadeCustomAcpOrphans: true
      })
    )
    expect(agentService.getAgent(custom1.id)?.localRuntime?.enabled).toBe(false)

    const recreated = await createAgent({
      type: 'local',
      name: 'Codex Base Recreated',
      model: null,
      localRuntime: {
        presetId: 'codex',
        enabled: true,
        args: ['--new-flag'],
        env: {}
      }
    })
    const newProviderId = recreated.localRuntime!.providerId
    expect(newProviderId).not.toBe(oldProviderId)
    expect(agentService.getAgent(custom1.id)?.localRuntime).toMatchObject({
      providerId: newProviderId,
      enabled: true
    })
  })

  it('emits each sibling own enabled state instead of Base updates on update/restore (F20)', async () => {
    const { base, custom1, custom2 } = await seedBaseAndCustomPair()
    agentService.updateAgent(custom2.id, { localRuntime: { enabled: false } })

    const events: Array<{ agentId: string; updates: { localRuntime?: unknown } }> = []
    const sub = agentService.onAgentUpdated((event) => {
      events.push({ agentId: event.agentId, updates: event.updates })
    })
    try {
      agentService.updateAgent(base.id, { localRuntime: { enabled: false, browserControl: 'readonly' } })
      events.length = 0
      agentService.updateAgent(base.id, { localRuntime: { enabled: true, browserControl: 'inherit' } })

      const event1 = events.find((e) => e.agentId === custom1.id)
      const event2 = events.find((e) => e.agentId === custom2.id)
      expect(event1?.updates.localRuntime).toEqual({ enabled: true })
      expect(event2?.updates.localRuntime).toEqual({ enabled: false })
    } finally {
      sub.dispose()
    }
  })

  it('protects archived custom ACP profiles during manual permanent delete and skips protected bases for Empty Archive', async () => {
    const base = await createAgent({
      type: 'local',
      name: 'Custom ACP Base',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: '/usr/local/bin/my-acp',
        args: ['--acp'],
        env: {}
      }
    })
    const profile = await createAgent({
      type: 'local',
      name: 'Custom ACP Profile',
      model: null,
      configuration: { local_profile: true },
      localRuntime: {
        providerId: base.localRuntime!.providerId,
        enabled: true,
        args: [],
        env: {}
      }
    })

    // Archive base while profile stays active -> Empty Archive must skip base & keep profile active.
    agentService.deleteAgent(base.id)
    expect(agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 50, { skipProtectedBases: true })).not.toContain(
      base.id
    )
    expect(agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 50)).not.toContain(base.id)
    expect(
      agentService.listCascadeAgentIdsForDeletion(base.id, { permanent: true, cascadeCustomAcpOrphans: false })
    ).toEqual([base.id])
    expect(
      agentService.listCascadeAgentIdsForDeletion(base.id, { permanent: true, cascadeCustomAcpOrphans: true }).sort()
    ).toEqual([base.id, profile.id].sort())

    // Archive profile too -> manual permanent delete of custom ACP base is still blocked; profile sorts before base.
    agentService.deleteAgent(profile.id)
    const orderedIds = agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 50)
    expect(orderedIds.indexOf(profile.id)).toBeLessThan(orderedIds.indexOf(base.id))
    const emptyArchiveIds = agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 50, { skipProtectedBases: true })
    expect(emptyArchiveIds.indexOf(profile.id)).toBeLessThan(emptyArchiveIds.indexOf(base.id))
    expect(emptyArchiveIds).toContain(base.id)
    // With a small batch limit that fits only the profile, the base waits until the profile is purged.
    expect(agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 1, { skipProtectedBases: true })).toEqual([
      profile.id
    ])
    // Restoring base to add an active sibling profile protects the archived custom ACP base again.
    agentService.restoreAgent(base.id)
    const activeSibling = await createAgent({
      type: 'local',
      name: 'Active Sibling Profile',
      model: null,
      configuration: { local_profile: true },
      localRuntime: {
        providerId: base.localRuntime!.providerId,
        enabled: true,
        args: [],
        env: {}
      }
    })
    agentService.deleteAgent(base.id)
    expect(agentService.listExpiredTrashIds(Number.MAX_SAFE_INTEGER, 50, { skipProtectedBases: true })).not.toContain(
      base.id
    )
    agentService.deleteAgent(activeSibling.id)
    expect(() =>
      application.get('DbService').withWriteTx((tx) =>
        agentService.deleteAgentStateTx(tx, base.id, {
          permanent: true,
          deleteSessions: true,
          targetState: 'trashed'
        })
      )
    ).toThrow(/archived profiles/i)
  })

  it('aggregates sibling background-session purgedSessionIds and workspace paths during cascading purge', async () => {
    const base = await createAgent({
      type: 'local',
      name: 'Custom ACP Base Purge',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: '/usr/local/bin/my-acp-2',
        args: ['--acp'],
        env: {}
      }
    })
    const profile = await createAgent({
      type: 'local',
      name: 'Custom ACP Profile Purge',
      model: null,
      configuration: { local_profile: true },
      localRuntime: {
        providerId: base.localRuntime!.providerId,
        enabled: true,
        args: [],
        env: {}
      }
    })
    const bgSession = agentSessionService.create(
      { agentId: profile.id, name: 'Task Run', workspace: { type: 'system' } },
      'background'
    )
    agentService.deleteAgent(base.id)

    const impact = application.get('DbService').withWriteTx((tx) =>
      agentService.deleteAgentStateTx(tx, base.id, {
        permanent: true,
        deleteSessions: false,
        targetState: 'trashed',
        cascadeCustomAcpOrphans: true
      })
    )
    expect(impact.cascadedPurgedIds).toEqual([profile.id])
    expect(impact.purgedSessionIds).toContain(bgSession.id)
    expect(impact.purgedSystemWorkspacePaths.length).toBeGreaterThanOrEqual(1)
  })

  it('does not inherit custom profile nativeModel or browserControl when recreating a deleted preset Base', async () => {
    const { base, custom1, providerId } = await seedBaseAndCustomPair()
    agentService.updateAgent(custom1.id, {
      localRuntime: { nativeModel: 'gpt-5.4', browserControl: 'disabled' }
    })

    agentService.deleteAgent(base.id)
    application.get('DbService').withWriteTx((tx) =>
      agentService.deleteAgentStateTx(tx, base.id, {
        permanent: true,
        deleteSessions: true,
        targetState: 'trashed',
        cascadeCustomAcpOrphans: true
      })
    )

    const recreated = await createAgent({
      type: 'local',
      name: 'Codex Base Fresh',
      model: null,
      localRuntime: {
        presetId: 'codex',
        enabled: true,
        args: [],
        env: {}
      }
    })
    expect(recreated.localRuntime?.providerId).toBe(providerId)
    expect(recreated.localRuntime?.nativeModel).toBeUndefined()
    expect(recreated.localRuntime?.browserControl).toBeUndefined()
  })
})
