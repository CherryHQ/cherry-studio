import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessagePartTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantPublicationTable } from '@data/db/schemas/personalAssistant'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { readMaterialPartsTx } from '@data/services/assistantMaterials'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { readPiApprovalFacts } from '@main/ai/runtime/piDurable/piApprovalFacts'
import { PA_OBSERVATION_RECORD_TOOL } from '@main/ai/toolApproval/readonlyEventPolicy'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { finishManagedScheduleTurn } from '../paScheduleAdmission'
import {
  firstPaObservedAtTx,
  previousObservation,
  readPaObservationSource,
  recordPaObservation
} from '../paScheduleObservation'
import { flushScheduledPublications } from '../paScheduleSettlement'

vi.mock('../paScheduleAvailability', () => ({ isPaSchedulingEnabled: () => true }))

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
      autoApprovedTools: new Set<string>(),
      approvalRequiredTools: new Set<string>(),
      nonBypassableApprovalTools: new Set<string>(),
      delegationTools: new Set<string>(),
      managedScheduleInitialization: true
    }
    const names = [
      'mcp__cherry-tools__notify',
      'tool_search',
      'codemode',
      'bash',
      'read',
      'write',
      'subagent',
      'mcp__assistant-files__read_file',
      'mcp__untrusted__schedule_read_source'
    ]
    for (const name of names) expect((await readPiApprovalFacts(ctx, name, {})).mandatoryBlock).toBeDefined()
    expect((await readPiApprovalFacts(ctx, 'schedule_read_source', {})).mandatoryBlock).toBeUndefined()
    expect(
      (await readPiApprovalFacts({ ...ctx, managedScheduleInitialization: false }, names[0], {})).mandatoryBlock
    ).toBeUndefined()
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
              {
                type: 'dynamic-tool',
                toolName: PA_OBSERVATION_RECORD_TOOL,
                state: 'output-available',
                toolCallId: id + '-observation',
                input: { observation: 'Risk A present.' },
                output: 'Recorded'
              },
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
      fixture.db.update(agentTaskRunTable).set({ status }).where(eq(agentTaskRunTable.id, id)).run()

    return { run, settle, sessionId, taskId, plan, sourceRef }
  }

  it('keeps both confirmed observations and one private notice when the project pauses during settlement', async () => {
    const workspaceId = agentWorkspaceService.findOrCreateByPath(path.join(os.tmpdir(), 'pa-risks')).id
    personalAssistantService.enableProject({ workspaceId })
    const { run, settle, sessionId, taskId, plan } = await seedMonitor(workspaceId)
    const first = run('first', 1000, true)
    await readPaObservationSource(first, 'f1')
    recordPaObservation(first, 'first-observation')
    settle('first', 'completed')
    const notice = 'Risk B needs review'
    const current = run('second', 2000, false, notice)
    await readPaObservationSource(current, 'f1')
    recordPaObservation(current, 'second-observation')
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
    expect(saved()).toMatchObject({ taskId, status: 'completed', report: 'pending', observedAt: 2000 })
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(db.select().from(assistantPublicationTable).all()).toEqual([])
    change('active')
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(true)
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(db.select().from(assistantPublicationTable).all()).toMatchObject([
      { sessionId: plan.reportSessionId, text: notice }
    ])
  })

  it('uses only successful, still authorized observations with an intact history reference', async () => {
    const { run, settle, sessionId, taskId, plan, sourceRef } = await seedMonitor()
    const failed = run('initial-failed', 1000, true)
    expect(() => recordPaObservation(failed, 'initial-failed-observation')).toThrow()
    settle('initial-failed', 'failed')
    expect(firstPaObservedAtTx(fixture.db, taskId, plan)).toBeUndefined()

    const friday = run('friday', 2000)
    await expect(readPaObservationSource(friday, 'unselected')).rejects.toThrow()
    await expect(readPaObservationSource(friday, 'f1')).resolves.toBe('risk,A')
    recordPaObservation(friday, 'friday-observation')
    settle('friday', 'completed')

    const late = run('initial-late', 3000, true)
    await readPaObservationSource(late, 'f1')
    recordPaObservation(late, 'initial-late-observation')
    settle('initial-late', 'completed')
    expect(firstPaObservedAtTx(fixture.db, taskId, plan)).toBe(2000)

    run('next', 4000)
    expect(previousObservation('next')).toEqual({
      runId: 'friday',
      observedAt: 2000,
      resultRef: friday.assistantMessageId
    })
    const priorParts = readMaterialPartsTx(fixture.db, sessionId, friday.assistantMessageId)
    fixture.db
      .delete(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, friday.assistantMessageId))
      .run()
    expect(previousObservation('next')).toBeNull()
    replaceAgentSessionMessagePartsTx(fixture.db, {
      sessionId,
      messageId: friday.assistantMessageId,
      parts: priorParts,
      timestampMs: Date.now()
    })
    expect(previousObservation('next')?.runId).toBe('friday')
    fixture.db
      .delete(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, sourceRef))
      .run()
    expect(previousObservation('next')).toBeNull()
  })
})
