import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { paScheduleHandlers } from '@data/api/handlers/paSchedules'
import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import {
  coordinatorToolRuntimeName,
  createDurableCoordinatorTools
} from '@main/ai/runtime/piDurable/durableCoordinatorTools'
import { createPaScheduleDeliveryTools } from '@main/ai/runtime/piDurable/paScheduleDeliveryTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { WindowType } from '@main/core/window/types'
import { aiHandlers } from '@main/ipc/handlers/ai'
import type { CreateJobScheduleDto, UpdateJobScheduleDto } from '@shared/data/api/schemas/jobs'
import { PlanChangeInputSchema, type PlanEditPatch, readPaPlan } from '@shared/data/api/schemas/paSchedules'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import { withCherryMeta } from '@shared/data/types/uiParts'
import { IpcChannel } from '@shared/IpcChannel'

import { listPaPlans } from '../paScheduleManagement'
import { savePaPlan } from '../paSchedulePlans'
import { expireUnacceptedOnceTx, recoverPaSchedule } from '../paScheduleRecovery'
import { registerDuePaRun, registerRunTx } from '../paScheduleRuns'

function scheduleTool(name: string) {
  const tool = createCoordinatorTools().find((entry) => entry.name === name)
  if (!tool) throw new Error(`Missing schedule tool ${name}`)
  return tool
}

