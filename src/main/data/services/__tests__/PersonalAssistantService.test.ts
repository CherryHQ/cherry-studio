import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { createBuiltinAssistantSession } from '@main/ai/agents/createBuiltinAssistantSession'
import { ErrorCode } from '@shared/data/api/errors'

import {
  coordinatorModelKey,
  getCoordinatorModelTx,
  initializeCoordinatorModel,
  resolveSessionModel
} from '../coordinatorModel'
import { personalAssistantService } from '../PersonalAssistantService'

const bindingsSql = 'SELECT agent_id, main_session_id FROM personal_assistant WHERE scope = ?'

describe('Personal Assistant global identity', () => {
  const dbh = setupTestDatabase({ wal: true })

  const getPath = vi.mocked(application.getPath)
  const originalGetPath = getPath.getMockImplementation()!

  beforeEach(() => {
    getPath.mockImplementation((key, filename) =>
      key === 'feature.agents.builtin' ? resolve('resources/builtin-agents') : originalGetPath(key, filename)
    )
  })

  afterEach(() => {
    getPath.mockImplementation(originalGetPath)
    MockMainPreferenceServiceUtils.resetMocks()
  })

  it('converges simultaneous opens without adopting an unrelated coordinator', async () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'project-coordinator',
        type: 'pi-durable',
        name: 'Unrelated coordinator',
        instructions: '',
        configuration: { builtin_role: 'personal-assistant' },
        orderKey: 'a0'
      })
      .run()
    const ordinaryA = createBuiltinAssistantSession()
    const ordinaryB = createBuiltinAssistantSession()

    const open = () => Promise.resolve().then(() => personalAssistantService.ensureGlobal())
    const [first, second] = await Promise.all([open(), open()])

    expect(first.agentId).not.toBe('project-coordinator')
    expect(second).toEqual(first)
    expect(() => dbh.sqlite.prepare("INSERT INTO personal_assistant (scope) VALUES ('global')").run()).toThrow(
      expect.objectContaining({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
    )
    expect(agentService.getAgent(first.agentId)).toMatchObject({
      type: 'pi-durable',
      configuration: { builtin_role: 'personal-assistant', permission_mode: 'auto' }
    })
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(3)
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map(({ id }) => id)
        .sort()
    ).toEqual([ordinaryA.id, ordinaryB.id, first.mainSessionId].sort())
    expect(ordinaryA.id).not.toBe(ordinaryB.id)
    expect(personalAssistantService.getPurpose(ordinaryA.id)).toBe('ordinary')
    expect(personalAssistantService.getPurpose(first.mainSessionId)).toBe('coordinator')
  })

  const modelId = 'anthropic::claude-sonnet'

  function seedModel() {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'Anthropic', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
  }

  function enableProject(name: string) {
    const workspaceId = agentWorkspaceService.findOrCreateByPath(resolve('test', name)).id
    personalAssistantService.enableProject({ workspaceId })
    return workspaceId
  }

  it('defaults new project coordinators to Auto and preserves a saved coordinator permission mode', () => {
    const global = personalAssistantService.ensureGlobal()
    const workspaceId = enableProject('permission')
    const firstProject = personalAssistantService.ensureProjectCoordinator(workspaceId)
    expect(agentService.getAgent(firstProject.agentId)?.configuration?.permission_mode).toBe('auto')

    for (const binding of [global, firstProject]) {
      const agent = agentService.getAgent(binding.agentId)!
      dbh.db
        .update(agentTable)
        .set({ configuration: { ...agent.configuration, permission_mode: 'default' } })
        .where(eq(agentTable.id, binding.agentId))
        .run()
    }
    expect(personalAssistantService.ensureGlobal()).toEqual(global)
    expect(personalAssistantService.ensureProjectCoordinator(workspaceId)).toEqual(firstProject)
    for (const binding of [global, firstProject]) {
      expect(agentService.getAgent(binding.agentId)?.configuration?.permission_mode).toBe('default')
    }
  })

  it('keeps the chat default available until the first project is bound', async () => {
    seedModel()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', modelId)
    enableProject('unbound')
    await initializeCoordinatorModel()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', null)
    expect(getCoordinatorModelTx(dbh.db)).toBe(modelId)
  })

  it('never adopts an invalid project binding or replaces it with the chat default', async () => {
    seedModel()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', modelId)
    const { mainSessionId } = personalAssistantService.ensureProjectCoordinator(enableProject('broken'))
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, mainSessionId)).run()
    await initializeCoordinatorModel()
    expect(getCoordinatorModelTx(dbh.db)).toBeNull()
  })

  it('uses only verified bindings when reconciling conflicting project settings', async () => {
    seedModel()
    const broken = personalAssistantService.ensureProjectCoordinator(enableProject('broken'))
    const valid = personalAssistantService.ensureProjectCoordinator(enableProject('valid'))
    dbh.db.update(agentTable).set({ model: modelId }).where(eq(agentTable.id, valid.agentId)).run()
    expect(getCoordinatorModelTx(dbh.db)).toBeNull()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, broken.mainSessionId))
      .run()
    await initializeCoordinatorModel()
    expect(getCoordinatorModelTx(dbh.db)).toBe(modelId)
  })

  it.each(['global', 'project'])('validates a legacy %s selection on background turns before first open', (scope) => {
    seedModel()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', modelId)
    const binding =
      scope === 'global'
        ? personalAssistantService.ensureGlobal()
        : personalAssistantService.ensureProjectCoordinator(enableProject('legacy'))
    const agent = agentService.getAgent(binding.agentId)!
    expect(resolveSessionModel(binding.mainSessionId, agent)).toBe(modelId)
    dbh.db.update(userProviderTable).set({ isEnabled: false }).run()
    expect(resolveSessionModel(binding.mainSessionId, agent)).toBeNull()
  })

  it('adopts the legacy global model only once and rejects model changes through the ordinary agent endpoint', async () => {
    const initial = personalAssistantService.ensureGlobal()
    seedModel()
    expect(() => agentService.updateAgent(initial.agentId, { model: modelId })).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )

    expect(agentService.getAgent(initial.agentId)?.model).not.toBe(modelId)
    dbh.db.update(agentTable).set({ model: modelId }).where(eq(agentTable.id, initial.agentId)).run()
    await initializeCoordinatorModel()
    expect(getCoordinatorModelTx(dbh.db)).toBe(modelId)
    dbh.db.update(userProviderTable).set({ isEnabled: false }).run()
    expect(getCoordinatorModelTx(dbh.db)).toBeNull()
    dbh.db.update(userProviderTable).set({ isEnabled: true }).run()
    MockMainPreferenceServiceUtils.setPreferenceValue(coordinatorModelKey, '')
    await initializeCoordinatorModel()
    expect(getCoordinatorModelTx(dbh.db)).toBeNull()
    expect(personalAssistantService.ensureGlobal()).toEqual(initial)
  })

  it('keeps the coordinator out of ordinary Agent selection and session creation', () => {
    const binding = personalAssistantService.ensureGlobal()
    const ordinary = createBuiltinAssistantSession()

    expect(agentService.listAgents().agents.map((agent) => agent.id)).toEqual([ordinary.agentId])
    expect(() =>
      agentSessionService.create({
        agentId: binding.agentId,
        name: '',
        workspace: { type: 'system' }
      })
    ).toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
    expect(() =>
      agentSessionService.reuseOrCreatePlaceholderWithImpact({
        agentId: binding.agentId,
        workspace: { type: 'system' }
      })
    ).toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
    expect(personalAssistantService.ensureGlobal()).toEqual(binding)
  })

  it.each(['agent', 'session'] as const)('keeps the scope and fails closed when the bound %s is archived', (target) => {
    const binding = personalAssistantService.ensureGlobal()
    if (target === 'agent') {
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, binding.agentId)).run()
    } else {
      dbh.db
        .update(agentSessionTable)
        .set({ deletedAt: Date.now() })
        .where(eq(agentSessionTable.id, binding.mainSessionId))
        .run()
    }
    expect(() => personalAssistantService.ensureGlobal()).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
    expect(dbh.sqlite.prepare(bindingsSql).get('global')).toEqual({
      agent_id: binding.agentId,
      main_session_id: binding.mainSessionId
    })
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(1)
  })

  it('preserves a binding to a removed main session and refuses to replace it', () => {
    const { agentId, mainSessionId } = personalAssistantService.ensureGlobal()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, mainSessionId)).run()

    expect(() => personalAssistantService.getPurpose(mainSessionId)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
    expect(() => personalAssistantService.ensureGlobal()).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
    expect(dbh.sqlite.prepare(bindingsSql).get('global')).toEqual({ agent_id: agentId, main_session_id: null })
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(1)
  })

  it('refuses to promote an ordinary session when a binding points to it', () => {
    const { agentId } = personalAssistantService.ensureGlobal()
    const ordinary = createBuiltinAssistantSession()
    dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, ordinary.id)).run()
    dbh.sqlite.prepare('UPDATE personal_assistant SET main_session_id = ? WHERE scope = ?').run(ordinary.id, 'global')

    expect(() => personalAssistantService.ensureGlobal()).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
    expect(personalAssistantService.getPurpose(ordinary.id)).toBe('ordinary')
    expect(dbh.sqlite.prepare(bindingsSql).get('global')).toEqual({ agent_id: agentId, main_session_id: ordinary.id })
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(2)
  })

  it('rolls back the agent, session and workspace if saving the binding fails', () => {
    dbh.sqlite.exec(`
      CREATE TEMP TRIGGER fail_global_binding
      BEFORE INSERT ON personal_assistant
      BEGIN SELECT RAISE(ABORT, 'global binding write failed'); END;
    `)
    try {
      expect(() => personalAssistantService.ensureGlobal()).toThrow()
      expect(dbh.sqlite.prepare(bindingsSql).get('global')).toBeUndefined()
      expect(dbh.db.select().from(agentTable).all()).toHaveLength(0)
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(0)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_global_binding')
    }
    expect(personalAssistantService.getPurpose(personalAssistantService.ensureGlobal().mainSessionId)).toBe(
      'coordinator'
    )
  })
})

describe('migration of existing sessions', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0067_personal_assistant_identity' })

  it('preserves existing session IDs and completion markers without adopting sessions', () => {
    dbh.sqlite
      .prepare(
        "INSERT INTO agent_workspace (id, name, type, path, order_key, created_at, updated_at) VALUES ('docs', 'Docs', 'user', '/tmp/docs', 'a0', 1, 1)"
      )
      .run()
    dbh.sqlite
      .prepare(
        "INSERT INTO agent_session (id, workspace_id, name, order_key, last_activity_at, completed_at, created_at, updated_at) VALUES ('existing', 'docs', 'Existing', 'a0', 1, 2, 1, 2)"
      )
      .run()

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(personalAssistantService.getPurpose('existing')).toBe('ordinary')
    expect(dbh.db.select().from(agentSessionTable).all()).toMatchObject([
      { id: 'existing', name: 'Existing', workspaceId: 'docs', completedAt: 2 }
    ])
  })
})
