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
import { appStateTable } from '@data/db/schemas/appState'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { type AgentTaskRunOutcome, agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import {
  allowQuietHoursOverride,
  bufferQuietHoursItemTx,
  deletePaEventSubscriptionState,
  flushQuietHoursBriefsTx,
  getAllPaEventSubscriptionStates,
  getPaEventSubscriptionState,
  hasBufferedQuietHoursItemsTx,
  hasHandledEventWakeDelivery,
  isWithinQuietHours,
  listQuietHoursBriefEntriesTx,
  PA_MCP_EVENTS_STATE_KEY,
  recordPaEventSubscriptionReceipt,
  resetQuietHoursOverridesForTest,
  scheduleQuietHoursFlush,
  setPaEventSubscriptionNotifyDuringQuietHours
} from '@data/services/paQuietHours'
import { readPaQuietHoursTx, readPaSettings, updatePaSettings } from '@data/services/paSettings'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { reconcilePaQuietHoursRuntime } from '@main/ai/agents/paQuietHoursRuntime'
import { applyPaPlanChange } from '@main/ai/agents/paScheduleManagement'
import { toPlanCard } from '@main/ai/agents/paSchedulePlans'
import {
  flushScheduledPublications,
  PA_SCHEDULE_DELIVERY_TOOL,
  settleRunTx
} from '@main/ai/agents/paScheduleSettlement'
import { onPaOutput } from '@main/ai/agentSession/coordinatorEvents'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import { saveMessageWithDeferredToolMedia } from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { WindowType } from '@main/core/window/types'
import { aiHandlers } from '@main/ipc/handlers/ai'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import { ErrorCode } from '@shared/data/api/errors'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import { DEFAULT_PA_QUIET_HOURS } from '@shared/data/api/schemas/paSettings'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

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
      const nightMs = new Date(2026, 11, 29, 2, 0, 0).getTime()
      const morningMs = new Date(2026, 11, 29, 9, 0, 0).getTime()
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

        // 4) Once Quiet Hours end, GET conversation() stays pure read-only; runtime reconciliation drains into one Morning Brief
        vi.setSystemTime(morningMs)
        expect(publications.conversation().entries.filter((e) => e.briefItems?.length)).toHaveLength(0)
        expect(hasBufferedQuietHoursItemsTx(dbh.db, owner.sessionId)).toBe(true)

        const outputsBeforeFlush = paOutputs.length
        expect(reconcilePaQuietHoursRuntime(owner.sessionId)).toBe(true)
        expect(paOutputs.length).toBe(outputsBeforeFlush + 1)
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

    it('preserves scheduled run attachments in Quiet Hours Morning Brief entries and briefItems', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const nightMs = new Date(2026, 11, 29, 2, 0, 0).getTime()
      const morningMs = new Date(2026, 11, 29, 9, 0, 0).getTime()
      vi.setSystemTime(nightMs)

      const owner = seedCoordinatorTurn(dbh.db)
      owner.next('origin', 'Generate nightly PDF report')
      updatePaSettings({ quietHours: { enabled: true, start: '23:00', end: '08:30' } })

      const plan: PaPlan = {
        revision: 1,
        operationKey: 'quiet-att-op',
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
        condition: 'Report is generated',
        instruction: 'Generate nightly summary PDF',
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

      const runId = 'qh-att-run-1'
      const userMessageId = `${runId}-in`
      const assistantMessageId = `${runId}-out`
      const fileEntryId = uuidv7()
      const callId = 'call-schedule-att-1'

      dbh.db
        .insert(fileEntryTable)
        .values({
          id: fileEntryId,
          origin: 'internal',
          name: 'nightly-report',
          ext: 'pdf',
          size: 2048,
          cleanupPolicy: 'manual'
        })
        .run()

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
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolName: PA_SCHEDULE_DELIVERY_TOOL,
                toolCallId: callId,
                state: 'output-available',
                input: { message: 'Nightly report attached', attachments: [fileEntryId] },
                output: { queued: true }
              }
            ]
          }
        }
      ])

      dbh.db
        .insert(agentSessionMessageFileRefTable)
        .values({ sourceId: assistantMessageId, fileEntryId, role: 'attachment' })
        .run()

      application.get('DbService').withWriteTx((tx) => {
        runs.recordManagedQueuedTx(
          tx,
          {
            jobId: runId,
            taskId: task.id,
            agentId: owner.agentId,
            trigger: 'schedule',
            scheduledAt: nightMs,
            createdAt: nightMs
          },
          { revision: plan.revision, targetSessionId: owner.sessionId }
        )
        runs.acceptManagedHandoffTx(tx, runId, nightMs)
        const queued = runs.getManagedRunTx(tx, runId)!
        runs.claimManagedRunTx(tx, queued, { userMessageId, assistantMessageId }, nightMs)
        runs.markManagedExecutionStartedTx(tx, runId, userMessageId, nightMs)
        const claimed = runs.getManagedRunTx(tx, runId)!
        expect(
          runs.requestManagedDeliveryTx(tx, claimed, {
            kind: 'requested',
            text: 'Nightly report attached',
            attachments: [fileEntryId],
            callId
          })
        ).toBe(true)
        const outcome: AgentTaskRunOutcome = {
          status: 'completed',
          reason: null,
          reasonCode: null,
          summary: null,
          startedAt: nightMs,
          finishedAt: nightMs,
          runSessionId: null,
          contextSource: null,
          contextReason: null
        }
        expect(settleRunTx(tx, runId, outcome, assistantMessageId)).toBe(true)
      })

      expect(flushScheduledPublications(owner.sessionId)).toBe(false)
      expect(runs.getManagedRunTx(dbh.db, runId)?.reasonCode).toBe('quiet-hours-buffered')

      vi.setSystemTime(morningMs)
      expect(publications.conversation().entries.filter((e) => e.briefItems?.length)).toHaveLength(0)
      expect(reconcilePaQuietHoursRuntime(owner.sessionId)).toBe(true)
      const briefs = publications.conversation().entries.filter((e) => e.briefItems?.length)
      expect(briefs).toHaveLength(1)
      const expectedAttachment = {
        fileEntryId,
        name: 'nightly-report.pdf',
        mediaType: 'application/pdf'
      }
      expect(briefs[0].attachments).toEqual([expectedAttachment])
      expect(briefs[0].briefItems?.[0].attachments).toEqual([expectedAttachment])
    })

    it('uses local timezone consistently for scheduled plans with timezone UTC and opposite-offset timezones so conversation() does not prematurely flush', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const localNightMs = new Date(2026, 11, 29, 2, 0, 0).getTime()
      vi.setSystemTime(localNightMs)

      const owner = seedCoordinatorTurn(dbh.db)
      owner.next('origin', 'Timezone consistency check')
      updatePaSettings({ quietHours: { enabled: true, start: '23:00', end: '08:30' } })

      // Pick both UTC and a timezone guaranteed to be daytime while local clock is 02:00.
      const altTimeZone = isWithinQuietHours(
        { enabled: true, start: '23:00', end: '08:30' },
        localNightMs,
        'Pacific/Kiritimati'
      )
        ? 'Pacific/Honolulu'
        : 'Pacific/Kiritimati'

      for (const [idx, planTimeZone] of ['UTC', altTimeZone].entries()) {
        const plan: PaPlan = {
          revision: 1,
          operationKey: `tz-op-${idx}`,
          intentDigest: 'digest',
          originSessionId: owner.sessionId,
          originSourceRef: 'origin',
          targetAuthoritySessionId: owner.sessionId,
          owner: 'global',
          ownerSessionId: owner.sessionId,
          reportSessionId: owner.sessionId,
          execution: 'remind',
          targetSessionId: owner.sessionId,
          targetAgentId: owner.agentId,
          awareness: 'lookup',
          delivery: 'always',
          instruction: `Reminder in ${planTimeZone}`,
          sources: [],
          timezone: planTimeZone,
          observeOnCreate: false
        }
        const task = schedules.create({
          type: 'agent.task',
          name: `tz-plan-${idx}`,
          trigger: { kind: 'interval', ms: 60_000 },
          jobInputTemplate: {},
          metadata: { paPlan: plan },
          catchUpPolicy: { kind: 'skip-missed' }
        })
        const runId = `tz-run-${idx}`
        application.get('DbService').withWriteTx((tx) => {
          runs.recordManagedQueuedTx(
            tx,
            {
              jobId: runId,
              taskId: task.id,
              agentId: owner.agentId,
              trigger: 'schedule',
              scheduledAt: localNightMs + idx * 1000,
              createdAt: localNightMs + idx * 1000
            },
            { revision: plan.revision, targetSessionId: owner.sessionId }
          )
          runs.writeManagedOutcomeTx(tx, runs.getManagedRunTx(tx, runId)!, {
            status: 'completed',
            finishedAt: localNightMs + idx * 1000,
            reasonCode: null,
            requestedDelivery: { kind: 'reminder', text: plan.instruction, attachments: [] },
            report: 'pending',
            reportSessionId: owner.sessionId
          })
        })
        expect(flushScheduledPublications(owner.sessionId)).toBe(false)
        expect(runs.getManagedRunTx(dbh.db, runId)?.reasonCode).toBe('quiet-hours-buffered')
      }

      // While local clock is still 02:00 (inside 23:00-08:30), conversation() must NOT flush buffered items.
      expect(publications.conversation().entries.filter((e) => e.briefItems?.length)).toHaveLength(0)
      expect(hasBufferedQuietHoursItemsTx(dbh.db, owner.sessionId)).toBe(true)
    })

    it('auto-flushes buffered quiet-hours items via scheduleQuietHoursFlush when quietHours.end arrives', () => {
      vi.useFakeTimers()
      const localNightMs = new Date(2026, 11, 29, 2, 0, 0).getTime()
      vi.setSystemTime(localNightMs)

      const owner = seedCoordinatorTurn(dbh.db)
      owner.next('origin', 'Auto-flush reminder')
      updatePaSettings({ quietHours: { enabled: true, start: '23:00', end: '08:30' } })

      const plan: PaPlan = {
        revision: 1,
        operationKey: 'auto-flush-op',
        intentDigest: 'digest',
        originSessionId: owner.sessionId,
        originSourceRef: 'origin',
        targetAuthoritySessionId: owner.sessionId,
        owner: 'global',
        ownerSessionId: owner.sessionId,
        reportSessionId: owner.sessionId,
        execution: 'remind',
        targetSessionId: owner.sessionId,
        targetAgentId: owner.agentId,
        awareness: 'lookup',
        delivery: 'always',
        instruction: 'Morning standup notes ready',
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
      const runId = 'auto-flush-run-1'
      application.get('DbService').withWriteTx((tx) => {
        runs.recordManagedQueuedTx(
          tx,
          {
            jobId: runId,
            taskId: task.id,
            agentId: owner.agentId,
            trigger: 'schedule',
            scheduledAt: localNightMs,
            createdAt: localNightMs
          },
          { revision: plan.revision, targetSessionId: owner.sessionId }
        )
        runs.writeManagedOutcomeTx(tx, runs.getManagedRunTx(tx, runId)!, {
          status: 'completed',
          finishedAt: localNightMs,
          reasonCode: null,
          requestedDelivery: { kind: 'reminder', text: plan.instruction, attachments: [] },
          report: 'pending',
          reportSessionId: owner.sessionId
        })
      })

      const paOutputs: Array<{ sessionId?: string }> = []
      const disposeOut = onPaOutput((ev) => paOutputs.push(ev))
      try {
        expect(flushScheduledPublications(owner.sessionId)).toBe(false)
        expect(hasBufferedQuietHoursItemsTx(dbh.db, owner.sessionId)).toBe(true)

        // Advance to 08:00 local (still inside quiet hours)
        vi.advanceTimersByTime(6 * 60 * 60 * 1000)
        expect(paOutputs).toHaveLength(0)
        expect(hasBufferedQuietHoursItemsTx(dbh.db, owner.sessionId)).toBe(true)

        // Advance past 08:30:01 local -> auto-flush timer fires and publishes Morning Brief without UI open
        vi.advanceTimersByTime(30 * 60 * 1000 + 1_000)
        expect(paOutputs).toHaveLength(1)
        expect(paOutputs[0]).toEqual({ sessionId: owner.sessionId })
        expect(hasBufferedQuietHoursItemsTx(dbh.db, owner.sessionId)).toBe(false)

        const briefs = publications.conversation().entries.filter((e) => e.briefItems?.length)
        expect(briefs).toHaveLength(1)
        expect(briefs[0].briefItems?.[0].text).toBe('Morning standup notes ready')

        // Direct scheduleQuietHoursFlush replaces any existing timer for the same session
        const firstCb = vi.fn()
        const secondCb = vi.fn()
        const quietWindow = { enabled: true, start: '23:00', end: '08:30' }
        scheduleQuietHoursFlush('sess-timer-replace', quietWindow, firstCb, localNightMs)
        scheduleQuietHoursFlush('sess-timer-replace', quietWindow, secondCb, localNightMs)
        vi.advanceTimersByTime(6.5 * 60 * 60 * 1000 + 1_000)
        expect(firstCb).not.toHaveBeenCalled()
        expect(secondCb).toHaveBeenCalledTimes(1)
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

  describe('MCP Event Subscription state, receipts, quiet-hours override, and DataApi handlers', () => {
    function buildLocalQuietWindow(nowMs: number) {
      const localHour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false }).format(new Date(nowMs))
      const hourNum = Number(localHour === '24' ? '00' : localHour)
      return {
        start: `${String((hourNum + 23) % 24).padStart(2, '0')}:00`,
        end: `${String((hourNum + 2) % 24).padStart(2, '0')}:00`
      }
    }

    function seedEventWakeTurn(opts: {
      sessionId: string
      agentId: string
      eventSubscriptionId: string
      nowMs: number
    }) {
      const deliveryId = uuidv7()
      const contextId = uuidv7()
      const storeId = uuidv7()
      const turnRef = uuidv7()
      const nativeRoot = `native-${deliveryId}`
      dbh.db
        .insert(agentDurableStoreTable)
        .values({ id: storeId, fileName: `${storeId}.sqlite`, state: 'bound' })
        .run()
      dbh.db
        .insert(agentSessionContextTable)
        .values({
          id: contextId,
          sessionId: opts.sessionId,
          runtimeKind: 'pi-durable',
          status: 'active',
          nativeThreadId: nativeRoot,
          durableStoreId: storeId
        })
        .run()
      const envelope: AgentSessionDeliveryEnvelope = {
        version: 1,
        wakeupKind: 'mcp-events',
        eventSubscriptionId: opts.eventSubscriptionId,
        readonlyEventTurn: true,
        sender: { sessionId: opts.sessionId, agentId: opts.agentId },
        receiver: { sessionId: opts.sessionId, agentId: opts.agentId },
        replyPolicy: 'none',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date(opts.nowMs).toISOString()
      }
      insertAgentSessionMessages(dbh.db, [
        {
          id: deliveryId,
          sessionId: opts.sessionId,
          role: 'user',
          status: 'success',
          contextId,
          inputContextId: contextId,
          replyId: turnRef,
          data: { parts: [{ type: 'text', text: 'Event arrived' }] },
          delivery: envelope,
          deliveryStatus: 'delivering',
          deliveryTurnRef: turnRef,
          deliverySenderSessionId: opts.sessionId
        },
        {
          id: turnRef,
          sessionId: opts.sessionId,
          parentId: deliveryId,
          role: 'assistant',
          status: 'pending',
          contextId,
          data: { parts: [] }
        }
      ])

      MockApplicationUtils.setService('AgentSessionRuntimeService', {
        inspect: (sid: string) =>
          sid === opts.sessionId ? { status: 'active', assistantMessageId: turnRef } : undefined,
        getInteractionState: () => ({
          currentTurn: 'headless',
          userResponse: 'unavailable',
          readonlyEventTurn: true,
          autoApproveHeadlessTools: false
        })
      })
      MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })

      const origin = createTrustedTurn({
        agentId: opts.agentId,
        sessionId: opts.sessionId,
        contextId,
        nativeRoot,
        turnRef,
        sourceRef: deliveryId,
        headless: true,
        permission: { getMode: () => 'default' }
      })!
      return { origin, deliveryId, turnRef }
    }

    it('persists notifyDuringQuietHours and receipt counters in app_state and safely handles deletion/malformed state', () => {
      const dbService = application.get('DbService')

      expect(getPaEventSubscriptionState(dbService, 'sub-1')).toEqual({
        notifyDuringQuietHours: false,
        receipt: { notifiedCount: 0, quietHoursCount: 0, suppressedCount: 0 }
      })

      setPaEventSubscriptionNotifyDuringQuietHours(dbService, 'sub-1', true, 1000)
      recordPaEventSubscriptionReceipt(dbService, 'sub-1', 'notified', 2000)
      recordPaEventSubscriptionReceipt(dbService, 'sub-1', 'quiet_hours', 3000)
      recordPaEventSubscriptionReceipt(dbService, 'sub-1', 'no_change', 4000)
      recordPaEventSubscriptionReceipt(dbService, 'sub-1', 'failed', 5000)

      expect(getPaEventSubscriptionState(dbService, 'sub-1')).toEqual({
        notifyDuringQuietHours: true,
        receipt: {
          lastTriggeredAt: 5000,
          lastOutcome: 'failed',
          notifiedCount: 1,
          quietHoursCount: 1,
          suppressedCount: 2
        }
      })

      expect(Object.keys(getAllPaEventSubscriptionStates(dbService))).toEqual(['sub-1'])

      expect(deletePaEventSubscriptionState(dbService, 'sub-1', 6000)).toBe(true)
      expect(deletePaEventSubscriptionState(dbService, 'sub-1', 6001)).toBe(false)
      expect(getPaEventSubscriptionState(dbService, 'sub-1')).toEqual({
        notifyDuringQuietHours: false,
        receipt: { notifiedCount: 0, quietHoursCount: 0, suppressedCount: 0 }
      })

      // Malformed JSON payload in app_state degrades safely to empty map.
      dbh.db
        .insert(appStateTable)
        .values({ key: PA_MCP_EVENTS_STATE_KEY, value: { subscriptions: 'bad-shape' }, createdAt: 1, updatedAt: 1 })
        .onConflictDoUpdate({
          target: appStateTable.key,
          set: { value: { subscriptions: 'bad-shape' }, updatedAt: 2 }
        })
        .run()
      expect(getAllPaEventSubscriptionStates(dbService)).toEqual({})
    })

    it('enforces per-subscription quiet-hours override, hourly anti-spam cap, receipt counters, and timeline quietHoursOverrideSubscriptionId projection', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const now = Date.parse('2026-12-29T02:00:00Z')
      vi.setSystemTime(now)
      const { start, end } = buildLocalQuietWindow(now)

      const binding = pa.ensureGlobal()
      const dbService = application.get('DbService')
      updatePaSettings({ quietHours: { enabled: true, start, end } })

      const subId = 'sub-override-1'
      const sendToUser = createCoordinatorTools().find((t) => t.name === 'send_to_user')!
      const outputs: Array<{ sessionId?: string }> = []
      const disposeOut = onPaOutput((ev) => outputs.push(ev))

      try {
        // 1) Default (notifyDuringQuietHours = false): buffers into Morning Brief and increments quietHoursCount
        const turn1 = seedEventWakeTurn({
          sessionId: binding.mainSessionId,
          agentId: binding.agentId,
          eventSubscriptionId: subId,
          nowMs: now
        })
        expect(turn1.origin.isEventWake).toBe(true)
        expect(turn1.origin.eventSubscriptionId).toBe(subId)

        const bufferedRes = await sendToUser.execute(
          turn1.origin,
          { message: 'Buffered alert', kind: 'notice' },
          new AbortController().signal
        )
        expect(bufferedRes.isError).toBeFalsy()
        expect(JSON.parse(bufferedRes.output)).toEqual({ bufferedForMorningBrief: true })
        expect(outputs).toHaveLength(0)
        expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
          lastOutcome: 'quiet_hours',
          notifiedCount: 0,
          quietHoursCount: 1,
          suppressedCount: 0
        })

        // 2) Enable notifyDuringQuietHours: delivers immediately up to 3/hour, tagging quietHoursOverrideSubscriptionId
        setPaEventSubscriptionNotifyDuringQuietHours(dbService, subId, true, now + 1000)

        for (let i = 1; i <= 3; i++) {
          const ts = now + i * 60_000
          vi.setSystemTime(ts)
          const turn = seedEventWakeTurn({
            sessionId: binding.mainSessionId,
            agentId: binding.agentId,
            eventSubscriptionId: subId,
            nowMs: ts
          })
          const res = await sendToUser.execute(
            turn.origin,
            { message: `Urgent event #${i}`, kind: 'notice' },
            new AbortController().signal
          )
          expect(res.isError).toBeFalsy()
          const parsed = JSON.parse(res.output) as { pa?: { quietHoursOverrideSubscriptionId?: string } }
          expect(parsed.pa?.quietHoursOverrideSubscriptionId).toBe(subId)

          if (i === 1) {
            saveMessageWithDeferredToolMedia({
              sessionId: binding.mainSessionId,
              message: {
                id: turn.turnRef,
                role: 'assistant',
                status: 'success',
                data: {
                  parts: [
                    {
                      type: 'dynamic-tool',
                      toolName: 'mcp__workspace__send_to_user',
                      toolCallId: `call-qh-override-${i}`,
                      state: 'output-available',
                      input: { message: `Urgent event #${i}`, kind: 'notice' },
                      output: parsed
                    }
                  ]
                }
              }
            })
          }
        }

        expect(outputs).toHaveLength(3)
        expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
          lastOutcome: 'notified',
          notifiedCount: 3,
          quietHoursCount: 1,
          suppressedCount: 0
        })

        // Timeline projection carries quietHoursOverrideSubscriptionId for 1-click mute UI
        const convo = publications.conversation()
        const overrideEntry = convo.entries.find((entry) => entry.text === 'Urgent event #1')
        expect(overrideEntry?.quietHoursOverrideSubscriptionId).toBe(subId)

        // 3) 4th override within rolling hour is rate-limited by allowQuietHoursOverride and falls back to buffer
        const ts4 = now + 4 * 60_000
        vi.setSystemTime(ts4)
        const turn4 = seedEventWakeTurn({
          sessionId: binding.mainSessionId,
          agentId: binding.agentId,
          eventSubscriptionId: subId,
          nowMs: ts4
        })
        const cappedRes = await sendToUser.execute(
          turn4.origin,
          { message: 'Urgent event #4 (capped)', kind: 'notice' },
          new AbortController().signal
        )
        expect(cappedRes.isError).toBeFalsy()
        expect(JSON.parse(cappedRes.output)).toEqual({ bufferedForMorningBrief: true })
        expect(outputs).toHaveLength(3)
        expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
          lastOutcome: 'quiet_hours',
          notifiedCount: 3,
          quietHoursCount: 2,
          suppressedCount: 0
        })

        // 4) Outside quiet hours: delivers immediately without quietHoursOverrideSubscriptionId, increments notifiedCount
        updatePaSettings({ quietHours: { enabled: false, start, end } })
        const ts5 = now + 5 * 60_000
        vi.setSystemTime(ts5)
        const turn5 = seedEventWakeTurn({
          sessionId: binding.mainSessionId,
          agentId: binding.agentId,
          eventSubscriptionId: subId,
          nowMs: ts5
        })
        const daytimeRes = await sendToUser.execute(
          turn5.origin,
          { message: 'Daytime event notice', kind: 'notice' },
          new AbortController().signal
        )
        expect(daytimeRes.isError).toBeFalsy()
        const daytimeParsed = JSON.parse(daytimeRes.output) as { pa?: { quietHoursOverrideSubscriptionId?: string } }
        expect(daytimeParsed.pa?.quietHoursOverrideSubscriptionId).toBeUndefined()
        expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
          lastOutcome: 'notified',
          notifiedCount: 4,
          quietHoursCount: 2,
          suppressedCount: 0
        })
      } finally {
        disposeOut.dispose()
      }
    })

    it('handles GET and PATCH /pa/event-subscriptions via DataApi and unsubscribe via IpcApi with PA ownership checks and state cleanup', async () => {
      const listHandler = personalAssistantHandlers['/pa/event-subscriptions'].GET
      const patchHandler = personalAssistantHandlers['/pa/event-subscriptions/:id'].PATCH
      const unsubscribeHandler = aiHandlers['ai.personal_assistant.event_subscriptions.unsubscribe']
      MockApplicationUtils.setService('WindowManager', {
        getWindowType: () => WindowType.Main,
        getWindow: () => ({ webContents: { isDestroyed: () => false } })
      })

      // Unauthorized sender is rejected on IpcApi unsubscribe
      await expect(unsubscribeHandler({ subscriptionId: 'sub-a' }, { senderId: null })).rejects.toMatchObject({
        code: IpcErrorCode.FORBIDDEN_SENDER
      })

      // Before global PA binding exists, GET returns [] and PATCH/unsubscribe return NOT_FOUND / VALIDATION_FAILED
      expect(await listHandler({})).toEqual([])
      await expect(
        patchHandler({ params: { id: 'sub-a' }, body: { notifyDuringQuietHours: true } })
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
      await expect(unsubscribeHandler({ subscriptionId: 'sub-a' }, { senderId: 'main-win' })).rejects.toMatchObject({
        code: IpcErrorCode.VALIDATION_FAILED
      })

      const binding = pa.ensureGlobal()
      const dbService = application.get('DbService')

      const subscriptionsStore: McpEventSubscriptionSummary[] = [
        {
          id: 'sub-pa-1',
          scope: 'session',
          agentId: binding.agentId,
          sessionId: binding.mainSessionId,
          serverId: 'srv-github',
          serverName: 'GitHub MCP',
          eventName: 'pr.opened',
          deliveryMode: 'push',
          lifecycle: 'persistent',
          expiresAt: null,
          debounceMs: 3000,
          instruction: 'Notify on PRs',
          reuseSession: true,
          permissionProfile: 'readonly_notify',
          consecutiveAutoFires: 0,
          status: 'active',
          lastError: null,
          lastErrorCode: null,
          lastFiredAt: null,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000
        },
        {
          id: 'sub-other-1',
          scope: 'session',
          agentId: 'other-agent-id',
          sessionId: 'other-session-id',
          serverId: 'srv-github',
          serverName: 'GitHub MCP',
          eventName: 'issue.created',
          deliveryMode: 'push',
          lifecycle: 'persistent',
          expiresAt: null,
          debounceMs: 3000,
          instruction: 'Other agent watch',
          reuseSession: false,
          permissionProfile: 'readonly_notify',
          consecutiveAutoFires: 0,
          status: 'active',
          lastError: null,
          lastErrorCode: null,
          lastFiredAt: null,
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_001_000
        }
      ]

      const deleteMock = vi.fn((id: string, ownership?: { agentId?: string }) => {
        const idx = subscriptionsStore.findIndex(
          (item) => item.id === id && (!ownership?.agentId || item.agentId === ownership.agentId)
        )
        if (idx < 0) return false
        subscriptionsStore.splice(idx, 1)
        return true
      })

      MockApplicationUtils.setService('McpEventSubscriptionService', {
        listSubscriptions: (filter?: { agentId?: string }) =>
          subscriptionsStore.filter((item) => !filter?.agentId || item.agentId === filter.agentId),
        deleteSubscription: deleteMock
      })

      recordPaEventSubscriptionReceipt(dbService, 'sub-pa-1', 'notified', 1_700_000_123_000)

      // GET returns only PA-owned subscription merged with persisted state & receipt
      const items = await listHandler({})
      expect(items).toEqual([
        {
          id: 'sub-pa-1',
          serverId: 'srv-github',
          serverName: 'GitHub MCP',
          eventType: 'pr.opened',
          enabled: true,
          notifyDuringQuietHours: false,
          receipt: {
            lastTriggeredAt: 1_700_000_123_000,
            lastOutcome: 'notified',
            notifiedCount: 1,
            quietHoursCount: 0,
            suppressedCount: 0
          },
          createdAt: 1_700_000_000_000
        }
      ])

      // PATCH updates PA-owned subscription
      const patched = await patchHandler({ params: { id: 'sub-pa-1' }, body: { notifyDuringQuietHours: true } })
      expect(patched).toMatchObject({
        notifyDuringQuietHours: true,
        receipt: { notifiedCount: 1 }
      })

      // PATCH rejects another agent's subscription
      await expect(
        patchHandler({ params: { id: 'sub-other-1' }, body: { notifyDuringQuietHours: true } })
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })

      // Unsubscribe rejects another agent's subscription
      await expect(
        unsubscribeHandler({ subscriptionId: 'sub-other-1' }, { senderId: 'main-win' })
      ).rejects.toMatchObject({
        code: IpcErrorCode.VALIDATION_FAILED
      })
      expect(deleteMock).toHaveBeenCalledWith('sub-other-1', { agentId: binding.agentId })

      // Unsubscribe removes PA-owned subscription and clears persisted state
      await unsubscribeHandler({ subscriptionId: 'sub-pa-1' }, { senderId: 'main-win' })
      expect(deleteMock).toHaveBeenCalledWith('sub-pa-1', { agentId: binding.agentId })
      expect(await listHandler({})).toEqual([])
      expect(getAllPaEventSubscriptionStates(dbService)).toEqual({})
    })

    it('durably persists handled event-wake deliveries in app_state across restarts to prevent duplicate no_change counting', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const now = new Date(2026, 11, 29, 2, 0, 0).getTime()
      vi.setSystemTime(now)
      const { start, end } = buildLocalQuietWindow(now)

      const binding = pa.ensureGlobal()
      const dbService = application.get('DbService')
      updatePaSettings({ quietHours: { enabled: true, start, end } })

      const subId = 'sub-durable-handled-1'
      const sendToUser = createCoordinatorTools().find((t) => t.name === 'send_to_user')!
      const turn = seedEventWakeTurn({
        sessionId: binding.mainSessionId,
        agentId: binding.agentId,
        eventSubscriptionId: subId,
        nowMs: now
      })

      const res = await sendToUser.execute(
        turn.origin,
        { message: 'Quiet-hours alert persisted durably', kind: 'notice' },
        new AbortController().signal
      )
      expect(res.isError).toBeFalsy()
      expect(hasHandledEventWakeDelivery(dbService, turn.deliveryId)).toBe(true)

      // Simulate app restart clearing all in-memory state
      resetQuietHoursOverridesForTest()
      expect(hasHandledEventWakeDelivery(dbService, turn.deliveryId)).toBe(true)

      // Simulated terminal receipt check after restart must skip duplicate no_change recording
      if (!hasHandledEventWakeDelivery(dbService, turn.deliveryId)) {
        recordPaEventSubscriptionReceipt(dbService, subId, 'no_change', now + 1000, turn.deliveryId)
      }
      expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
        lastOutcome: 'quiet_hours',
        quietHoursCount: 1,
        suppressedCount: 0
      })

      // Unhandled delivery ID is recorded once and then marked handled durably
      const unhandledId = uuidv7()
      expect(hasHandledEventWakeDelivery(dbService, unhandledId)).toBe(false)
      recordPaEventSubscriptionReceipt(dbService, subId, 'no_change', now + 2000, unhandledId)
      resetQuietHoursOverridesForTest()
      expect(hasHandledEventWakeDelivery(dbService, unhandledId)).toBe(true)
      expect(getPaEventSubscriptionState(dbService, subId).receipt).toMatchObject({
        lastOutcome: 'no_change',
        quietHoursCount: 1,
        suppressedCount: 1
      })
    })

    it('does not mark a pending scheduled reminder as notified before local publication commits', () => {
      const owner = seedCoordinatorTurn(dbh.db)
      const origin = owner.next('pending-receipt', 'Remind me in 2 minutes')
      const now = Date.now()
      const plan: PaPlan = {
        revision: 1,
        operationKey: 'pending-reminder-op',
        intentDigest: 'pending-reminder-digest',
        originSessionId: owner.sessionId,
        originSourceRef: origin.sourceRef,
        targetAuthoritySessionId: owner.sessionId,
        owner: 'global',
        ownerSessionId: owner.sessionId,
        reportSessionId: owner.sessionId,
        execution: 'remind',
        awareness: 'lookup',
        delivery: 'always',
        instruction: '蓝杉回执 67',
        sources: [],
        timezone: 'Asia/Shanghai',
        observeOnCreate: false
      }
      const schedule = schedules.create({
        type: 'agent.task',
        trigger: { kind: 'once', at: now + 120_000 },
        jobInputTemplate: {},
        metadata: { paPlan: plan },
        catchUpPolicy: { kind: 'skip-missed' }
      })
      const runId = uuidv7()
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id: runId,
          taskId: schedule.id,
          agentId: owner.agentId,
          planRevision: 1,
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: now + 120_000,
          finishedAt: now + 120_000,
          report: 'pending',
          localPublicationId: null,
          requestedDelivery: { kind: 'reminder', text: '蓝杉回执 67', attachments: [] }
        })
        .run()

      // Before publication commits (report='pending' and localPublicationId=null), pending run is excluded from receipts (neither 'notified' nor 'no_change').
      const beforeCommit = toPlanCard(dbh.db, schedule, plan)
      expect(beforeCommit.recentRuns ?? []).toEqual([])

      // Once local publication commits (report='relayed' / localPublicationId set), outcome becomes 'notified'.
      dbh.db
        .update(agentTaskRunTable)
        .set({ report: 'relayed', localPublicationId: uuidv7() })
        .where(eq(agentTaskRunTable.id, runId))
        .run()
      const afterCommit = toPlanCard(dbh.db, schedule, plan)
      expect(afterCommit.recentRuns?.[0]?.outcome).toBe('notified')
    })

    it('retains Morning Briefs per session so one busy coordinator session never evicts another session', () => {
      const disabledQuiet = { enabled: false, start: '23:00', end: '08:00' }
      const baseTime = Date.parse('2026-12-28T08:00:00Z')
      dbh.db.transaction((tx) => {
        bufferQuietHoursItemTx(tx, 'sess-global', {
          id: 'global-item-1',
          title: 'Global digest',
          text: 'Must survive project brief flushes',
          createdAt: baseTime
        })
        flushQuietHoursBriefsTx(tx, 'sess-global', disabledQuiet, baseTime + 1_000)

        for (let i = 0; i < 60; i += 1) {
          bufferQuietHoursItemTx(tx, 'sess-project-busy', {
            id: `proj-item-${i}`,
            title: `Project update ${i}`,
            text: `Update body ${i}`,
            createdAt: baseTime + 2_000 + i * 1_000
          })
          flushQuietHoursBriefsTx(tx, 'sess-project-busy', disabledQuiet, baseTime + 2_500 + i * 1_000)
        }
      })

      const globalBriefs = listQuietHoursBriefEntriesTx(dbh.db, 'sess-global')
      expect(globalBriefs).toHaveLength(1)
      expect(globalBriefs[0].text).toContain('Must survive project brief flushes')

      const projectBriefs = listQuietHoursBriefEntriesTx(dbh.db, 'sess-project-busy')
      expect(projectBriefs).toHaveLength(50)
      expect(projectBriefs[0].text).toContain('Update body 10')
      expect(projectBriefs[49].text).toContain('Update body 59')
    })
  })
})
