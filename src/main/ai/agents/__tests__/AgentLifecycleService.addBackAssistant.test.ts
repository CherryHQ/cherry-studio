import '@data/services/AgentSessionMessageService'
import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import type { AgentConfiguration } from '@shared/data/types/agent'

const { notifyDataApiDataChange } = vi.hoisted(() => ({ notifyDataApiDataChange: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange }))
vi.mock('../runAgentTask', () => ({ runAgentTask: vi.fn(async () => ({})) }))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: {
      isWriteQuiesced: false,
      withDispatchLock: (_id: string, operation: () => Promise<unknown>) => operation(),
      hasUnsettledTopicWork: () => false,
      abortAndDrain: async () => {},
      pauseRuntimeTurn: () => {}
    },
    AgentSessionRuntimeService: {
      getSessionBusyState: () => ({ busy: false as const }),
      isSessionBusy: () => false,
      isSessionBusyForArchive: () => false,
      cancelSessionForks: async () => {},
      recoverSessionForks: async () => {},
      closeSession: async () => {},
      closeSessionForArchive: async () => {}
    },
    AgentSessionDeliveryService: {
      pause: () => ({ dispose: () => {} }),
      drainSessionQueues: async () => {},
      kick: () => {}
    },
    AgentWorkspaceStorageService: {
      restoreWorkspaces: async (_workspaces: unknown[], activate: () => unknown) => activate()
    },
    ChannelManager: { reconcileAgent: () => {} },
    RuntimeActivityService: { begin: () => ({ dispose: () => {} }) }
  } as unknown as Parameters<typeof mockApplicationFactory>[0])
})

import { agentArchiveWorkspaceJobHandler } from '../agentArchiveWorkspaceJobHandler'
import { AgentJobsService } from '../AgentJobsService'
import { AgentLifecycleService } from '../AgentLifecycleService'

const MODEL_ID = 'anthropic::claude-sonnet'

