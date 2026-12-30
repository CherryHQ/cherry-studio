import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { jobTable } from '@data/db/schemas/job'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { readMaterialPartsTx } from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { agentTaskJobHandler } from '../agentTaskJobHandler'
import { eligibleScheduledRunTx, finishManagedScheduleTurn, handoffRun } from '../paScheduleAdmission'
import { applyPaPlanChange } from '../paScheduleManagement'
import { listPaObservationSources, readPaObservationSource } from '../paScheduleObservation'
import { toPlanCard } from '../paSchedulePlans'
import { registerRunTx } from '../paScheduleRuns'
import { flushScheduledPublications } from '../paScheduleSettlement'

describe('PA scheduled observations', () => {
  const fixture = setupTestDatabase()
  let directory: string | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  it('blocks notify, discovery, code-mode and local tools while preserving readonly_notify', async () => {
    const ctx = {
      sessionId: 'session',
      workspacePath: '/workspace',
      agentDataPath: '/agent-data',
      additionalReadOnlyRoots: [],
      getInteractionState: () => ({
        currentTurn: 'headless' as const,
        userResponse: 'unavailable' as const,
        readonlyEventTurn: true
      }),
      getPermissionMode: () => 'bypassPermissions' as const,
      isDisabled: () => false,
      managedScheduleInitialization: true
    }
    const thread = runtimeId<'thread'>('observation')
    const { approvals } = createPiInteractionPorts({
      root: () => thread,
      approval: ctx,
      toolCallIdentity: async (call) => ({ toolCallId: call.key }),
      emit: vi.fn()
    })
    const authorize = (tool: string) =>
      approvals.authorize(
        { thread, key: callKeyOf(randomUUID()), tool, args: {}, nested: false, signal: new AbortController().signal },
        async () => false,
        (ask) => ask()
      )
    const notifications = ['mcp__schedules__notify', 'mcp__cherry-tools__notify']
    const names = [
      ...notifications,
      'tool_search',
      'codemode',
      'bash',
      'read',
      'write',
      'subagent',
      'mcp__files__read_file',
      'mcp__assistant-files__read_file',
      'mcp__untrusted__schedule_read_source',
      'schedule_record_observation',
      'schedule_previous_observation',
      'schedule_request_delivery'
    ]
    for (const name of names) await expect(authorize(name), name).resolves.toMatchObject({ kind: 'block' })
    await expect(authorize('schedule_read_source')).resolves.toMatchObject({ kind: 'granted' })
    ctx.managedScheduleInitialization = false
    for (const name of notifications) await expect(authorize(name), name).resolves.toMatchObject({ kind: 'granted' })
  })

  async function seedMonitor(workspaceId?: string) {
    directory = await mkdtemp(path.join(os.tmpdir(), 'pa-observation-'))
    const physical = path.join(directory, 'evidence.csv')
    await writeFile(physical, 'risk,A')
    MockApplicationUtils.setService('FileManager', { getPhysicalPath: () => physical })

    const origin = personalAssistantService.ensureGlobal()
    const { mainSessionId: sessionId, agentId } = workspaceId
      ? personalAssistantService.ensureProjectCoordinator(workspaceId)
      : origin
    const fileEntryId = randomUUID()
    fixture.db
      .insert(fileEntryTable)
      .values({
        id: fileEntryId,
        origin: 'internal',
        name: 'evidence',
        ext: 'csv',
        size: 6
      })
      .run()
    const sourceRef = 'source-input'
    insertAgentSessionMessages(fixture.db, {
      id: sourceRef,
      sessionId: origin.mainSessionId,
      role: 'user',
      status: 'success',
      data: {
        parts: [
          { type: 'text', text: 'Check the risk evidence.' },
          withCherryMeta(
            { type: 'file', url: 'file:///evidence.csv', mediaType: 'text/csv', filename: 'evidence.csv' },
            { fileEntryId }
          )
        ]
      }
    })
    fixture.db
      .insert(agentSessionMessageFileRefTable)
      .values({ sourceId: sourceRef, fileEntryId, role: 'attachment' })
      .run()
    const plan: PaPlan = {
      revision: 1,
      operationKey: 'create',
      intentDigest: 'fingerprint',
      originSessionId: origin.mainSessionId,
      originSourceRef: sourceRef,
      targetAuthoritySessionId: origin.mainSessionId,
      owner: workspaceId ? 'project' : 'global',
      workspaceId,
      targetWorkspaceId: workspaceId,
      ownerSessionId: sessionId,
      reportSessionId: origin.mainSessionId,
      execution: 'coordinate',
      targetSessionId: sessionId,
      targetAgentId: agentId,
      awareness: 'lookup',
      delivery: 'conditional',
      condition: 'Only new risk',
      instruction: 'Check the risk evidence.',
      timezone: 'Asia/Shanghai',
      observeOnCreate: true,
      sources: [{ ref: 'f1', name: 'evidence.csv', sessionId: origin.mainSessionId, sourceRef, fileEntryId }]
    }
    const taskId = jobScheduleService.create({
      type: 'agent.task',
      name: 'observation-fixture',
      trigger: { kind: 'interval', ms: 60_000 },
      catchUpPolicy: { kind: 'skip-missed' },
      jobInputTemplate: { paPlanId: 'fixture' },
      metadata: { paPlan: plan }
    }).id
    const wall = vi.spyOn(Date, 'now')
    function run(id: string, time: number, initialize = false, notice?: string) {
      wall.mockReturnValue(time)
      const turn = { sessionId, inputId: id + '-in', assistantMessageId: id + '-out' }
      insertAgentSessionMessages(fixture.db, [
        { id: turn.inputId, sessionId, role: 'user', status: 'success', data: {} },
        {
          id: turn.assistantMessageId,
          sessionId,
          parentId: turn.inputId,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'Risk A present.' },
              ...(notice
                ? [
                    {
                      type: 'dynamic-tool' as const,
                      toolName: 'schedule_request_delivery',
                      toolCallId: 'notify',
                      state: 'output-available' as const,
                      input: { outcome: 'notify', message: notice },
                      output: 'Staged'
                    }
                  ]
                : [])
            ]
          }
        }
      ])
      fixture.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId,
          planRevision: 1,
          targetSessionId: sessionId,
          inputMessageId: turn.inputId,
          assistantMessageId: turn.assistantMessageId,
          scheduledAt: time,
          startedAt: time,
          status: 'running',
          trigger: initialize ? 'manual' : 'schedule',
          ...(initialize && { operationId: id, operationKind: 'initialize' as const })
        })
        .run()
      return turn
    }
    const settle = (id: string, status: 'completed' | 'failed') =>
      fixture.db
        .update(agentTaskRunTable)
        .set({ status, finishedAt: Date.now() })
        .where(eq(agentTaskRunTable.id, id))
        .run()

    return { run, settle, sessionId, taskId, plan, sourceRef }
  }

  it.for(['queued', 'running', 'paused', 'completed'] as const)(
    'preserves a read-only initialization across edits without moving the timer (%s)',
    async (state, { onTestFinished }) => {
      const { taskId, sessionId, plan, run, settle } = await seedMonitor()
      BaseService.resetInstances()
      onTestFinished(() => BaseService.resetInstances())
      const manager = new JobManager()
      manager.registerHandler('agent.task', agentTaskJobHandler)
      vi.spyOn(manager, 'dispatch').mockResolvedValue(undefined)
      MockApplicationUtils.setService('JobManager', manager)
      MockApplicationUtils.setService('SchedulerService', {
        has: () => false,
        registerSchedule: () => ({ dispose: () => {} })
      })
      let originalId = plan.operationKey
      if (state === 'completed' || state === 'running') {
        run(originalId, 2000, true)
        if (state === 'completed') settle(originalId, 'completed')
      } else {
        const initial = fixture.db.transaction((tx) =>
          registerRunTx(tx, taskId, plan.revision, { kind: 'initialize', operationId: plan.operationKey })
        )
        originalId = initial!
        await handoffRun(originalId, taskId)
      }
      const at = Date.now() + 60_000
      jobScheduleService.setNextRun(taskId, at)
      const nextRun = new Date(at).toISOString()
      if (state === 'paused') applyPaPlanChange({ id: taskId, action: 'pause', expectedRevision: 1 }, () => true)
      const edit = (expectedRevision: number, instruction: string) =>
        applyPaPlanChange({ id: taskId, action: 'edit', expectedRevision, patch: { instruction } }, () => true)
      if (state === 'queued') {
        fixture.sqlite.exec(`CREATE TEMP TRIGGER reject_initialization BEFORE INSERT ON agent_task_run
          BEGIN SELECT RAISE(ABORT, 'initialization unavailable'); END`)
        try {
          expect(() => edit(1, 'Check all risks.')).toThrow()
        } finally {
          fixture.sqlite.exec('DROP TRIGGER reject_initialization')
        }
        expect(eligibleScheduledRunTx(fixture.db, sessionId)).toMatchObject({ plan: { revision: 1 } })
        expect(fixture.db.select().from(jobTable).all()).toHaveLength(1)
      }
      const updated = edit(1, 'Check all risks.')
      const original = agentTaskRunService.getManagedRunTx(fixture.db, originalId)
      expect(original).toMatchObject(
        state === 'running' || state === 'completed'
          ? { status: state }
          : { status: 'cancelled', reasonCode: 'plan-revised' }
      )
      expect(updated).toMatchObject({ revision: 2, nextRun, queuedCount: state === 'completed' ? 0 : 1 })
      if (state === 'completed') {
        expect(updated?.initialCheckFinishedAt).toBe(2000)
        expect(fixture.db.select().from(jobTable).all()).toHaveLength(0)
        return
      }
      expect(edit(2, 'Check all risks.')).toMatchObject({ revision: 2, nextRun, queuedCount: 1 })
      expect(edit(2, 'Check critical risks.')).toMatchObject({ revision: 3, nextRun, queuedCount: 1 })
      const [replacement] = fixture.db
        .select()
        .from(agentTaskRunTable)
        .where(eq(agentTaskRunTable.planRevision, 3))
        .all()
      expect(replacement).toMatchObject({ operationKind: 'initialize', status: 'queued' })
      await handoffRun(replacement.id, taskId)
      if (state === 'running') {
        expect(eligibleScheduledRunTx(fixture.db, sessionId)).toBeNull()
        settle(originalId, 'failed')
      }
      if (state === 'paused') {
        expect(eligibleScheduledRunTx(fixture.db, sessionId)).toBeNull()
        applyPaPlanChange({ id: taskId, action: 'resume', expectedRevision: 3 }, () => true)
      }
      expect(eligibleScheduledRunTx(fixture.db, sessionId)).toMatchObject({
        run: { id: replacement.id },
        plan: { revision: 3, instruction: 'Check critical risks.' }
      })
      expect(jobScheduleService.getById(taskId)).toMatchObject({ nextRun, lastRun: null })
    }
  )

  it.each(['ordinary', 'initialize', 'scheduled'])(
    'reads without writes and rejects cancellation or revocation before returning bytes (%s)',
    async (mode) => {
      const { run, taskId, plan, sourceRef } = await seedMonitor()
      if (mode === 'ordinary')
        jobScheduleService.update(taskId, { metadata: { paPlan: { ...plan, observeOnCreate: false } } })
      const turn = run('current', 1000, mode === 'initialize')
      const handle = createAssistantFileAttachmentHandle(plan.sources[0].fileEntryId!)
      expect(listPaObservationSources(turn)).toEqual([{ ref: handle, name: 'evidence.csv' }])
      const changes = fixture.sqlite.prepare('SELECT total_changes()').pluck()
      const before = changes.get()
      await expect(readPaObservationSource(turn, handle)).resolves.toBe('risk,A')
      await expect(readPaObservationSource(turn, 'f1')).resolves.toBe('risk,A')
      await expect(readPaObservationSource(turn, 'unselected')).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(changes.get()).toBe(before)

      const controller = new AbortController()
      const cancelled = readPaObservationSource(turn, 'f1', controller.signal)
      controller.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })

      const revoked = readPaObservationSource(turn, handle)
      fixture.db
        .delete(agentSessionMessageFileRefTable)
        .where(eq(agentSessionMessageFileRefTable.sourceId, sourceRef))
        .run()
      await expect(revoked).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
  )

  it('allows reading either position but rejects an ambiguous handle for the same file', async () => {
    const { run, plan, sourceRef, taskId } = await seedMonitor()
    const [source] = plan.sources
    const parts = readMaterialPartsTx(fixture.db, source.sessionId, sourceRef)
    replaceAgentSessionMessagePartsTx(fixture.db, {
      sessionId: source.sessionId,
      messageId: sourceRef,
      parts: [...parts, parts[1]],
      timestampMs: Date.now()
    })
    jobScheduleService.update(taskId, {
      metadata: { paPlan: { ...plan, sources: [source, { ...source, ref: 'f2' }] } }
    })
    const turn = run('initial', 1000, true)
    expect(listPaObservationSources(turn)).toEqual(['f1', 'f2'].map((ref) => ({ ref, name: source.name })))
    await expect(
      readPaObservationSource(turn, createAssistantFileAttachmentHandle(source.fileEntryId!))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(readPaObservationSource(turn, 'f2')).resolves.toBe('risk,A')
    await expect(readPaObservationSource(turn, 'f1')).resolves.toBe('risk,A')
  })

  it.each(['authorized', 'revoked'])(
    'rechecks access to a pending project notice on resume without a prior observation or read (%s)',
    async (access) => {
      const workspaceId = agentWorkspaceService.findOrCreateByPath(path.join(os.tmpdir(), 'pa-risks')).id
      personalAssistantService.enableProject({ workspaceId })
      const { run, sessionId, taskId, plan, sourceRef } = await seedMonitor(workspaceId)
      const notice = 'Risk B needs review'
      const current = run('second', 2000, false, notice)
      const db = fixture.db
      const saved = () => agentTaskRunService.getManagedRunTx(db, 'second')!
      expect(
        agentTaskRunService.requestManagedDeliveryTx(db, saved(), {
          kind: 'requested',
          callId: 'notify',
          text: notice,
          attachments: []
        })
      ).toBe(true)
      const change = (state: 'paused' | 'active') =>
        personalAssistantService.updateProject(workspaceId, {
          state,
          expectedRevision: personalAssistantService.resolveProject(workspaceId).revision
        })
      change('paused')
      expect(
        finishManagedScheduleTurn({
          sessionId,
          assistantMessageId: current.assistantMessageId,
          boundary: 'turn',
          status: 'success'
        })
      ).toBe(true)
      expect(saved()).toMatchObject({
        taskId,
        status: 'completed',
        report: 'pending',
        observedAt: null,
        observationRef: null
      })
      expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
      expect(saved().localPublicationId).toBeNull()
      expect(publications.conversation().entries).toEqual([])
      if (access === 'revoked') {
        db.delete(agentSessionMessageFileRefTable).where(eq(agentSessionMessageFileRefTable.sourceId, sourceRef)).run()
      }
      change('active')
      if (access === 'revoked') {
        expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
        expect(saved().localPublicationId).toBeNull()
        expect(publications.conversation().entries).toEqual([])
        return
      }
      expect(flushScheduledPublications(plan.reportSessionId)).toBe(true)
      expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
      expect(saved()).toMatchObject({
        reportSessionId: plan.reportSessionId,
        requestedDelivery: { publication: { sourceId: plan.originSourceRef, workspaceId } }
      })
      expect(publications.conversation().entries).toMatchObject([
        { id: saved().localPublicationId, kind: 'notice', workspaceId, text: notice }
      ])
    }
  )

  it('shows only the end of a completed initialization and leaves earlier run history intact', async () => {
    const { run, settle, taskId, plan, sourceRef } = await seedMonitor()
    const card = () => toPlanCard(fixture.db, jobScheduleService.getById(taskId)!, plan)
    run('initial-failed', 1000, true)
    settle('initial-failed', 'failed')
    run('ordinary', 2000)
    const legacy = { observedAt: 1950, observationRef: 'legacy-observation' }
    fixture.db.update(agentTaskRunTable).set(legacy).where(eq(agentTaskRunTable.id, 'ordinary')).run()
    settle('ordinary', 'completed')
    expect(card()).toMatchObject({ state: 'active', blocker: undefined, initialCheckFinishedAt: undefined })

    const late = run('initial-late', 3000, true)
    expect(
      finishManagedScheduleTurn({
        sessionId: late.sessionId,
        assistantMessageId: late.assistantMessageId,
        boundary: 'turn',
        status: 'success'
      })
    ).toBe(true)
    expect(card().initialCheckFinishedAt).toBe(3000)
    expect(agentTaskRunService.getManagedRunTx(fixture.db, 'ordinary')).toMatchObject(legacy)
    fixture.db
      .delete(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, sourceRef))
      .run()
    expect(card()).toMatchObject({ state: 'blocked', blocker: 'binding', initialCheckFinishedAt: undefined })
  })
})