describe('PA schedule contracts', () => {
  const fixture = setupTestDatabase()
  const instruction = 'Every Friday at 09:00 in Shanghai, remind me to file the report.'
  const signal = new AbortController().signal
  const create = (origin: Parameters<typeof savePaPlan>[0], args: Record<string, unknown>) =>
    scheduleTool('cron').execute(origin, { action: 'add', ...args }, signal)
  const input = {
    owner: 'global',
    execution: 'remind',
    awareness: 'lookup',
    delivery: 'always',
    instruction,
    timezone: 'Asia/Shanghai',
    trigger: { kind: 'cron', expr: '0 9 * * 5' }
  } as const
  const invokeChange = aiHandlers['ai.pa.schedule.change']
  const projections: { effects: DataApiDataChangeEffect[]; inTransaction: boolean }[] = []

  beforeEach(() => {
    projections.length = 0
    MockApplicationUtils.setService('AgentJobsService', { savePlan: savePaPlan, listPaPlans })
    MockApplicationUtils.setService('JobManager', {
      registerJobScheduleTx: (tx: DbOrTx, values: CreateJobScheduleDto) => jobScheduleService.createTx(tx, values),
      updateJobScheduleTx: (tx: DbOrTx, id: string, values: UpdateJobScheduleDto) =>
        jobScheduleService.updateTx(tx, id, values),
      syncJobScheduleTimerById: () => {},
      isOwnedScheduleArmed: () => false,
      enqueueTx: (tx: DbOrTx, type: string, data: unknown, options: { scheduleId: string; scheduledAt: number }) => {
        const job = jobService.createTx(tx, {
          type,
          input: data,
          scheduleId: options.scheduleId,
          scheduledAt: options.scheduledAt,
          status: 'pending',
          queue: 'fixture'
        })
        return { id: job.id, snapshot: job }
      }
    })
    MockApplicationUtils.setService('WindowManager', {
      getWindowType: () => WindowType.Main,
      getWindow: (id: string) => (id === 'live-pa' ? { webContents: { isDestroyed: () => false } } : undefined),
      broadcast: (channel: string, effects: DataApiDataChangeEffect[]) => {
        if (channel === IpcChannel.DataApi_DataChanged && effects.some(({ endpoint }) => endpoint === '/pa/schedules'))
          projections.push({ effects, inTransaction: fixture.sqlite.inTransaction })
      }
    })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })

  it('binds cron uploads by handle and replays the same plan by its original local position', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('plan-upload', instruction)
    const fileEntryId = crypto.randomUUID()
    fixture.db
      .insert(fileEntryTable)
      .values({ id: fileEntryId, origin: 'internal', name: 'quote', ext: 'csv', size: 6 })
      .run()
    replaceAgentSessionMessagePartsTx(fixture.db, {
      sessionId: origin.sessionId,
      messageId: origin.sourceRef,
      timestampMs: Date.now(),
      parts: [
        { type: 'text', text: instruction },
        withCherryMeta(
          { type: 'file', url: 'file:///quote.csv', mediaType: 'text/csv', filename: 'quote.csv' },
          { fileEntryId }
        )
      ]
    })
    fixture.db
      .insert(agentSessionMessageFileRefTable)
      .values({ sourceId: origin.sourceRef, fileEntryId, role: 'attachment' })
      .run()
    const request = {
      ...input,
      execution: 'coordinate',
      attachments: [createAssistantFileAttachmentHandle(fileEntryId)]
    }
    const result = await create(origin, request)
    expect(result.isError).toBeFalsy()
    expect(await create(origin, { ...request, attachments: ['f1'] })).toEqual(result)
    const { plan_id, sources } = JSON.parse(result.output)
    expect(sources).toEqual([{ ref: request.attachments[0], name: 'quote.csv' }])
    expect(readPaPlan(jobScheduleService.getById(plan_id)!.metadata)?.sources).toMatchObject([
      { ref: 'f1', fileEntryId }
    ])
    fixture.db
      .delete(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, origin.sourceRef))
      .run()
    expect((await create(origin, request)).isError).toBe(true)
  })

  it('declares a single cron with only run lookup in projects', () => {
    for (const project of [false, true]) {
      const tools = createCoordinatorTools(project).filter(({ name }) =>
        ['cron', 'create_schedule_plan', 'list_schedule_plans', 'change_schedule_plan', 'schedule_run_status'].includes(
          name
        )
      )
      expect(tools.map(({ name }) => name)).toEqual(['cron'])
      const { parameters } = tools[0]
      expect(parameters).toMatchObject({ type: 'object', required: ['action'], additionalProperties: false })
      if (project) {
        expect(Object.keys(parameters.properties ?? {}).sort()).toEqual(['action', 'input_id', 'plan_id', 'run_id'])
        expect(parameters).toMatchObject({ properties: { action: { const: 'runs' } } })
      } else {
        expect(parameters).toMatchObject({
          properties: {
            action: {
              enum: expect.arrayContaining(['add', 'list', 'update', 'pause', 'resume', 'remove', 'run', 'runs'])
            }
          }
        })
      }
    }
  })

  it('rejects fields from other cron actions and keeps management exclusive to the global tool', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('strict', instruction)
    const cron = scheduleTool('cron')
    const project = createCoordinatorTools(true).find(({ name }) => name === 'cron')!
    await expect(project.execute(origin, { action: 'add', ...input }, signal)).resolves.toMatchObject({ isError: true })
    expect(listPaPlans()).toEqual([])
    const { id: plan_id } = savePaPlan(origin, input)
    const identity = { plan_id, expected_revision: 1 }
    const patch = { instruction: 'Changed' }
    for (const args of [
      { action: 'list', plan_id },
      { action: 'runs', ...identity },
      { action: 'runs', session_id: origin.sessionId },
      { action: 'add', ...input, plan_id },
      { action: 'update', ...identity },
      { action: 'update', ...identity, patch: {} },
      { action: 'edit', ...identity, patch },
      { action: 'pause', ...identity, patch },
      { action: 'run', ...identity, operationId: 'forged' },
      { action: 'remove', ...identity, owner: 'global' }
    ]) {
      await expect(cron.execute(origin, args, signal)).resolves.toMatchObject({ isError: true })
    }
    expect(listPaPlans()).toMatchObject([{ id: plan_id, revision: 1, instruction, state: 'active' }])
    expect(fixture.db.select().from(agentTaskRunTable).all()).toEqual([])
  })

  it('persists a rephrased reminder once for a live interactive PA request', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('schedule-request', '上海时间每周五早上九点提醒我提交周报。')
    await expect(create({ ...origin }, input)).resolves.toMatchObject({ isError: true })
    await expect(create(origin, { ...input, instruction: '   ' })).resolves.toMatchObject({
      isError: true
    })
    expect(listPaPlans()).toEqual([])
    await expect(create(origin, input)).resolves.not.toHaveProperty('isError')
    await expect(create(origin, input)).resolves.not.toHaveProperty('isError')
    await expect(create(origin, { ...input, instruction: 'Send the report.' })).resolves.toMatchObject({
      isError: true
    })
    await expect(paScheduleHandlers['/pa/schedules'].GET({})).resolves.toMatchObject([
      {
        owner: 'global',
        instruction,
        revision: 1,
        timezone: 'Asia/Shanghai',
        queuedCount: 0,
        runningCount: 0,
        missedCount: 0,
        trigger: { kind: 'cron', expr: '0 9 * * 5', timezone: 'Asia/Shanghai' },
        actions: ['edit', 'pause', 'run', 'remove']
      }
    ])

    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-fixture')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    await expect(paScheduleHandlers['/pa/schedules'].GET({ query: { workspaceId: workspace.id } })).resolves.toEqual([])
  })

  it('saves the coordinator’s executable condition without a verbatim quote', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('conditional-request', '每周五九点看周报，风险变高了再通知我。')
    const plan = {
      ...input,
      execution: 'coordinate',
      instruction: '检查本周的项目周报。',
      delivery: 'conditional',
      condition: '仅在风险较上次上升时通知。'
    }
    await expect(create(origin, { ...plan, condition: ' ' })).resolves.toMatchObject({ isError: true })
    expect(listPaPlans()).toEqual([])
    await expect(create(origin, plan)).resolves.not.toHaveProperty('isError')
    const [saved] = listPaPlans()
    expect(readPaPlan(jobScheduleService.getById(saved.id)!.metadata)).toMatchObject({
      instruction: plan.instruction,
      delivery: 'conditional',
      condition: plan.condition,
      originSourceRef: origin.sourceRef
    })
  })

  it('edits instructions and delivery without replacing the plan, moving its timer or losing creation replay', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('plan-edit', 'Review the report and only notify me of risks.')
    const request = { ...input, execution: 'coordinate' } as const
    const { id, nextRun } = savePaPlan(origin, request)
    const replacement = { ...request, id, expectedRevision: 1, instruction: 'Replace the plan.' }
    expect(() => savePaPlan(origin, replacement)).toThrow()
    const [{ plan_id }] = JSON.parse((await scheduleTool('cron').execute(origin, { action: 'list' }, signal)).output)
    const patch = { instruction: 'Check this week’s report.', delivery: 'conditional', condition: 'Only new risks.' }
    const change = { plan_id, expected_revision: 1, action: 'update', patch }
    const updated = await scheduleTool('cron').execute(origin, change, signal)
    expect(JSON.parse(updated.output)).toMatchObject({ ...patch, revision: 2, nextRun })
    expect(savePaPlan(origin, request)).toMatchObject({ ...patch, id, revision: 2, nextRun })
    expect(() => savePaPlan(origin, { ...request, instruction: patch.instruction })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' })
    )

    const edit = (expectedRevision: number, patch: PlanEditPatch) =>
      invokeChange({ id, action: 'edit', expectedRevision, patch }, { senderId: 'live-pa' })
    await expect(edit(1, { delivery: 'silent' })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(edit(2, { condition: 'Only high risks.' })).resolves.toMatchObject({
      revision: 3,
      condition: 'Only high risks.',
      delivery: 'conditional',
      nextRun
    })
    projections.length = 0
    await expect(edit(3, { condition: 'Only high risks.' })).resolves.toMatchObject({ revision: 3 })
    expect(projections).toEqual([])
    await expect(edit(3, { delivery: 'silent' })).resolves.toMatchObject({ revision: 4, delivery: 'silent', nextRun })
    expect(readPaPlan(jobScheduleService.getById(id)!.metadata)?.condition).toBeUndefined()
    await expect(edit(4, { delivery: 'conditional' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(edit(4, { condition: 'Only high risks.' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(listPaPlans()).toMatchObject([{ id, revision: 4, delivery: 'silent', instruction: patch.instruction }])
  })

  it('keeps a plan identity across inputs and returns the same run for a replayed action', async () => {
    const host = seedCoordinatorTurn(fixture.db)
    const saved = await create(host.next('create', instruction), input)
    const [plan] = listPaPlans()
    expect(JSON.parse(saved.output)).toMatchObject({
      plan_id: plan.id,
      revision: 1,
      actions: ['update', 'pause', 'run', 'remove']
    })
    const next = host.next('run', 'Run it once now.')
    const change = scheduleTool('cron')
    const args = { action: 'run', plan_id: plan.id, expected_revision: 1 }
    const result = JSON.parse((await change.execute(next, args, signal)).output)
    expect(result).toMatchObject({ plan_id: plan.id, plan_revision: 1, run_id: expect.any(String) })
    expect(JSON.parse((await change.execute(next, args, signal)).output)).toMatchObject({ run_id: result.run_id })
    expect(fixture.db.select().from(agentTaskRunTable).all()).toMatchObject([{ id: result.run_id }])
    const lookup = async (run_id: string) =>
      JSON.parse((await change.execute(next, { action: 'runs', run_id }, signal)).output)
    expect(await lookup(result.run_id)).toMatchObject([result])
    expect(await lookup('unknown')).toEqual([])
  })

  it('requires a live window, protects bindings and acknowledges the original run across later revision', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('schedule-request', instruction)
    await expect(create(origin, input)).resolves.not.toHaveProperty('isError')
    const [plan] = listPaPlans()
    const context = { senderId: 'live-pa' }
    const run = { action: 'run' as const, id: plan.id, expectedRevision: 1, operationId: 'run-original' }
    await expect(invokeChange(run, { senderId: 'gone' })).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
    const edit = { action: 'edit' as const, id: plan.id, expectedRevision: 1 }
    for (const patch of [
      { instruction: ' ' },
      { condition: ' ' },
      { owner: 'project' },
      { target: { kind: 'session', ref: 'other' } },
      { attachments: ['f1'] }
    ]) {
      expect(PlanChangeInputSchema.safeParse({ ...edit, patch: { timezone: 'UTC', ...patch } }).success).toBe(false)
    }
    await expect(
      invokeChange({ ...edit, patch: { delivery: 'conditional', condition: 'Only new risks.' } }, context)
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(invokeChange(run, context)).resolves.toMatchObject({ revision: 1, queuedCount: 1 })
    expect(fixture.db.select().from(jobTable).all()).toHaveLength(1)
    await expect(
      invokeChange(
        {
          id: plan.id,
          expectedRevision: 1,
          action: 'edit',
          patch: { timezone: 'Asia/Tokyo' }
        },
        context
      )
    ).resolves.toMatchObject({
      revision: 2,
      instruction,
      timezone: 'Asia/Tokyo',
      trigger: { kind: 'cron', expr: '0 9 * * 5', timezone: 'Asia/Tokyo' }
    })
    await expect(invokeChange(run, context)).resolves.toMatchObject({ revision: 2 })
    await expect(invokeChange({ ...run, expectedRevision: 2 }, context)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(
      fixture.db.transaction((tx) => registerRunTx(tx, plan.id, 2, { kind: 'manual', operationId: run.operationId }))
    ).toBeNull()
    expect(fixture.db.select().from(jobTable).all()).toHaveLength(1)
  })

  it.each(['active', 'paused', 'exhausted-once'] as const)(
    'settles superseded queued runs in the edit transaction for %s plans',
    async (state) => {
      const origin = seedCoordinatorTurn(fixture.db).next('revision-cleanup', instruction)
      const at = Date.now() + 60_000
      const { id } = savePaPlan(
        origin,
        state === 'exhausted-once' ? { ...input, trigger: { kind: 'once', at } } : input
      )
      const context = { senderId: 'live-pa' }
      const manual = { id, action: 'run' as const, expectedRevision: 1, operationId: 'original-request' }
      await expect(invokeChange(manual, context)).resolves.toMatchObject({ queuedCount: 1 })
      const manualRun = agentTaskRunService.findManagedRunTx(fixture.db, id, { operationId: manual.operationId })!
      const acceptedAt = Date.now()
      fixture.db.transaction((tx) => agentTaskRunService.acceptManagedHandoffTx(tx, manualRun.id, acceptedAt))

      const due = jobScheduleService.getById(id)!
      using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(due.nextRun!))
      const naturalId = registerDuePaRun(due, Date.now())!
      expect(listPaPlans()).toMatchObject([{ queuedCount: 2 }])
      if (state === 'paused') {
        await expect(invokeChange({ id, expectedRevision: 1, action: 'pause' }, context)).resolves.toMatchObject({
          state: 'paused',
          queuedCount: 2
        })
      }

      const schedule = jobScheduleService.getById(id)!
      const editAt = Date.now() + 1
      clock.mockReturnValue(editAt)
      await expect(
        invokeChange(
          { id, expectedRevision: 1, action: 'edit', patch: { instruction: 'File the revised report.' } },
          context
        )
      ).resolves.toMatchObject({ revision: 2, queuedCount: 0, nextRun: schedule.nextRun })

      const cancelled = { status: 'cancelled', planRevision: 1, reasonCode: 'plan-revised', finishedAt: editAt }
      expect(agentTaskRunService.getManagedRunTx(fixture.db, naturalId)).toMatchObject(cancelled)
      expect(agentTaskRunService.getManagedRunTx(fixture.db, manualRun.id)).toMatchObject({
        ...cancelled,
        operationId: manual.operationId,
        handoffAt: acceptedAt
      })
      expect(jobScheduleService.getById(id)).toMatchObject({ enabled: schedule.enabled, nextRun: schedule.nextRun })
      await expect(invokeChange(manual, context)).resolves.toMatchObject({ revision: 2 })
      expect(fixture.db.select().from(jobTable).all()).toHaveLength(2)
    }
  )

  it('recovers a historical superseded queue even if the plan is individually paused', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('historical-edit', instruction)
    const { id } = savePaPlan(origin, input)
    const context = { senderId: 'live-pa' }
    await invokeChange({ id, action: 'run', expectedRevision: 1, operationId: 'old' }, context)
    const schedule = jobScheduleService.getById(id)!
    const plan = readPaPlan(schedule.metadata)!
    jobScheduleService.update(id, { metadata: { ...schedule.metadata, paPlan: { ...plan, revision: 2 } } })
    await invokeChange({ id, action: 'run', expectedRevision: 2, operationId: 'current' }, context)
    await invokeChange({ id, action: 'pause', expectedRevision: 2 }, context)
    const original = agentTaskRunService.findManagedRunTx(fixture.db, id, { operationId: 'old' })!
    const current = agentTaskRunService.findManagedRunTx(fixture.db, id, { operationId: 'current' })!
    const paused = jobScheduleService.getById(id)!

    expect(recoverPaSchedule(paused, Date.now())).toBe(false)
    expect(agentTaskRunService.getManagedRunTx(fixture.db, original.id)).toMatchObject({
      status: 'cancelled',
      reasonCode: 'plan-revised'
    })
    expect(agentTaskRunService.getManagedRunTx(fixture.db, current.id)).toMatchObject({ status: 'queued' })
    expect(jobScheduleService.getById(id)).toMatchObject({ enabled: false, nextRun: paused.nextRun })
  })

  it('counts a managed claim across a plan edit and separates it from queued jobs', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('schedule-request', instruction)
    await expect(create(origin, { ...input, execution: 'coordinate' })).resolves.not.toHaveProperty('isError')
    const [plan] = listPaPlans()
    const context = { senderId: 'live-pa' }
    await expect(
      invokeChange({ action: 'run', id: plan.id, expectedRevision: 1, operationId: 'claim-run' }, context)
    ).resolves.toMatchObject({ queuedCount: 1, runningCount: 0 })
    const db = fixture.db
    const now = Date.now()
    const run = db.transaction((tx) => {
      const { id } = agentTaskRunService.findManagedRunTx(tx, plan.id, { operationId: 'claim-run' })!
      agentTaskRunService.acceptManagedHandoffTx(tx, id, now)
      const run = agentTaskRunService.getManagedRunTx(tx, id)!
      expect(
        agentTaskRunService.claimManagedRunTx(
          tx,
          run,
          { userMessageId: origin.sourceRef, assistantMessageId: origin.turnRef },
          now
        )
      ).toBe(true)
      return agentTaskRunService.getManagedRunTx(tx, id)!
    })
    await expect(paScheduleHandlers['/pa/schedules'].GET({})).resolves.toMatchObject([
      { id: plan.id, queuedCount: 0, runningCount: 1 }
    ])
    await expect(
      invokeChange({ action: 'edit', id: plan.id, expectedRevision: 1, patch: { timezone: 'Asia/Tokyo' } }, context)
    ).resolves.toMatchObject({ revision: 2, queuedCount: 0, runningCount: 1 })
    db.transaction((tx) => agentTaskRunService.finishManagedRunTx(tx, run, 'completed'))
    await expect(paScheduleHandlers['/pa/schedules'].GET({})).resolves.toMatchObject([
      { id: plan.id, queuedCount: 0, runningCount: 0 }
    ])
  })

  it('rejects previously exposed plan tools after their interactive turn ends', async () => {
    const host = seedCoordinatorTurn(fixture.db)
    const origin = host.next('schedule-request', instruction)
    const cron = scheduleTool('cron')
    await expect(cron.execute(origin, { action: 'add', ...input }, signal)).resolves.not.toHaveProperty('isError')
    const [plan] = listPaPlans()
    const turn = host.next('change-request', 'Pause the report reminder.')
    const listed = await cron.execute(turn, { action: 'list' }, signal)
    const [{ plan_id }] = JSON.parse(listed.output)
    host.next('later-request', 'List my plans.')

    await expect(cron.execute(turn, { action: 'list' }, signal)).resolves.toMatchObject({ isError: true })
    await expect(cron.execute(turn, { action: 'runs' }, signal)).resolves.toMatchObject({ isError: true })
    await expect(
      cron.execute(turn, { action: 'add', ...input, instruction: 'Pause the report reminder.' }, signal)
    ).resolves.toMatchObject({ isError: true })
    await expect(
      cron.execute(turn, { action: 'pause', plan_id, expected_revision: plan.revision }, signal)
    ).resolves.toMatchObject({ isError: true })
    await expect(
      invokeChange({ action: 'pause', id: plan.id, expectedRevision: plan.revision }, { senderId: 'gone' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
    MockApplicationUtils.setService('AgentJobsService', undefined)
    await expect(paScheduleHandlers['/pa/schedules'].GET({})).resolves.toEqual([])
    expect(listPaPlans()).toMatchObject([{ id: plan.id, revision: plan.revision, state: 'active' }])
  })

  it('advertises plans on project overviews only with the jobs service and creates no coordinator', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-overview')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const list = () => personalAssistantHandlers['/pa/scopes'].GET({})
    await expect(list()).resolves.toMatchObject([
      { workspaceId: workspace.id, binding: 'unbound', schedulingEnabled: true }
    ])
    MockApplicationUtils.setService('AgentJobsService', undefined)
    const disabled = await list()
    expect(disabled[0]).not.toHaveProperty('schedulingEnabled')
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    expect(personalAssistantService.getGlobalBinding()).toBeUndefined()
  })

  it('corrects the selected project owner and missing work target together before saving', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-plan-correction')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const origin = seedCoordinatorTurn(fixture.db).next('project-correction', instruction)
    assistantPublicationService.recordInputTx(fixture.db, origin.sessionId, origin.sourceRef, undefined, workspace.id)
    const failed = await create(origin, { ...input, execution: 'work' })
    expect(failed.isError).toBe(true)
    for (const field of ['owner', 'project', 'target', 'work_id', 'session_id']) expect(failed.output).toContain(field)
    expect(failed.output).not.toContain(workspace.id)
    expect(jobScheduleService.listAll()).toEqual([])
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    const corrected = await create(origin, { ...input, owner: 'project', execution: 'coordinate' })
    expect(corrected.isError, corrected.output).toBeFalsy()
    expect(listPaPlans()).toMatchObject([{ workspaceId: workspace.id, owner: 'project' }])
  })

  it('identifies invalid plan fields without disclosing input values or target availability', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('plan-correction', instruction)
    const unknown = '/private/unknown'
    const cases: [Record<string, unknown>, string][] = [
      [{ execution: 'work' }, 'expected_revision'],
      [{ owner: 'project' }, 'workspace_id'],
      [{ owner: 'work', owner_work_id: unknown }, 'owner_work_revision'],
      [{ delivery: 'conditional' }, 'condition'],
      [{ deadline: true }, 'awareness'],
      [{ timezone: unknown }, 'timezone'],
      [{ trigger: { kind: 'cron', expr: '0 9 * * 1', timezone: 'UTC' } }, 'timezone'],
      [{ execution: 'coordinate', attachments: ['f1'] }, 'attachments'],
      [{ execution: 'work', target: { kind: 'session' } }, 'session_id']
    ]
    for (const [args, field] of cases) {
      const failed = await create(origin, { ...input, ...args })
      expect(failed.isError).toBe(true)
      expect(failed.output).toContain(field)
      expect(failed.output).not.toContain(unknown)
      expect(failed.output).not.toContain('delivery_id')
    }
    const bySession = (session_id: string) =>
      create(origin, { ...input, execution: 'work', target: { kind: 'session', session_id } })
    const unavailable = await bySession(unknown)
    expect(unavailable.isError).toBe(true)
    expect(unavailable.output).not.toContain(unknown)
    expect(await bySession(origin.sessionId)).toEqual(unavailable)
    expect(jobScheduleService.listAll()).toEqual([])
    expect((await create(origin, input)).isError).toBeFalsy()
    expect(jobScheduleService.listAll()).toHaveLength(1)
  })

  it.each([
    { execution: 'coordinate', target: undefined, executor: 'project' },
    { execution: 'coordinate', target: { kind: 'coordinator' }, executor: 'global' },
    { execution: 'remind', target: undefined, executor: 'none' }
  ] as const)(
    'binds a discovered project once for $execution (executor: $executor)',
    async ({ execution, target, executor }) => {
      const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-discovered')
      const origin = seedCoordinatorTurn(fixture.db).next('discover-project', instruction)
      const listed = await scheduleTool('list_work').execute(origin, {}, signal)
      const { workspaces } = JSON.parse(listed.output)
      const { workspace_id } = workspaces.find((item: { workspace_id: string }) => item.workspace_id === workspace.id)
      expect(personalAssistantService.listProjects()).toEqual([])

      const request = { ...input, owner: 'project', workspace_id, execution, target }
      const result = await create(origin, request)
      expect(result.isError, result.output).toBeFalsy()
      const binding = personalAssistantService.getScopeBindingTx(fixture.db, workspace.id)!
      expect(binding.mainSessionId).not.toBe(origin.sessionId)
      const { plan_id } = JSON.parse(result.output)
      const plan = readPaPlan(jobScheduleService.getById(plan_id)!.metadata)!
      expect(plan).toMatchObject({
        owner: 'project',
        workspaceId: workspace.id,
        ownerSessionId: binding.mainSessionId,
        reportSessionId: origin.sessionId,
        execution
      })
      expect(plan.targetSessionId).toBe(
        { project: binding.mainSessionId, global: origin.sessionId, none: undefined }[executor]
      )
      expect(plan.targetWorkspaceId).toBe(executor === 'project' ? workspace.id : undefined)
      expect(await create(origin, request)).toEqual(result)
      expect(personalAssistantService.getScopeBindingTx(fixture.db, workspace.id)).toEqual(binding)
      expect(jobScheduleService.listAll()).toHaveLength(1)
    }
  )

  it('requires a pre-existing fixed coordinator and rolls back a rejected project plan', async () => {
    const { id: workspace_id } = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-fixed-project')
    personalAssistantService.enableProject({ workspaceId: workspace_id })
    const origin = seedCoordinatorTurn(fixture.db).next('fixed-project', instruction)
    const request = { ...input, owner: 'project', workspace_id, execution: 'coordinate' }
    const fixed = { ...request, target: { kind: 'coordinator', workspace_id } }

    await expect(create(origin, fixed)).resolves.toMatchObject({ isError: true })
    await expect(create(origin, { ...request, observeOnCreate: true })).resolves.toMatchObject({ isError: true })
    expect(personalAssistantService.resolveProject(workspace_id).binding).toBe('unbound')
    expect(jobScheduleService.listAll()).toEqual([])

    const { mainSessionId } = personalAssistantService.ensureProjectCoordinator(workspace_id)
    const result = await create(origin, fixed)
    expect(result.isError, result.output).toBeFalsy()
    await expect(create(origin, request)).resolves.toMatchObject({ isError: true })
    const [saved] = jobScheduleService.listAll()
    expect(readPaPlan(saved.metadata)).toMatchObject({ ownerSessionId: mainSessionId, targetSessionId: mainSessionId })
    expect(jobScheduleService.listAll()).toHaveLength(1)
  })

  it('creates the selected project identity only when its authorized plan commits', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-project')
    const scope = personalAssistantService.enableProject({ workspaceId: workspace.id })
    const host = seedCoordinatorTurn(fixture.db)
    const origin = host.next('project-request', instruction)
    assistantPublicationService.recordInputTx(fixture.db, origin.sessionId, origin.sourceRef, undefined, workspace.id)
    const projectInput = { ...input, owner: 'project', execution: 'coordinate' }
    const listed = await scheduleTool('list_work').execute(origin, {}, signal)
    const { project } = JSON.parse(listed.output)
    expect(listPaPlans(workspace.id)).toEqual([])
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    await expect(
      create(origin, { ...projectInput, target: { kind: 'coordinator', workspace_id: project.workspace_id } })
    ).resolves.toMatchObject({ isError: true })

    await expect(create(origin, { ...projectInput, attachments: ['f1'] })).resolves.toMatchObject({
      isError: true
    })
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    expect(listPaPlans(workspace.id)).toEqual([])
    await expect(create(origin, projectInput)).resolves.not.toHaveProperty('isError')
    const [plan] = listPaPlans(workspace.id)
    const binding = personalAssistantService.resolveProject(workspace.id)
    expect(binding.binding).toBe('bound')
    expect(plan).toMatchObject({ owner: 'project', workspaceId: workspace.id, target: { name: scope.name } })
    await expect(create(origin, projectInput)).resolves.not.toHaveProperty('isError')
    expect(personalAssistantService.resolveProject(workspace.id)).toEqual(binding)
    expect(listPaPlans(workspace.id)).toHaveLength(1)
  })

  it('requires an existing fixed target and a current plan reference and revision for changes', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-fixed-target')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const host = seedCoordinatorTurn(fixture.db)
    const origin = host.next('fixed-target-request', instruction)
    const targets = await scheduleTool('list_work').execute(origin, {}, signal)
    const { workspaces } = JSON.parse(targets.output)
    const [target] = workspaces.filter(({ project }: { project?: string }) => project === 'active')
    await expect(
      create(origin, {
        ...input,
        execution: 'coordinate',
        target: { kind: 'coordinator', workspace_id: target.workspace_id }
      })
    ).resolves.toMatchObject({ isError: true })
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    await expect(create(origin, input)).resolves.not.toHaveProperty('isError')

    const turn = host.next('change-request', 'Pause the report reminder.')
    const listed = await scheduleTool('cron').execute(turn, { action: 'list' }, signal)
    const [{ plan_id, revision }] = JSON.parse(listed.output)
    const change = scheduleTool('cron')
    const args = { action: 'pause', plan_id, expected_revision: revision }
    await expect(change.execute(turn, { ...args, expected_revision: revision + 1 }, signal)).resolves.toMatchObject({
      isError: true
    })
    expect(listPaPlans()).toMatchObject([{ state: 'active' }])
    const result = await change.execute(turn, args, signal)
    expect(JSON.parse(result.output)).toMatchObject({ state: 'paused' })
    const resumed = await change.execute(turn, { ...args, action: 'resume' }, signal)
    expect(JSON.parse(resumed.output)).toMatchObject({ state: 'active', plan_id })
    const removed = await change.execute(turn, { ...args, action: 'remove' }, signal)
    expect(JSON.parse(removed.output)).toEqual({ plan_id, removed: true })
    expect(listPaPlans()).toEqual([])
  })

  it('leaves plan ownership in the selected project with either coordinator target', async () => {
    const wording = 'Coordinate the Friday report for this project at 09:00.'
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-global-coordination')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const host = seedCoordinatorTurn(fixture.db)
    const origin = host.next('global-coordination', wording)
    assistantPublicationService.recordInputTx(fixture.db, origin.sessionId, origin.sourceRef, undefined, workspace.id)
    expect(personalAssistantService.resolveProject(workspace.id).binding).toBe('unbound')
    const projectPlan = { ...input, instruction: wording, owner: 'project', execution: 'coordinate' }

    await expect(
      create(origin, { ...projectPlan, target: { kind: 'coordinator' }, item: 1 })
    ).resolves.not.toHaveProperty('isError')
    const [globalCard] = listPaPlans(workspace.id)
    const globalPlan = readPaPlan(jobScheduleService.getById(globalCard.id)!.metadata)!
    expect(globalPlan).toMatchObject({
      owner: 'project',
      workspaceId: workspace.id,
      targetSessionId: origin.sessionId
    })
    expect(globalPlan.targetWorkspaceId).toBeUndefined()
    expect(globalPlan.ownerSessionId).not.toBe(origin.sessionId)

    await expect(create(origin, { ...projectPlan, item: 2 })).resolves.not.toHaveProperty('isError')
    const projectCard = listPaPlans(workspace.id).find(({ id }) => id !== globalCard.id)!
    const scopedPlan = readPaPlan(jobScheduleService.getById(projectCard.id)!.metadata)
    expect(scopedPlan).toMatchObject({
      owner: 'project',
      workspaceId: workspace.id,
      targetWorkspaceId: workspace.id,
      targetSessionId: globalPlan.ownerSessionId
    })
  })

  it.each(['cursor', 'manual', 'initialize', 'ordinary', 'miss-marker'] as const)(
    'leaves an exhausted once unconfirmed when only %s evidence exists',
    async (evidence) => {
      const at = Date.now()
      const origin = seedCoordinatorTurn(fixture.db).next('once-request', instruction)
      const { id } = savePaPlan(origin, { ...input, execution: 'coordinate', trigger: { kind: 'once', at } })
      if (evidence === 'ordinary' || evidence === 'manual' || evidence === 'initialize')
        fixture.db
          .insert(agentTaskRunTable)
          .values({
            taskId: id,
            agentId: origin.agentId,
            scheduledAt: at,
            status: 'completed',
            ...(evidence === 'ordinary'
              ? { trigger: 'schedule' as const }
              : { trigger: 'manual' as const, planRevision: 1, operationKind: evidence, operationId: evidence })
          })
          .run()
      if (evidence === 'miss-marker') {
        const { metadata } = jobScheduleService.getById(id)!
        jobScheduleService.update(id, { metadata: { ...metadata, paMissedOnceAt: at } })
      }

      jobScheduleService.markFired(id, at, null)
      const jobs = fixture.db.select().from(jobTable).all()
      for (let pass = 0; pass < 2; pass++) {
        recoverPaSchedule(jobScheduleService.getById(id)!, at + 1)
        await expect(paScheduleHandlers['/pa/schedules'].GET({})).resolves.toMatchObject([
          { id, state: 'blocked', blocker: 'unavailable', missedCount: 0, nextRun: null }
        ])
      }
      expect(fixture.db.select().from(jobTable).all()).toEqual(jobs)
    }
  )

  it.each(['completed', 'failed', 'missed', 'expired'] as const)(
    'keeps the %s once across time zone edits but never reuses it after rescheduling',
    async (outcome) => {
      const at = Date.now() + 60_000
      const host = seedCoordinatorTurn(fixture.db)
      const once = { ...input, trigger: { kind: 'once', at } } as const
      const { id } = savePaPlan(host.next('once', instruction), once)
      using clock = vi.spyOn(Date, 'now').mockReturnValue(at + 1)
      const due = jobScheduleService.getById(id)!
      if (outcome === 'missed') recoverPaSchedule(due, Date.now())
      else {
        const runId = registerDuePaRun(due, Date.now())!
        const run = agentTaskRunService.getManagedRunTx(fixture.db, runId)!
        expect(listPaPlans()).toMatchObject([{ state: 'active', queuedCount: 1, nextRun: null }])
        if (outcome === 'expired') {
          expect(fixture.db.transaction((tx) => expireUnacceptedOnceTx(tx, run, at + 1))).toBe(true)
        } else {
          expect(fixture.db.transaction((tx) => agentTaskRunService.finishManagedRunTx(tx, run, outcome))).toBe(true)
        }
      }
      const state = outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'blocked' : 'missed'
      const missedCount = state === 'missed' ? 1 : 0
      expect(listPaPlans()).toMatchObject([{ state, missedCount, queuedCount: 0 }])

      const edit = (expectedRevision: number, patch: PlanEditPatch) =>
        invokeChange({ id, expectedRevision, action: 'edit', patch }, { senderId: 'live-pa' })
      await expect(edit(1, { timezone: 'UTC' })).resolves.toMatchObject({ state, missedCount, nextRun: null })
      await expect(edit(2, { instruction: 'File the revised report.' })).resolves.toMatchObject({
        state,
        missedCount,
        nextRun: null,
        revision: 3
      })
      await expect(edit(3, { trigger: { kind: 'once', at: at + 60_000 } })).resolves.toMatchObject({ state: 'active' })
      clock.mockReturnValue(at - 1)
      await expect(edit(4, { trigger: once.trigger })).resolves.toMatchObject({ state: 'active' })
      clock.mockReturnValue(at + 1)
      jobScheduleService.markFired(id, at, null)
      expect(listPaPlans()).toMatchObject([{ state: 'blocked', blocker: 'unavailable', missedCount }])
    }
  )

  it('retains the remaining cron budget across timing edits', async () => {
    const start = Date.UTC(2026, 11, 18, 0, 0)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      const host = seedCoordinatorTurn(fixture.db)
      const limited = { ...input, trigger: { kind: 'cron', expr: '0 9 * * *', limit: 2 } } as const
      const { id } = savePaPlan(host.next('limited', instruction), limited)
      const edit = (expectedRevision: number, timezone: string) =>
        invokeChange({ id, expectedRevision, action: 'edit', patch: { timezone } }, { senderId: 'live-pa' })
      const fire = () => {
        const due = jobScheduleService.getById(id)!
        expect(due.nextRun).toBeTruthy()
        clock.mockReturnValue(Date.parse(due.nextRun!) + 1)
        expect(registerDuePaRun(due, Date.now())).toBeTruthy()
      }
      fire()
      const updated = await edit(1, 'UTC')
      expect(updated).toMatchObject({ revision: 2, nextRun: new Date(Date.UTC(2026, 11, 18, 9, 0)).toISOString() })
      expect(jobScheduleService.getById(id)?.metadata.paCronRemaining).toBe(1)
      fire()
      expect(jobScheduleService.getById(id)?.nextRun).toBeNull()
      await expect(edit(2, 'Europe/Paris')).resolves.toMatchObject({ state: 'completed', nextRun: null, revision: 3 })
      const exhausted = jobScheduleService.getById(id)!
      expect(exhausted.metadata.paCronRemaining).toBe(0)
      expect(registerDuePaRun(exhausted, start + 7 * 86_400_000)).toBeNull()
      expect(fixture.db.select().from(jobTable).all()).toHaveLength(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('refreshes the plan list after a Workspace rename without changing the plan or notifying on icon edits', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/pa-rename-plan')
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const origin = seedCoordinatorTurn(fixture.db).next('rename-plan', instruction)
    assistantPublicationService.recordInputTx(fixture.db, origin.sessionId, origin.sourceRef, undefined, workspace.id)
    await expect(create(origin, { ...input, owner: 'project' })).resolves.not.toHaveProperty('isError')
    const [before] = listPaPlans(workspace.id)
    projections.length = 0
    agentWorkspaceService.update(workspace.id, { icon: 'lucide:folder' })
    expect(projections).toEqual([])
    agentWorkspaceService.update(workspace.id, { name: 'Edited workspace' })
    expect(projections).toEqual([
      {
        effects: expect.arrayContaining([{ endpoint: '/pa/schedules', kind: 'projection' }]),
        inTransaction: false
      }
    ])
    expect(listPaPlans(workspace.id)).toMatchObject([
      {
        id: before.id,
        revision: before.revision,
        nextRun: before.nextRun,
        projectName: 'Edited workspace'
      }
    ])
  })

  it('distinguishes identical reminders from different projects on the global turn', async () => {
    const projects = ['Alpha', 'Bravo'].map((name) => {
      const row = agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-' + name)
      return personalAssistantService.enableProject({ workspaceId: row.id })
    })
    const host = seedCoordinatorTurn(fixture.db)
    for (const { workspaceId } of projects) {
      const origin = host.next('request-' + workspaceId, instruction)
      assistantPublicationService.recordInputTx(fixture.db, origin.sessionId, origin.sourceRef, undefined, workspaceId)
      await expect(create(origin, { ...input, owner: 'project' })).resolves.not.toHaveProperty('isError')
    }
    const turn = host.next('identify-reminder', 'Pause the reminder for ' + projects[0].name)
    const list = await scheduleTool('cron').execute(turn, { action: 'list' }, signal)
    const plans: { projectName: string; workspace_id: string; plan_id: string; revision: number }[] = JSON.parse(
      list.output
    )
    expect(plans).toHaveLength(2)
    const { workspaces } = JSON.parse((await scheduleTool('list_work').execute(turn, {}, signal)).output)
    for (const { workspaceId, name } of projects) {
      expect(list.output).toContain(workspaceId)
      const entry = plans.find((card) => card.projectName === name)
      expect(entry?.workspace_id).toBe(workspaceId)
      expect(workspaces).toContainEqual(expect.objectContaining({ workspace_id: workspaceId, name }))
    }
    const selected = plans.find((card) => card.projectName === projects[0].name)!
    await expect(
      scheduleTool('cron').execute(
        turn,
        { plan_id: selected.plan_id, expected_revision: selected.revision, action: 'pause' },
        signal
      )
    ).resolves.not.toHaveProperty('isError')
    expect(projects.map(({ workspaceId }) => listPaPlans(workspaceId)[0].state)).toEqual(['paused', 'active'])
  })

  it('targets an ordinary session directly and blocks the plan when the target becomes unavailable', async () => {
    const origin = seedCoordinatorTurn(fixture.db).next('linked-request', instruction)
    const agentId = 'registered-worker'
    fixture.db
      .insert(agentTable)
      .values({ id: agentId, type: 'pi-durable', name: 'Linked', instructions: '', orderKey: agentId })
      .run()
    const session = agentSessionService.create({ agentId, name: 'Weekly review', workspace: { type: 'system' } })
    const sessionId = session.id
    const result = await create(origin, {
      ...input,
      execution: 'work',
      target: { kind: 'session', session_id: sessionId }
    })
    expect(result.isError, result.output).toBeFalsy()
    const [saved] = listPaPlans()
    expect(saved.target?.ref).toBe(sessionId)
    expect(saved.actions).toContain('run')
    projections.length = 0
    fixture.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, sessionId)).run()
    const [after] = listPaPlans()
    expect(after).toMatchObject({ id: saved.id, state: 'blocked', sources: [] })
    expect(after.actions).not.toContain('run')
    expect(after.target).toBeUndefined()
    await expect(
      invokeChange(
        { action: 'run', id: after.id, expectedRevision: after.revision, operationId: 'revoked-request' },
        { senderId: 'live-pa' }
      )
    ).rejects.toThrow()
  })

  it('invalidates plan subscriptions only after committed schedule changes, including pause, resume and a natural fire', async () => {
    const start = Date.UTC(2026, 11, 18, 0, 0)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const host = seedCoordinatorTurn(fixture.db)
    const origin = host.next('subscription-schedule', instruction)
    const context = { senderId: 'live-pa' }
    try {
      await expect(create(origin, { ...input, trigger: { kind: 'interval', ms: 60_000 } })).resolves.not.toHaveProperty(
        'isError'
      )
      const [{ id }] = listPaPlans()
      expect(projections.pop()).toEqual({
        effects: [{ endpoint: '/pa/schedules', kind: 'membership', entityIds: [id] }],
        inTransaction: false
      })
      const change = { id, expectedRevision: 1 }
      await expect(invokeChange({ ...change, action: 'pause' }, context)).resolves.toMatchObject({
        state: 'paused',
        actions: ['edit', 'resume', 'remove'],
        nextRun: new Date(start + 60_000).toISOString()
      })
      expect(projections.pop()).toEqual({
        effects: [{ endpoint: '/pa/schedules', kind: 'projection', entityIds: [id] }],
        inTransaction: false
      })
      await expect(
        invokeChange({ ...change, action: 'run', operationId: 'while-paused' }, context)
      ).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
      expect(projections).toEqual([])
      clock.mockReturnValue(start + 125_000)
      await expect(invokeChange({ ...change, action: 'resume' }, context)).resolves.toMatchObject({
        state: 'active',
        missedCount: 2,
        queuedCount: 0,
        runningCount: 0,
        nextRun: new Date(start + 180_000).toISOString()
      })
      expect(projections.pop()).toEqual({
        effects: [{ endpoint: '/pa/schedules', kind: 'projection', entityIds: [id] }],
        inTransaction: false
      })
      expect(fixture.db.select().from(jobTable).all()).toEqual([])

      clock.mockReturnValue(start + 180_001)
      const due = jobScheduleService.getById(id)!
      expect(registerDuePaRun(due, Date.now())).toBeTruthy()
      expect(projections.pop()).toEqual({
        effects: [{ endpoint: '/pa/schedules', kind: 'projection', entityIds: [id] }],
        inTransaction: false
      })
      expect(listPaPlans()).toMatchObject([{ missedCount: 2, queuedCount: 1, runningCount: 0 }])

      clock.mockReturnValue(start + 300_000)
      const overdue = jobScheduleService.getById(id)!
      expect(recoverPaSchedule(overdue, Date.now())).toBe(true)
      expect(projections.pop()).toEqual({
        effects: [{ endpoint: '/pa/schedules', kind: 'projection', entityIds: [id] }],
        inTransaction: false
      })
      expect(listPaPlans()).toMatchObject([{ missedCount: 3, queuedCount: 1, runningCount: 0 }])
      expect(recoverPaSchedule(jobScheduleService.getById(id)!, Date.now())).toBe(true)
      expect(projections).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['global', 'project'] as const)('checks native plan management at call time (%s)', async (scope) => {
    const workspaceId =
      scope === 'project'
        ? personalAssistantService.enableProject({
            workspaceId: agentWorkspaceService.findOrCreateByPath('/tmp/pa-contract-native-project').id
          }).workspaceId
        : undefined
    const origin = seedCoordinatorTurn(fixture.db, workspaceId).next(
      'native-schedule-request',
      instruction,
      (sessionId, sourceId) =>
        assistantPublicationService.recordInputTx(fixture.db, sessionId, sourceId, undefined, workspaceId)
    )
    let beforeTool!: (call: unknown, api: unknown, context: unknown) => Promise<unknown>
    const native = {
      LiveDoc: Symbol('live-doc'),
      GenerationTask: Symbol('generation'),
      ToolTask: Symbol('tool-task'),
      defineTool: (tool: unknown) => tool,
      defineExtension: (extension: unknown) => extension,
      hook: (_type: unknown, implementation: { beforeTool?: typeof beforeTool }) => {
        if (implementation.beforeTool) beforeTool = implementation.beforeTool
        return implementation
      }
    }
    let interactive = true
    const approval: PiApprovalContext = {
      sessionId: origin.sessionId,
      workspacePath: '/tmp',
      agentDataPath: '/tmp',
      additionalReadOnlyRoots: [],
      getInteractionState: () => ({ currentTurn: interactive ? 'interactive' : 'headless', userResponse: 'stream' }),
      getPermissionMode: () => 'default',
      isDisabled: () => false
    }
    const registration = createCoordinatorTools(scope === 'project')
    createDurableCoordinatorTools(
      native as unknown as Parameters<typeof createDurableCoordinatorTools>[0],
      {
        agentId: origin.agentId,
        sessionId: origin.sessionId,
        contextId: origin.contextId,
        getNativeRootThreadId: () => origin.nativeRoot,
        readSubmission: vi.fn().mockResolvedValue({
          type: 'input',
          status: 'placed',
          conversationId: origin.nativeRoot,
          requestId: origin.sourceRef
        })
      },
      approval,
      registration
    )
    const invoke = (tool: string, args: Record<string, unknown> = {}) => {
      const name = coordinatorToolRuntimeName(tool)
      const call = { id: 'call', name, arguments: args }
      return beforeTool(
        call,
        {
          conversationId: origin.nativeRoot,
          taskId: 'tool',
          snapshot: async () => ({
            run: { inputs: ['native-input'] },
            tools: [{ taskId: 'tool', callId: call.id, name, status: 'pending' }]
          }),
          memo: async (_key: string, value: string) => value
        },
        { abortSignal: signal }
      )
    }
    await expect(invoke('list_work')).resolves.toBeUndefined()
    const denied = { block: expect.any(String) }
    await expect(invoke('cron', { action: 'runs' })).resolves.toBeUndefined()
    await expect(invoke('cron', { action: 'runs', input_id: 'absent' })).resolves.toMatchObject({
      block: expect.stringContaining('input_id')
    })
    if (workspaceId !== undefined) {
      await expect(invoke('reply')).resolves.toEqual(denied)
      await expect(invoke('send_to_user')).resolves.toBeUndefined()
      await expect(invoke('cron', { action: 'list' })).resolves.toEqual(denied)
      await expect(scheduleTool('cron').execute(origin, { action: 'list' }, signal)).resolves.toMatchObject({
        isError: true
      })
      return
    }
    await expect(invoke('cron', { action: 'list' })).resolves.toBeUndefined()
    interactive = false
    await expect(invoke('cron', { action: 'list' })).resolves.toEqual(denied)
    interactive = true
    await expect(invoke('cron', { action: 'list' })).resolves.toBeUndefined()
  })

  it('supports delay_seconds, ISO at (offset and local timezone), defaults, and deterministic replay on cron add', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const baseMs = Date.parse('2026-12-28T15:00:00.000Z')
    vi.setSystemTime(baseMs)
    try {
      const origin = seedCoordinatorTurn(fixture.db).next('delay-remind', '2 分钟后提醒我蓝杉回执 67')
      // Minimal reminder payload omitting owner, awareness, delivery, and timezone.
      const minimal = {
        execution: 'remind',
        instruction: '蓝杉回执 67',
        trigger: { kind: 'once', delay_seconds: 120 }
      }
      const first = await create(origin, minimal)
      expect(first.isError, first.output).toBeFalsy()
      const firstBody = JSON.parse(first.output) as {
        plan_id: string
        owner: string
        awareness: string
        delivery: string
        instruction: string
        trigger: { kind: 'once'; at: number }
      }
      expect(firstBody).toMatchObject({
        owner: 'global',
        awareness: 'lookup',
        delivery: 'always',
        instruction: '蓝杉回执 67',
        trigger: { kind: 'once', at: baseMs + 120_000 }
      })

      // Advancing clock before replaying the same delay_seconds request returns the identical plan deterministically.
      vi.setSystemTime(baseMs + 5_000)
      const replayed = await create(origin, minimal)
      expect(replayed.isError, replayed.output).toBeFalsy()
      expect(JSON.parse(replayed.output)).toMatchObject({
        plan_id: firstBody.plan_id,
        trigger: { kind: 'once', at: baseMs + 120_000 }
      })

      // A different delay_seconds on the same item conflicts cleanly.
      const conflicted = await create(origin, { ...minimal, trigger: { kind: 'once', delay_seconds: 180 } })
      expect(conflicted.isError).toBe(true)

      // ISO-8601 with explicit offset and local ISO resolved via timezone both convert to exact epoch ms.
      const isoOffset = await create(origin, {
        item: 2,
        execution: 'remind',
        instruction: '早会',
        timezone: 'Asia/Shanghai',
        trigger: { kind: 'once', at: '2026-12-30T09:00:00+08:00' }
      })
      expect(isoOffset.isError, isoOffset.output).toBeFalsy()
      expect(JSON.parse(isoOffset.output).trigger).toEqual({
        kind: 'once',
        at: Date.parse('2026-12-30T01:00:00.000Z')
      })

      const isoLocal = await create(origin, {
        item: 3,
        execution: 'remind',
        instruction: '午会',
        timezone: 'Asia/Shanghai',
        trigger: { kind: 'once', at: '2026-12-30T13:30:00' }
      })
      expect(isoLocal.isError, isoLocal.output).toBeFalsy()
      expect(JSON.parse(isoLocal.output).trigger).toEqual({
        kind: 'once',
        at: Date.parse('2026-12-30T05:30:00.000Z')
      })

      // Providing both delay_seconds and at, or date-only without time, is rejected.
      expect(
        (
          await create(origin, {
            item: 4,
            execution: 'remind',
            instruction: '无效',
            trigger: { kind: 'once', delay_seconds: 60, at: baseMs + 60_000 }
          })
        ).isError
      ).toBe(true)
      expect(
        (
          await create(origin, {
            item: 5,
            execution: 'remind',
            instruction: '无效日期',
            timezone: 'Asia/Shanghai',
            trigger: { kind: 'once', at: '2026-12-30' }
          })
        ).isError
      ).toBe(true)

      // Invalid calendar dates with offset (e.g. Feb 30) and nonexistent DST gap local times are rejected.
      expect(
        (
          await create(origin, {
            item: 6,
            execution: 'remind',
            instruction: '不存在的日期',
            trigger: { kind: 'once', at: '2027-02-30T10:00:00+08:00' }
          })
        ).isError
      ).toBe(true)
      expect(
        (
          await create(origin, {
            item: 7,
            execution: 'remind',
            instruction: '夏令时跳变空窗',
            timezone: 'America/New_York',
            trigger: { kind: 'once', at: '2027-03-14T02:30:00' }
          })
        ).isError
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes a plain top-level object JSON schema on schedule_request_delivery', () => {
    const tools: Array<{ name: string; parameters: Record<string, unknown> }> = []
    createPaScheduleDeliveryTools(
      {
        defineTool: (def: { name: string; parameters: Record<string, unknown> }) => {
          tools.push(def)
          return def
        },
        defineExtension: (ext: unknown) => ext,
        hook: () => ({}),
        ToolTask: {}
      } as never,
      {
        agentId: 'pa',
        sessionId: 'sess',
        contextId: 'ctx',
        getNativeRootThreadId: () => 'root',
        readSubmission: vi.fn()
      },
      {
        getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
        getPermissionMode: () => 'default',
        isDisabled: () => false
      },
      'global'
    )
    expect(tools).toHaveLength(1)
    expect(tools[0].parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['outcome']
    })
    expect(Object.keys(tools[0].parameters.properties as Record<string, unknown>).sort()).toEqual([
      'attachments',
      'message',
      'outcome'
    ])
  })
})