describe('AgentLifecycleService.addBackAssistant', () => {
  const dbh = setupTestDatabase()
  let lifecycle: AgentLifecycleService
  let jobs: AgentJobsService
  let scheduler: SchedulerService

  beforeEach(() => {
    BaseService.resetInstances()
    notifyDataApiDataChange.mockClear()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.agents.builtin' ? resolve('resources/builtin-agents') : getPath(key, filename)
    )
    scheduler = new SchedulerService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    const jobManager = new JobManager()
    MockApplicationUtils.setService('JobManager', jobManager)
    jobManager.registerHandler('agent.task', { recovery: 'abandon', execute: async () => ({}) })
    jobManager.registerHandler('agent.archive-system-workspace', agentArchiveWorkspaceJobHandler)
    jobs = new AgentJobsService()
    lifecycle = new AgentLifecycleService()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    BaseService.resetInstances()
  })

  function insertAssistant(id: string, overrides: Partial<typeof agentTable.$inferInsert> = {}) {
    const configuration: AgentConfiguration = {
      avatar: '🦊',
      permission_mode: 'default',
      env_vars: { KEPT: 'yes' },
      builtin_role: 'assistant'
    }
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'claude-code',
        name: 'My Assistant',
        instructions: 'My instructions',
        orderKey: id,
        configuration,
        ...overrides
      })
      .run()
  }

  const agents = () => dbh.db.select().from(agentTable).all()
  const agent = (id: string) => dbh.db.select().from(agentTable).where(eq(agentTable.id, id)).get()!
  const sessions = () => dbh.db.select().from(agentSessionTable).all()

  it('returns the active Assistant without writing anything', async () => {
    insertAssistant('a0')
    const before = agents()

    await expect(lifecycle.addBackAssistant({ createSession: true })).resolves.toEqual({
      agentId: 'a0',
      outcome: 'existing'
    })

    expect(agents()).toEqual(before)
    expect(sessions()).toHaveLength(0)
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  it('restores the archived Assistant with its ID, settings, archived-with sessions and schedules', async () => {
    insertAssistant('a0')
    const own = (name: string) => agentSessionService.create({ agentId: 'a0', name, workspace: { type: 'system' } }).id
    const archivedEarlier = own('Archived earlier')
    await lifecycle.archiveSessions([archivedEarlier])
    // Archiving in the same millisecond would make both sessions look archived together.
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, archivedEarlier)).run()
    const archivedWithAgent = own('Archived with the Agent')
    const task = jobs.createTask('a0', {
      name: 'daily-report',
      prompt: 'Summarise yesterday',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5
    })
    const before = agent('a0')
    await lifecycle.archiveAgent('a0', { archiveSessions: true })
    expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

    await expect(lifecycle.addBackAssistant({ createSession: true })).resolves.toEqual({
      agentId: 'a0',
      outcome: 'restored'
    })

    expect(agents()).toHaveLength(1)
    expect(agent('a0')).toMatchObject({
      name: before.name,
      instructions: before.instructions,
      configuration: before.configuration,
      deletedAt: null
    })
    expect(Object.fromEntries(sessions().map((session) => [session.id, session.deletedAt]))).toEqual({
      [archivedEarlier]: 1,
      [archivedWithAgent]: null
    })
    expect(agentTaskService.getTaskById(task.id)).toMatchObject({ status: 'active' })
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
    expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
  })

  // Catches a restore treated as a new binding, which would change what an existing channel may do.
  it('leaves the permission mode of its channels as stored', async () => {
    insertAssistant('a0', { configuration: { builtin_role: 'assistant', permission_mode: 'auto' } })
    const modes = [null, 'bypassPermissions'] as const
    dbh.db
      .insert(agentChannelTable)
      .values(
        modes.map((permissionMode) => ({
          type: 'telegram' as const,
          name: String(permissionMode),
          agentId: 'a0',
          workspace: { type: 'system' as const },
          config: { bot_token: 'token', allowed_chat_ids: [] },
          permissionMode
        }))
      )
      .run()

    await lifecycle.archiveAgent('a0', { archiveSessions: true })
    await expect(lifecycle.addBackAssistant({ createSession: true })).resolves.toMatchObject({ outcome: 'restored' })

    expect(
      dbh.db
        .select()
        .from(agentChannelTable)
        .all()
        .map(({ name, agentId, permissionMode }) => ({ name, agentId, permissionMode }))
    ).toEqual(modes.map((permissionMode) => ({ name: String(permissionMode), agentId: 'a0', permissionMode })))
  })

  it('restores the most recently archived Assistant and leaves older archives alone', async () => {
    insertAssistant('a0', { deletedAt: 300 })
    insertAssistant('a1', { deletedAt: 900 })
    insertAssistant('a2', { deletedAt: 600 })

    await expect(lifecycle.addBackAssistant({ createSession: false })).resolves.toEqual({
      agentId: 'a1',
      outcome: 'restored'
    })

    expect(agents().map((row) => [row.id, row.deletedAt])).toEqual([
      ['a0', 300],
      ['a1', null],
      ['a2', 600]
    ])
  })

  it('creates one Assistant from the current defaults, with one empty session, when no row exists', async () => {
    dbh.db.insert(userProviderTable).values({ providerId: 'anthropic', name: 'Anthropic', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: MODEL_ID,
        providerId: 'anthropic',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', MODEL_ID)

    const result = await lifecycle.addBackAssistant({ createSession: true })

    expect(result).toEqual({ agentId: expect.any(String), outcome: 'created' })
    expect(agents()).toHaveLength(1)
    expect(agent(result.agentId)).toMatchObject({
      name: 'Cherry Assistant',
      type: 'pi-durable',
      model: MODEL_ID,
      deletedAt: null,
      configuration: { builtin_role: 'assistant', permission_mode: 'auto' }
    })
    const [session, ...others] = sessions()
    expect(others).toHaveLength(0)
    expect(session).toMatchObject({ agentId: result.agentId, name: '', deletedAt: null })
    expect(notifyDataApiDataChange).toHaveBeenCalledWith([
      { endpoint: '/agents', kind: 'membership', entityIds: [result.agentId] }
    ])
    expect(notifyDataApiDataChange).toHaveBeenCalledWith(
      expect.arrayContaining([{ endpoint: '/agent-sessions', kind: 'membership', entityIds: [session.id] }])
    )
  })

  it('leaves the session to a caller that starts its own', async () => {
    await expect(lifecycle.addBackAssistant({ createSession: false })).resolves.toMatchObject({ outcome: 'created' })

    expect(agents()).toHaveLength(1)
    expect(sessions()).toHaveLength(0)
  })

  it('creates neither the Assistant nor its session when the session cannot be created', async () => {
    vi.spyOn(agentSessionService, 'createTx').mockImplementationOnce(() => {
      throw new Error('session creation failed')
    })

    await expect(lifecycle.addBackAssistant({ createSession: true })).rejects.toThrow('session creation failed')

    expect(agents()).toHaveLength(0)
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  it.each([
    ['no Assistant exists', () => {}, 'created', 1],
    ['the Assistant is archived', () => insertAssistant('a0', { deletedAt: 100 }), 'restored', 0]
  ] as const)(
    'leaves one active Assistant when requests race while %s',
    async (_name, arrange, first, sessionCount) => {
      arrange()

      const results = await Promise.all(
        Array.from({ length: 4 }, () => lifecycle.addBackAssistant({ createSession: true }))
      )

      expect(results.map((result) => result.outcome)).toEqual([first, 'existing', 'existing', 'existing'])
      expect(new Set(results.map((result) => result.agentId)).size).toBe(1)
      expect(agents().filter((row) => row.deletedAt === null)).toHaveLength(1)
      expect(sessions()).toHaveLength(sessionCount)
    }
  )

  it('reports the Assistant a Recycle Bin restore made active first', async () => {
    insertAssistant('a0', { deletedAt: 100 })

    const [restored, added] = await Promise.all([
      lifecycle.restoreAgent('a0'),
      lifecycle.addBackAssistant({ createSession: true })
    ])

    expect(restored.id).toBe('a0')
    expect(added).toEqual({ agentId: 'a0', outcome: 'existing' })
    expect(agents()).toHaveLength(1)
  })

  it('keeps the archive and creates no replacement when the restore fails', async () => {
    insertAssistant('a0')
    const session = agentSessionService.create({ agentId: 'a0', name: 'Kept', workspace: { type: 'system' } })
    await lifecycle.archiveAgent('a0', { archiveSessions: true })
    const before = { agents: agents(), sessions: sessions() }
    vi.spyOn(agentTaskService, 'setOwnerStateTx').mockImplementationOnce(() => {
      throw new Error('restore failed')
    })

    await expect(lifecycle.addBackAssistant({ createSession: true })).rejects.toThrow('restore failed')

    expect({ agents: agents(), sessions: sessions() }).toEqual(before)
    expect(before.sessions).toEqual([expect.objectContaining({ id: session.id, deletedAt: expect.any(Number) })])

    await expect(lifecycle.addBackAssistant({ createSession: true })).resolves.toEqual({
      agentId: 'a0',
      outcome: 'restored'
    })
  })

  it('never touches Cherry Support', async () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'cherry-support',
        type: 'claude-code',
        name: 'Cherry Support',
        instructions: '',
        orderKey: 'a0',
        deletedAt: 100,
        configuration: { builtin_role: 'support' }
      })
      .run()

    await lifecycle.addBackAssistant({ createSession: false })

    expect(agent('cherry-support').deletedAt).toBe(100)
    expect(agentService.getAgent('cherry-support')).toBeNull()
  })
})
