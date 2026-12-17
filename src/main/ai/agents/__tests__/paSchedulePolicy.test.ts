import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTaskTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { type PlanInput, readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { AgentJobsService } from '../AgentJobsService'
import { toPlanCard } from '../paSchedulePlans'

const AGENT_ID = 'fixed-executor'

describe('Personal Assistant schedule policy', () => {
  const dbh = setupTestDatabase()
  let service: AgentJobsService
  let scheduler: SchedulerService
  let manager: JobManager
  let host: ReturnType<typeof seedCoordinatorTurn>

  beforeEach(async () => {
    BaseService.resetInstances()
    scheduler = new SchedulerService()
    manager = new JobManager()
    service = new AgentJobsService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', manager)
    MockApplicationUtils.setService('AgentJobsService', service)
    await scheduler._doInit()
    await manager._doInit()
    host = seedCoordinatorTurn(dbh.db)
    dbh.db
      .insert(agentTable)
      .values({ id: AGENT_ID, type: 'pi-durable', name: 'Fixed executor', instructions: '', orderKey: AGENT_ID })
      .run()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    await manager._doStop()
    await scheduler._doStop()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it('rejects an invalid calendar before persistence and arms only the accepted plan', () => {
    const request = host.next('calendar', 'Prepare the weekly report.')
    const weekly = { ...planInput(), trigger: { kind: 'cron' as const, expr: '0 9 * * 5' } }
    expect(() => service.savePlan(request, { ...weekly, trigger: { kind: 'cron', expr: 'not a calendar' } })).toThrow(
      /invalid trigger/i
    )
    expect(jobScheduleService.listAll()).toEqual([])
    const accepted = service.savePlan(request, weekly)
    expect(accepted.trigger).toMatchObject({ kind: 'cron', timezone: 'Asia/Shanghai' })
    expect(scheduler.has('schedule:' + accepted.id)).toBe(true)
    expect(jobScheduleService.listAll().map((row) => row.id)).toEqual([accepted.id])
    expect(scheduler.getNextRun('schedule:' + accepted.id)?.toISOString()).toEqual(accepted.nextRun)
  })

  function planInput(): PlanInput {
    return {
      owner: 'global',
      execution: 'remind',
      awareness: 'lookup',
      delivery: 'always',
      instruction: 'Prepare the weekly report.',
      timezone: 'Asia/Shanghai',
      trigger: { kind: 'once', at: Date.now() + 86_400_000 }
    }
  }

  it('rejects a fixed reminder that would need a model to evaluate a condition', () => {
    const input = host.next('reminder-condition', 'Prepare the weekly report. Tell me only about new risks.')
    expect(() =>
      service.savePlan(input, { ...planInput(), delivery: 'conditional', condition: 'Tell me only about new risks.' })
    ).toThrow()
    expect(jobScheduleService.listAll()).toEqual([])
  })

  it('blocks a fixed work plan when a checkout is replaced in place', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pa-plan-checkout-')))
    try {
      const workspaceId = agentWorkspaceService.findOrCreateByPath(root).id
      const checkout = join(root, 'checkout')
      await mkdir(checkout)
      dbh.db
        .insert(agentWorkspaceEnvironmentTable)
        .values({
          id: 'selected',
          workspaceId,
          name: 'Checkout',
          path: checkout,
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree'
        })
        .run()
      const input = host.next('prepare-checkout', 'Prepare the weekly report.')
      const work = await dispatchWork(input, {
        target_agent_id: AGENT_ID,
        message: 'Prepare the weekly report.',
        workspace_id: workspaceId,
        environment: 'selected',
        item: 1
      })
      const save = host.next('scheduled-checkout', 'Prepare the weekly report.')
      const request: PlanInput = { ...planInput(), execution: 'work', target: { kind: 'work', ref: work.workRef } }
      const accepted = service.savePlan(save, request)
      expect(accepted.state).toBe('active')
      await rename(checkout, join(root, 'first'))
      await mkdir(checkout)
      const snapshot = jobScheduleService.getById(accepted.id)!
      expect(toPlanCard(dbh.db, snapshot, readPaPlan(snapshot.metadata)!).state).toBe('blocked')
      expect(() =>
        service.savePlan(save, { ...request, id: accepted.id, expectedRevision: accepted.revision })
      ).toThrow()
      expect(jobScheduleService.getById(accepted.id)).toEqual(snapshot)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('binds three plan owners and keeps fixed execution separate from a shared report destination', async () => {
    const request = host.next('two-work-items', 'Prepare the weekly report.')
    const first = await dispatchWork(request, {
      target_agent_id: AGENT_ID,
      message: 'Prepare the weekly report.',
      item: 1
    })
    const second = await dispatchWork(request, {
      target_agent_id: AGENT_ID,
      message: 'Prepare the weekly report.',
      item: 2
    })
    const input: PlanInput = {
      ...planInput(),
      execution: 'work',
      target: { kind: 'work', ref: first.workRef }
    }
    const global = service.savePlan(request, input)
    const work = service.savePlan(request, {
      ...input,
      item: 2,
      owner: 'work',
      ownerWorkRef: second.workRef,
      target: { kind: 'work', ref: second.workRef }
    })
    expect(service.savePlan(request, input).id).toBe(global.id)
    expect(() => service.savePlan(request, { ...input, target: { kind: 'work', ref: second.workRef } })).toThrow()
    expect(() => service.savePlan(request, { ...input, item: 3 })).toThrow()
    expect(() => service.savePlan(request, { ...input, id: global.id, expectedRevision: 2 })).toThrow()
    expect(
      [global, work].map(({ id }) => readPaPlan(jobScheduleService.getById(id)!.metadata)?.reportSessionId)
    ).toEqual([host.sessionId, host.sessionId])
    expect(dbh.db.select().from(agentTaskConversationTable).all()).toEqual([])

    const ws = agentWorkspaceService.findOrCreateByPath('/tmp/pa-plan-project')
    const foreign = agentWorkspaceService.findOrCreateByPath('/tmp/pa-plan-foreign')
    pa.enableProject({ workspaceId: ws.id })
    pa.enableProject({ workspaceId: foreign.id })
    const local = pa.ensureProjectCoordinator(ws.id)
    pa.ensureProjectCoordinator(foreign.id)
    const scoped = host.next('project-plan', 'Prepare the weekly report.')
    publications.recordInputTx(dbh.db, host.sessionId, scoped.sourceRef, undefined, ws.id)
    const params: PlanInput = { ...planInput(), owner: 'project', workspaceId: ws.id, execution: 'coordinate' }
    const card = service.savePlan(scoped, params)
    expect([global.owner, card.owner, work.owner]).toEqual(['global', 'project', 'work'])
    expect(readPaPlan(jobScheduleService.getById(card.id)!.metadata)?.targetSessionId).toBe(local.mainSessionId)
    expect(() => service.savePlan(scoped, { ...params, item: 2, workspaceId: foreign.id })).toThrow()

    const sessionIds = () => dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.mainSessionId))
      .run()
    const before = sessionIds()
    expect(() => service.savePlan(scoped, { ...params, item: 2 })).toThrow()
    expect(sessionIds()).toEqual(before)
    expect(
      dbh.db.select().from(agentChannelTaskTable).where(eq(agentChannelTaskTable.taskId, global.id)).all()
    ).toEqual([])
    expect(service.updateTask(AGENT_ID, global.id, { prompt: 'ordinary edit' })).toBeNull()
    expect(service.resumeTask(AGENT_ID, global.id)).toBeNull()
    await expect(service.pauseTask(AGENT_ID, global.id)).resolves.toBeNull()
    await expect(service.runTask(AGENT_ID, global.id)).resolves.toBe(false)
    await expect(service.deleteTask(AGENT_ID, global.id)).resolves.toBe(false)
  })

  it('keeps ordinary and PA fixed bindings exclusive without changing a linked conversation', () => {
    const caller = host.next('linked-plan', 'Prepare the weekly report.')
    const linked = () => {
      const session = agentSessionService.create({ agentId: AGENT_ID, name: 'Linked', workspace: { type: 'system' } })
      pa.setLinkedSession(session.id, true)
      return session
    }
    const a = linked()
    const b = linked()
    const make = (ref: string): PlanInput => ({ ...planInput(), execution: 'work', target: { kind: 'session', ref } })
    const managed = service.savePlan(caller, make(a.id))
    const ordinary = service.createTask(AGENT_ID, {
      name: 'standard',
      prompt: 'Prepare a report',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5,
      reuseSession: true
    })
    const bind = (sessionId: string) =>
      service.bindTaskSessionReuse({
        scheduleId: ordinary.id,
        sessionId,
        agentId: AGENT_ID,
        workspace: { type: 'system' },
        reuseRevision: 0
      })
    expect(() =>
      service.createTask(AGENT_ID, {
        name: 'Cannot take a reserved conversation',
        prompt: 'Prepare a report',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5,
        reuseSession: true,
        reuseSessionId: a.id
      })
    ).toThrow('Conversation not found')
    expect(bind(a.id)).toBe(false)
    expect(bind(b.id)).toBe(true)
    expect(() => service.savePlan(caller, { ...make(b.id), item: 2 })).toThrow()
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, a.id)).get()).toMatchObject({
      purpose: 'ordinary',
      taskId: null
    })
    expect(dbh.db.select().from(agentTaskConversationTable).all()).toMatchObject([
      { taskId: ordinary.id, sessionId: b.id, isBound: true }
    ])
    pa.setLinkedSession(a.id, false)
    expect(() =>
      service.savePlan(caller, { ...make(a.id), id: managed.id, expectedRevision: managed.revision })
    ).toThrow()
  })
})
