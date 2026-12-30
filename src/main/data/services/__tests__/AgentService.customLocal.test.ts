import '@data/services/AgentGlobalSkillService'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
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

    // Base local singletons default-enable unselected local skills; custom local profiles do not.
    expect(agentGlobalSkillService.list({ agentId: base.id }).find((s) => s.id === 'skill-1')?.isEnabled).toBe(true)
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

  it('keeps profiles disabled after their last base is purged and rejects new bindings to the orphan provider', async () => {
    const { base, custom1, providerId } = await seedBaseAndCustomPair()
    agentService.deleteAgent(base.id)
    agentService.deleteAgent(base.id, { permanent: true })

    expect(agentService.getAgent(custom1.id)?.localRuntime).toMatchObject({ providerId, enabled: false })
    await expect(
      createAgent({
        type: 'local',
        name: 'No base',
        model: null,
        localRuntime: { providerId, presetId: 'codex', enabled: true },
        configuration: { local_profile: true }
      })
    ).rejects.toThrow(/selected local runtime is disabled/)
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
    agentService.deleteAgent(base.id, { permanent: true })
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
})
