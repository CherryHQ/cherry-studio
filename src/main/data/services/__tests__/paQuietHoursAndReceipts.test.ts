import { resolve } from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { type AgentTaskRunOutcome, agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import {
  allowQuietHoursOverride,
  bufferQuietHoursItemTx,
  isWithinQuietHours,
  resetQuietHoursOverridesForTest
} from '@data/services/paQuietHours'
import { readPaQuietHoursTx, readPaSettings, updatePaSettings } from '@data/services/paSettings'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { applyPaPlanChange } from '@main/ai/agents/paScheduleManagement'
import { toPlanCard } from '@main/ai/agents/paSchedulePlans'
import { flushScheduledPublications, settleRunTx } from '@main/ai/agents/paScheduleSettlement'
import { onPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import { DEFAULT_PA_QUIET_HOURS } from '@shared/data/api/schemas/paSettings'

describe('PA Quiet Hours, Morning Briefs, Worktree Projection, and Plan Run Receipts', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    resetQuietHoursOverridesForTest()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    resetQuietHoursOverridesForTest()
  })

  describe('isWithinQuietHours & allowQuietHoursOverride', () => {
    it('evaluates overnight and same-day windows accurately across boundaries and timezones', () => {
      const overnight = { enabled: true, start: '23:00', end: '08:30' }
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-28T22:59:00Z'), 'UTC')).toBe(false)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-28T23:00:00Z'), 'UTC')).toBe(true)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-29T00:00:00Z'), 'UTC')).toBe(true)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-29T08:29:00Z'), 'UTC')).toBe(true)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-29T08:30:00Z'), 'UTC')).toBe(false)
      // 15:30 UTC is 23:30 Asia/Shanghai (inside overnight quiet window)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-28T15:30:00Z'), 'Asia/Shanghai')).toBe(true)
      // 01:00 UTC is 09:00 Asia/Shanghai (outside overnight quiet window)
      expect(isWithinQuietHours(overnight, Date.parse('2026-12-29T01:00:00Z'), 'Asia/Shanghai')).toBe(false)

      const sameDay = { enabled: true, start: '12:00', end: '14:00' }
      expect(isWithinQuietHours(sameDay, Date.parse('2026-12-28T11:59:00Z'), 'UTC')).toBe(false)
      expect(isWithinQuietHours(sameDay, Date.parse('2026-12-28T12:00:00Z'), 'UTC')).toBe(true)
      expect(isWithinQuietHours(sameDay, Date.parse('2026-12-28T13:59:00Z'), 'UTC')).toBe(true)
      expect(isWithinQuietHours(sameDay, Date.parse('2026-12-28T14:00:00Z'), 'UTC')).toBe(false)

      expect(
        isWithinQuietHours({ enabled: false, start: '23:00', end: '08:30' }, Date.parse('2026-12-29T02:00:00Z'), 'UTC')
      ).toBe(false)
      expect(
        isWithinQuietHours({ enabled: true, start: '23:00', end: '23:00' }, Date.parse('2026-12-28T23:00:00Z'), 'UTC')
      ).toBe(false)
    })

    it('enforces at most 3 immediate override alerts per rolling hour per source', () => {
      const t0 = Date.parse('2026-12-29T01:00:00Z')
      expect(allowQuietHoursOverride('schedule:s1', t0)).toBe(true)
      expect(allowQuietHoursOverride('schedule:s1', t0 + 60_000)).toBe(true)
      expect(allowQuietHoursOverride('schedule:s1', t0 + 120_000)).toBe(true)
      expect(allowQuietHoursOverride('schedule:s1', t0 + 180_000)).toBe(false)
      // Separate source has its own quota
      expect(allowQuietHoursOverride('schedule:s2', t0 + 180_000)).toBe(true)
      // After rolling hour expires for the first timestamp, one slot opens
      expect(allowQuietHoursOverride('schedule:s1', t0 + 60 * 60 * 1000)).toBe(true)
    })
  })

  describe('paSettings quietHours persistence and flush-on-disable', () => {
    it('reads defaults, persists quietHours without clobbering configuration, and flushes buffered items when disabled', async () => {
      const settingsHandler = personalAssistantHandlers['/pa/settings']
      expect(await settingsHandler.GET({})).toMatchObject({ quietHours: DEFAULT_PA_QUIET_HOURS })

      const enabled = await settingsHandler.PATCH({
        body: { permissionMode: 'acceptEdits', quietHours: { enabled: true, start: '23:00', end: '08:30' } }
      })
      expect(enabled).toMatchObject({
        quietHours: { enabled: true, start: '23:00', end: '08:30' },
        permissionMode: 'acceptEdits'
      })

      const global = pa.getGlobalBinding()!
      const agentRow = dbh.db.select().from(agentTable).where(eq(agentTable.id, global.agentId)).get()!
      expect(agentRow.configuration).toMatchObject({
        builtin_role: 'personal-assistant',
        permission_mode: 'acceptEdits',
        quiet_hours: { enabled: true, start: '23:00', end: '08:30' }
      })
      expect(readPaQuietHoursTx(dbh.db)).toEqual({ enabled: true, start: '23:00', end: '08:30' })

      // Buffer an item while quiet hours is enabled
      application.get('DbService').withWriteTx((tx) => {
        bufferQuietHoursItemTx(tx, global.mainSessionId, {
          id: 'item-1',
          title: 'Nightly build',
          text: 'Build #42 succeeded with 2 warnings',
          createdAt: Date.parse('2026-12-29T02:00:00Z')
        })
      })

      const broadcast = vi.fn()
      MockApplicationUtils.setService('WindowManager', { broadcast })
      vi.mocked(application.isReady).mockReturnValue(true)

      const disabled = updatePaSettings({ quietHours: { enabled: false, start: '23:00', end: '08:30' } })
      expect(disabled.quietHours).toEqual({ enabled: false, start: '23:00', end: '08:30' })
      expect(readPaSettings().permissionMode).toBe('acceptEdits')

      const changedEndpoints = broadcast.mock.calls.flatMap(([, effects]) =>
        Array.isArray(effects) ? (effects as Array<{ endpoint?: string }>).map((effect) => effect.endpoint) : []
      )
      expect(changedEndpoints).toContain('/pa/settings')
      expect(changedEndpoints).toContain('/pa/conversation')

      const convo = publications.conversation()
      const briefs = convo.entries.filter((entry) => entry.kind === 'notice' && entry.briefItems?.length)
      expect(briefs).toHaveLength(1)
      expect(briefs[0].briefItems).toEqual([
        {
          id: 'item-1',
          title: 'Nightly build',
          text: 'Build #42 succeeded with 2 warnings',
          createdAt: Date.parse('2026-12-29T02:00:00Z')
        }
      ])
    })
  })

  describe('scheduled publications and event wakeups during Quiet Hours', () => {
    it('buffers automatic schedule notices, respects notifyDuringQuietHours + anti-spam cap, never buffers manual runs, and drains into one Morning Brief', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const nightMs = Date.parse('2026-12-29T02:00:00Z')
      const morningMs = Date.parse('2026-12-29T09:00:00Z')
      vi.setSystemTime(nightMs)

      const owner = seedCoordinatorTurn(dbh.db)
      owner.next('origin', 'Monitor nightly metrics')
      updatePaSettings({ quietHours: { enabled: true, start: '23:00', end: '08:30' } })

      const plan: PaPlan = {
        revision: 1,
        operationKey: 'quiet-op',
        intentDigest: 'digest',
        originSessionId: owner.sessionId,
        originSourceRef: 'origin',
        targetAuthoritySessionId: owner.sessionId,
        owner: 'global',
        ownerSessionId: owner.sessionId,
        reportSessionId: owner.sessionId,
        execution: 'coordinate',
        targetSessionId: owner.sessionId,
        targetAgentId: owner.agentId,
        awareness: 'lookup',
        delivery: 'always',
        instruction: 'Check nightly server metrics',
        sources: [],
        timezone: 'UTC',
        observeOnCreate: false
      }
      const task = schedules.create({
        type: 'agent.task',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        metadata: { paPlan: plan },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      let seq = 0
      const seedCompletedRun = (text: string, manual = false) => {
        const id = `qh-run-${++seq}`
        const userMessageId = `${id}-in`
        const assistantMessageId = `${id}-out`
        const now = Date.now() + seq * 1_000
        insertAgentSessionMessages(dbh.db, [
          {
            id: userMessageId,
            sessionId: owner.sessionId,
            parentId: 'origin-reply',
            role: 'user',
            status: 'success',
            data: { parts: [] }
          },
          {
            id: assistantMessageId,
            sessionId: owner.sessionId,
            parentId: userMessageId,
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text }] }
          }
        ])
        application.get('DbService').withWriteTx((tx) => {
          runs.recordManagedQueuedTx(
            tx,
            {
              jobId: id,
              taskId: task.id,
              agentId: owner.agentId,
              trigger: manual ? 'manual' : 'schedule',
              scheduledAt: now,
              createdAt: now
            },
            {
              revision: plan.revision,
              targetSessionId: owner.sessionId,
              ...(manual && { operation: { kind: 'manual' as const, id: `op-${id}` } })
            }
          )
          runs.acceptManagedHandoffTx(tx, id, now)
          const queued = runs.getManagedRunTx(tx, id)!
          runs.claimManagedRunTx(tx, queued, { userMessageId, assistantMessageId }, now)
          runs.markManagedExecutionStartedTx(tx, id, userMessageId, now)
          const outcome: AgentTaskRunOutcome = {
            status: 'completed',
            reason: null,
            reasonCode: null,
            summary: null,
            startedAt: now,
            finishedAt: now,
            runSessionId: null,
            contextSource: null,
            contextReason: null
          }
          expect(settleRunTx(tx, id, outcome, assistantMessageId)).toBe(true)
        })
        return id
      }

      const paOutputs: Array<{ sessionId?: string }> = []
      const disposeOut = onPaOutput((ev) => paOutputs.push(ev))
      try {
        // 1) Automatic run during Quiet Hours is buffered, not published
        const auto1 = seedCompletedRun('CPU stayed under 40%')
        expect(flushScheduledPublications(owner.sessionId)).toBe(false)
        expect(paOutputs).toHaveLength(0)
        expect(runs.getManagedRunTx(dbh.db, auto1)).toMatchObject({
          report: 'none',
          reasonCode: 'quiet-hours-buffered'
        })
        // Still inside quiet hours: conversation() must NOT flush yet
        expect(publications.conversation().entries.filter((e) => e.kind === 'notice')).toHaveLength(0)

        // 2) Manual run during Quiet Hours always publishes immediately
        const manualRun = seedCompletedRun('Manual check: all services healthy', true)
        expect(flushScheduledPublications(owner.sessionId)).toBe(true)
        expect(paOutputs).toHaveLength(1)
        expect(runs.getManagedRunTx(dbh.db, manualRun)?.report).toBe('relayed')

        // 3) Plan with notifyDuringQuietHours: true publishes immediately up to 3/hour, then buffers the 4th
        schedules.update(task.id, { metadata: { paPlan: { ...plan, notifyDuringQuietHours: true } } })
        for (let i = 1; i <= 3; i++) {
          const id = seedCompletedRun(`Urgent alert #${i}`)
          expect(flushScheduledPublications(owner.sessionId)).toBe(true)
          expect(runs.getManagedRunTx(dbh.db, id)?.report).toBe('relayed')
        }
        const fourthId = seedCompletedRun('Urgent alert #4 (rate-limited)')
        expect(flushScheduledPublications(owner.sessionId)).toBe(false)
        expect(runs.getManagedRunTx(dbh.db, fourthId)).toMatchObject({
          report: 'none',
          reasonCode: 'quiet-hours-buffered'
        })

        // 4) Once Quiet Hours end, conversation() atomically drains buffered items into a single Morning Brief
        vi.setSystemTime(morningMs)
        const convo = publications.conversation()
        const briefs = convo.entries.filter((e) => e.kind === 'notice' && e.briefItems?.length)
        expect(briefs).toHaveLength(1)
        expect(briefs[0].createdAt).toBe(morningMs)
        expect(briefs[0].briefItems?.map((item) => item.id)).toEqual([auto1, fourthId])
        expect(briefs[0].briefItems?.map((item) => item.text)).toEqual([
          'CPU stayed under 40%',
          'Urgent alert #4 (rate-limited)'
        ])

        // Subsequent conversation() reads do not duplicate the brief
        const convoAgain = publications.conversation()
        expect(convoAgain.entries.filter((e) => e.briefItems?.length)).toHaveLength(1)
      } finally {
        disposeOut.dispose()
      }
    })

    it('buffers event-wake send_to_user notices during Quiet Hours without firing publishPaOutput', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // Use a 23:59-long same-day window or full coverage in local time by reading local hour
      const binding = pa.ensureGlobal()
      const now = Date.parse('2026-12-29T02:00:00Z')
      vi.setSystemTime(now)
      // Construct a quiet window guaranteed to include current local time
      const localHour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false }).format(new Date(now))
      const hourNum = Number(localHour === '24' ? '00' : localHour)
      const start = `${String((hourNum + 23) % 24).padStart(2, '0')}:00`
      const end = `${String((hourNum + 2) % 24).padStart(2, '0')}:00`
      updatePaSettings({ quietHours: { enabled: true, start, end } })

      const deliveryId = uuidv7()
      const contextId = uuidv7()
      const storeId = uuidv7()
      const turnRef = uuidv7()
      const nativeRoot = '9001'
      dbh.db
        .insert(agentDurableStoreTable)
        .values({ id: storeId, fileName: `${storeId}.sqlite`, state: 'bound' })
        .run()
      dbh.db
        .insert(agentSessionContextTable)
        .values({
          id: contextId,
          sessionId: binding.mainSessionId,
          runtimeKind: 'pi-durable',
          status: 'active',
          nativeThreadId: nativeRoot,
          durableStoreId: storeId
        })
        .run()
      const envelope: AgentSessionDeliveryEnvelope = {
        version: 1,
        wakeupKind: 'mcp-events',
        readonlyEventTurn: true,
        sender: { sessionId: binding.mainSessionId, agentId: binding.agentId },
        receiver: { sessionId: binding.mainSessionId, agentId: binding.agentId },
        replyPolicy: 'none',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date(now).toISOString()
      }
      insertAgentSessionMessages(dbh.db, [
        {
          id: deliveryId,
          sessionId: binding.mainSessionId,
          role: 'user',
          status: 'success',
          contextId,
          inputContextId: contextId,
          replyId: turnRef,
          data: { parts: [{ type: 'text', text: 'Event arrived' }] },
          delivery: envelope,
          deliveryStatus: 'delivering',
          deliveryTurnRef: turnRef,
          deliverySenderSessionId: binding.mainSessionId
        },
        {
          id: turnRef,
          sessionId: binding.mainSessionId,
          parentId: deliveryId,
          role: 'assistant',
          status: 'pending',
          contextId,
          data: { parts: [] }
        }
      ])

      MockApplicationUtils.setService('AgentSessionRuntimeService', {
        inspect: (sid: string) =>
          sid === binding.mainSessionId ? { status: 'active', assistantMessageId: turnRef } : undefined,
        getInteractionState: () => ({
          currentTurn: 'headless',
          userResponse: 'unavailable',
          readonlyEventTurn: true,
          autoApproveHeadlessTools: false
        })
      })
      MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })

      const origin = createTrustedTurn({
        agentId: binding.agentId,
        sessionId: binding.mainSessionId,
        contextId,
        nativeRoot,
        turnRef,
        sourceRef: deliveryId,
        headless: true,
        permission: { getMode: () => 'default' }
      })!
      expect(origin.isEventWake).toBe(true)

      const outputs: Array<{ sessionId?: string }> = []
      const disposeOut = onPaOutput((ev) => outputs.push(ev))
      try {
        const sendToUser = createCoordinatorTools().find((t) => t.name === 'send_to_user')!
        const res = await sendToUser.execute(
          origin,
          { message: 'Background deploy completed overnight', kind: 'notice' },
          new AbortController().signal
        )
        expect(res.isError).toBeFalsy()
        expect(JSON.parse(res.output)).toEqual({ bufferedForMorningBrief: true })
        expect(outputs).toHaveLength(0)

        // Disable quiet hours to flush the buffered event wakeup into the Morning Brief
        updatePaSettings({ quietHours: { enabled: false, start, end } })
        const briefs = publications.conversation().entries.filter((e) => e.briefItems?.length)
        expect(briefs).toHaveLength(1)
        expect(briefs[0].briefItems?.[0].text).toBe('Background deploy completed overnight')
      } finally {
        disposeOut.dispose()
      }
    })
  })

  describe('toPlanCard recentRuns & notifyDuringQuietHours projection', () => {
    it('projects up to 5 recent settled non-initialize runs in reverse-chronological order with deterministic outcomes and edits notifyDuringQuietHours', () => {
      const owner = seedCoordinatorTurn(dbh.db)
      owner.next('origin', 'Daily check')
      const plan: PaPlan = {
        revision: 1,
        operationKey: 'receipt-op',
        intentDigest: 'digest',
        originSessionId: owner.sessionId,
        originSourceRef: 'origin',
        targetAuthoritySessionId: owner.sessionId,
        owner: 'global',
        ownerSessionId: owner.sessionId,
        reportSessionId: owner.sessionId,
        execution: 'coordinate',
        targetSessionId: owner.sessionId,
        targetAgentId: owner.agentId,
        awareness: 'lookup',
        delivery: 'conditional',
        condition: 'Notify on anomaly',
        instruction: 'Check metrics',
        sources: [],
        timezone: 'UTC',
        observeOnCreate: false
      }
      const schedule = schedules.create({
        type: 'agent.task',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        metadata: { paPlan: plan },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      // Empty card omits recentRuns and notifyDuringQuietHours
      const emptyCard = toPlanCard(dbh.db, schedule, plan)
      expect(emptyCard).not.toHaveProperty('recentRuns')
      expect(emptyCard).not.toHaveProperty('notifyDuringQuietHours')

      // Toggle notifyDuringQuietHours via applyPaPlanChange
      MockApplicationUtils.setService('JobManager', {
        updateJobScheduleTx: (tx: typeof dbh.db, id: string, patch: Parameters<typeof schedules.updateTx>[2]) =>
          schedules.updateTx(tx, id, patch),
        syncJobScheduleTimerById: vi.fn()
      })
      const edited = applyPaPlanChange(
        { id: schedule.id, expectedRevision: 1, action: 'edit', patch: { notifyDuringQuietHours: true } },
        () => true
      )!
      expect(edited.notifyDuringQuietHours).toBe(true)
      expect(edited.revision).toBe(2)

      const base = Date.parse('2026-12-28T10:00:00Z')
      const longSummary = 'x'.repeat(150)
      const insertRun = (row: Partial<typeof agentTaskRunTable.$inferInsert> & { id: string; scheduledAt: number }) => {
        dbh.db
          .insert(agentTaskRunTable)
          .values({
            taskId: schedule.id,
            agentId: owner.agentId,
            trigger: 'schedule',
            status: 'completed',
            planRevision: 2,
            ...row
          })
          .run()
      }

      // Initialize run and active queued run must be excluded
      insertRun({
        id: 'r-init',
        operationKind: 'initialize',
        operationId: 'init-1',
        scheduledAt: base + 90_000,
        finishedAt: base + 90_000
      })
      insertRun({ id: 'r-queued', status: 'queued', scheduledAt: base + 95_000 })

      // 6 settled runs (oldest should be dropped by limit 5)
      insertRun({
        id: 'r-1-no-change',
        scheduledAt: base + 1000,
        finishedAt: base + 1000,
        reasonCode: 'condition-no-change'
      })
      insertRun({
        id: 'r-2-notified',
        scheduledAt: base + 2000,
        finishedAt: base + 2000,
        report: 'relayed',
        localPublicationId: 'pub-2',
        summary: `  ${longSummary}  `
      })
      insertRun({ id: 'r-3-work', scheduledAt: base + 3000, finishedAt: base + 3000, workRef: 'work-abc' })
      insertRun({
        id: 'r-4-quiet',
        scheduledAt: base + 4000,
        finishedAt: base + 4000,
        reasonCode: 'quiet-hours-buffered'
      })
      insertRun({
        id: 'r-5-failed',
        scheduledAt: base + 5000,
        finishedAt: base + 5000,
        status: 'skipped',
        reasonCode: 'condition-unavailable'
      })
      insertRun({ id: 'r-6-missed', trigger: 'missed', status: 'missed', scheduledAt: base + 6000, finishedAt: null })

      const updatedSchedule = schedules.getById(schedule.id)!
      const card = toPlanCard(dbh.db, updatedSchedule, { ...plan, revision: 2, notifyDuringQuietHours: true })
      expect(card.recentRuns).toEqual([
        { id: 'r-6-missed', at: base + 6000, outcome: 'missed' },
        { id: 'r-5-failed', at: base + 5000, outcome: 'failed' },
        { id: 'r-4-quiet', at: base + 4000, outcome: 'quiet_hours' },
        { id: 'r-3-work', at: base + 3000, outcome: 'dispatched_work', workRef: 'work-abc' },
        { id: 'r-2-notified', at: base + 2000, outcome: 'notified', summary: 'x'.repeat(120) }
      ])

      // Verify no_change mapping directly when within top 5
      dbh.db.delete(agentTaskRunTable).where(eq(agentTaskRunTable.id, 'r-6-missed')).run()
      const cardWithNoChange = toPlanCard(dbh.db, updatedSchedule, {
        ...plan,
        revision: 2,
        notifyDuringQuietHours: true
      })
      expect(cardWithNoChange.recentRuns?.at(-1)).toEqual({
        id: 'r-1-no-change',
        at: base + 1000,
        outcome: 'no_change'
      })
    })
  })

  describe('AssistantPublicationService worktree projection', () => {
    it('projects worktree metadata from assistant_work.environment_id + agent_workspace_environment', () => {
      const owner = seedCoordinatorTurn(dbh.db)
      const turn = owner.next('req-wt', 'Implement feature in worktree')
      publications.recordInputTx(dbh.db, turn.sessionId, 'req-wt')

      const workspace = agentWorkspaceService.findOrCreateByPath(resolve('test', 'repo-wt'))
      const workerAgentId = 'worker-wt'
      const workerSessionId = 'worker-sess-wt'
      dbh.db
        .insert(agentTable)
        .values({
          id: workerAgentId,
          type: 'pi-durable',
          name: 'Code Worker',
          instructions: '',
          orderKey: 'a2'
        })
        .run()
      dbh.db
        .insert(agentSessionTable)
        .values({
          id: workerSessionId,
          workspaceId: workspace.id,
          agentId: workerAgentId,
          name: 'Worktree worker',
          purpose: 'worker',
          orderKey: 'a0'
        })
        .run()

      const envId = uuidv7()
      const envPath = resolve('test', 'repo-wt-branch')
      dbh.db
        .insert(agentWorkspaceEnvironmentTable)
        .values({
          id: envId,
          workspaceId: workspace.id,
          name: 'feat-wt',
          path: envPath,
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree',
          provisionerStateJson: JSON.stringify({
            repoRoot: workspace.path,
            branch: 'cherry/feat-wt',
            baseRef: 'main'
          }),
          releasedAt: null
        })
        .run()

      const deliveryId = uuidv7()
      const envelope: AgentSessionDeliveryEnvelope = {
        version: 1,
        coordinated: true,
        sender: { sessionId: owner.sessionId, agentId: owner.agentId },
        receiver: { sessionId: workerSessionId, agentId: workerAgentId },
        receiverSnapshot: { agentName: 'Code Worker', sessionName: 'Worktree worker' },
        replyPolicy: 'completion',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString()
      }
      insertAgentSessionMessages(dbh.db, {
        id: deliveryId,
        sessionId: workerSessionId,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Work in isolated worktree' }] },
        delivery: envelope,
        deliveryStatus: 'accepted',
        deliverySenderSessionId: owner.sessionId
      })
      dbh.db
        .insert(assistantWorkTable)
        .values({
          deliveryId,
          workRef: 'work-wt-1',
          revision: 1,
          ownerSessionId: owner.sessionId,
          sourceId: 'req-wt',
          item: 1,
          fingerprint: 'fp-wt',
          title: 'Worktree task',
          sessionId: workerSessionId,
          agentId: workerAgentId,
          workspaceId: workspace.id,
          environmentId: envId
        })
        .run()

      const card = publications.work('work-wt-1')
      expect(card.worktree).toEqual({
        environmentId: envId,
        sessionId: workerSessionId,
        path: envPath,
        repoRoot: workspace.path,
        branch: 'cherry/feat-wt',
        baseRef: 'main',
        releasedAt: null
      })

      // Released timestamp and malformed provisionerStateJson are handled safely
      const releasedAt = Date.parse('2026-12-29T10:00:00Z')
      dbh.db
        .update(agentWorkspaceEnvironmentTable)
        .set({ releasedAt, provisionerStateJson: '{bad-json' })
        .where(eq(agentWorkspaceEnvironmentTable.id, envId))
        .run()

      const releasedCard = publications.work('work-wt-1')
      expect(releasedCard.worktree).toEqual({
        environmentId: envId,
        sessionId: workerSessionId,
        path: envPath,
        releasedAt
      })
    })
  })
})
