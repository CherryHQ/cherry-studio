import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { createTestFileServer } from '@test-helpers/mcp/assistantFiles'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { callKeyOf, createPiTestGate } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { JsonValue, ThreadId } from '@cherrystudio/agent-runtime'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantProjectTable, assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead, replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { reserveManagedScheduleContextTx } from '@data/services/managedScheduleContext'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { eligibleScheduledRunTx, finishManagedScheduleTurn } from '@main/ai/agents/paScheduleAdmission'
import { readManagedScheduleTx, requireScheduledScopeTx } from '@main/ai/agents/paScheduleRuns'
import { flushScheduledPublications } from '@main/ai/agents/paScheduleSettlement'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { readPaPlanSourceTx } from '@main/ai/messages/coordinatorAttachments'
import { coordinatorToolRuntimeName } from '@main/ai/runtime/piDurable/durableCoordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { BaseService } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file'
import { PA_PLAN_METADATA_KEY, type PaPlan } from '@shared/data/api/schemas/paSchedules'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'

import { coordinateProject } from '../coordinatorAssignments'
import { describeDispatchWork, dispatchWork, listWorkTargets } from '../coordinatorDispatch'
import { readProjectBrief } from '../coordinatorProjects'
import { coordinatorService } from '../CoordinatorService'
import { createTrustedTurn, mayDispatchScheduledWork } from '../paAccess'

describe('scheduled coordinator work delivery', () => {
  const fixture = setupTestDatabase()
  const instruction = 'Prepare the report. Verify risks.'
  let dir: string
  let files: FileManager
  let global: ReturnType<typeof seedCoordinatorTurn>
  let workspaceId: string
  let unrelated: string

  beforeEach(async () => {
    BaseService.resetInstances()
    dir = await mkdtemp(join(tmpdir(), 'scheduled-coordinator-work-'))
    await Promise.all(['project', 'unrelated', 'uploads'].map((name) => mkdir(join(dir, name))))
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.agents.builtin'
        ? resolve('resources/builtin-agents', filename ?? '')
        : join(dir, 'uploads', filename ?? '')
    )
    files = new FileManager()
    MockApplicationUtils.setService('FileManager', files)
    MockApplicationUtils.setService('AgentJobsService', {
      readManagedScheduleTx,
      requireScheduledScopeTx
    })
    global = seedCoordinatorTurn(fixture.db)
    workspaceId = pa.enableProject({
      workspaceId: agentWorkspaceService.findOrCreateByPath(join(dir, 'project')).id
    }).workspaceId
    unrelated = pa.enableProject({
      workspaceId: agentWorkspaceService.findOrCreateByPath(join(dir, 'unrelated')).id
    }).workspaceId
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  async function upload(name: string) {
    const file = await files.createInternalEntry({
      source: 'bytes',
      data: Buffer.from(`item,total\n${name},453\n`),
      name,
      ext: 'csv',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    return {
      id: file.id,
      part: withCherryMeta(
        { type: 'file' as const, url: files.getUrl(file.id), mediaType: 'text/csv', filename: name + '.csv' },
        { fileEntryId: file.id }
      )
    }
  }

  async function scheduled(
    options: {
      project?: boolean
      globalTarget?: boolean
      uploads?: boolean
      operationKind?: 'manual'
      existingScheduleId?: string
    } = {}
  ) {
    const db = fixture.db
    const projectBinding = options.project ? pa.ensureProjectCoordinator(workspaceId) : undefined
    const binding = projectBinding && !options.globalTarget ? projectBinding : pa.getGlobalBinding()!
    let schedule = options.existingScheduleId
      ? jobScheduleService.getByIdTx(db, options.existingScheduleId)!
      : undefined
    let selected: Awaited<ReturnType<typeof upload>> | undefined
    let uploadSourceId = ''
    if (!schedule) {
      const request = global.next('schedule-request', instruction)
      uploadSourceId = request.sourceRef
      selected = options.uploads ? await upload('selected') : undefined
      const hidden = options.uploads ? await upload('unselected') : undefined
      const sources: PaPlan['sources'] = []
      if (selected && hidden) {
        replaceAgentSessionMessagePartsTx(db, {
          sessionId: request.sessionId,
          messageId: request.sourceRef,
          parts: [{ type: 'text', text: instruction + ' Private extra.' }, hidden.part, selected.part],
          timestampMs: Date.now()
        })
        for (const file of [hidden, selected]) {
          db.insert(agentSessionMessageFileRefTable)
            .values({ sourceId: request.sourceRef, fileEntryId: file.id, role: 'attachment' })
            .run()
        }
        sources.push(readPaPlanSourceTx(db, request.sessionId, request.sourceRef, 'f2'))
      }
      const plan: PaPlan = {
        revision: 1,
        owner: options.project ? 'project' : 'global',
        workspaceId: options.project ? workspaceId : undefined,
        operationKey: 'saved-plan',
        intentDigest: 'intent',
        originSessionId: request.sessionId,
        originSourceRef: request.sourceRef,
        ownerSessionId: projectBinding?.mainSessionId ?? request.sessionId,
        reportSessionId: request.sessionId,
        targetAuthoritySessionId: request.sessionId,
        targetSessionId: binding.mainSessionId,
        targetAgentId: binding.agentId,
        targetWorkspaceId: projectBinding && !options.globalTarget ? workspaceId : undefined,
        execution: 'coordinate',
        instruction,
        awareness: 'lookup',
        delivery: 'always',
        timezone: 'UTC',
        sources,
        observeOnCreate: false
      }
      schedule = jobScheduleService.createTx(db, {
        type: 'agent.task',
        name: 'saved-plan',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' },
        metadata: { [PA_PLAN_METADATA_KEY]: plan }
      })
    }
    const sessionId = binding.mainSessionId
    const agentId = binding.agentId
    const inputId = randomUUID()
    const assistantId = randomUUID()
    const runId = randomUUID()
    const durableStoreId = randomUUID()
    const now = Date.now()
    db.insert(agentTaskRunTable)
      .values({
        id: runId,
        taskId: schedule.id,
        agentId,
        targetSessionId: sessionId,
        trigger: options.operationKind === 'manual' ? 'manual' : 'schedule',
        status: 'queued',
        planRevision: 1,
        operationId: options.operationKind ? randomUUID() : undefined,
        operationKind: options.operationKind,
        scheduledAt: now
      })
      .run()
    expect(agentTaskRunService.acceptManagedHandoffTx(db, runId, now)).toBe(true)
    const run = agentTaskRunService.getManagedRunTx(db, runId)!
    expect(
      agentTaskRunService.claimManagedRunTx(db, run, { userMessageId: inputId, assistantMessageId: assistantId }, now)
    ).toBe(true)
    agentTaskRunService.markManagedExecutionStartedTx(db, runId, inputId, now)
    const scope = requireScheduledScopeTx(db, sessionId, runId)
    let contextId: string
    let inputParentId: string | undefined
    if (options.existingScheduleId) {
      const branch = reserveManagedScheduleContextTx(db, sessionId, scope)
      contextId = branch.contextId
      inputParentId = branch.parentId
    } else {
      contextId = randomUUID()
      db.insert(agentDurableStoreTable)
        .values({ id: durableStoreId, fileName: durableStoreId + '.sqlite', state: 'bound' })
        .run()
      db.insert(agentSessionContextTable)
        .values({
          id: contextId,
          sessionId,
          runtimeKind: 'pi-durable',
          status: 'active',
          nativeThreadId: '9841',
          durableStoreId,
          projectionState: { managedSchedule: { v: 1, ...scope } }
        })
        .run()
    }
    insertAgentSessionMessages(db, [
      {
        id: inputId,
        sessionId,
        ...(inputParentId ? { parentId: inputParentId } : {}),
        role: 'user',
        status: 'success',
        contextId,
        inputContextId: contextId,
        replyId: assistantId,
        data: {
          coordinatedWork: true,
          managedScheduleRunId: runId,
          parts: [{ type: 'text', text: instruction + ' Private extra.' }]
        }
      },
      {
        id: assistantId,
        sessionId,
        parentId: inputId,
        role: 'assistant',
        status: 'pending',
        contextId,
        data: { coordinatedWork: true, managedScheduleRunId: runId, parts: [] }
      }
    ])
    let headless = true
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      inspect: () => ({ status: 'active', assistantMessageId: assistantId }),
      getInteractionState: () => ({ currentTurn: headless ? 'headless' : 'interactive', userResponse: 'unavailable' })
    })
    const live = {
      contextId,
      sessionId,
      agentId,
      nativeRoot: '9841',
      turnRef: assistantId,
      sourceRef: inputId,
      headless: true,
      permission: {}
    }
    const origin = createTrustedTurn(live)
    if (!origin?.scheduledRun) throw new Error('Scheduled root fixture is unavailable')
    return {
      origin,
      live,
      runId,
      contextId,
      schedule,
      selected,
      uploadSourceId,
      setInteractive: () => {
        headless = false
      }
    }
  }

  async function expectWorkerUpload(
    { sessionId, deliveryId }: Awaited<ReturnType<typeof dispatchWork>>,
    fileEntryId: string,
    uploadSourceId: string
  ) {
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    expect(messages.claimSessionDeliveryTx(fixture.db, sessionId, deliveryId, reply.id)).toBeTruthy()
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: (id: string) => (id === sessionId ? reply.id : undefined)
    })
    const { workspace } = agentSessionService.getById(sessionId)
    await mkdir(workspace.path, { recursive: true })
    const client = await connectMcpTestClient(() =>
      createTestFileServer({ sessionId, workspacePath: workspace.path, workspaceType: workspace.type })
    )
    const save = (filename: string, output_path: string) =>
      client.callTool({
        name: 'save_attachment',
        arguments: { filename, output_path }
      })
    try {
      const handle = createAssistantFileAttachmentHandle(fileEntryId)
      expect((await save(handle, 'received.csv')).isError).toBeFalsy()
      expect(await readFile(join(workspace.path, 'received.csv'))).toEqual(Buffer.from('item,total\nselected,453\n'))
      expect((await save(createAssistantFileAttachmentHandle('unhanded-file'), 'unhanded.csv')).isError).toBe(true)
      await expect(readFile(join(workspace.path, 'unhanded.csv'))).rejects.toMatchObject({ code: 'ENOENT' })
      // Once handed off to the worker session, removing the upstream ref does not revoke the worker's own attachment.
      const refs = agentSessionMessageFileRefTable
      fixture.db
        .delete(refs)
        .where(and(eq(refs.sourceId, uploadSourceId), eq(refs.fileEntryId, fileEntryId)))
        .run()
      expect((await save(handle, 'still-available.csv')).isError).toBeFalsy()
      expect(await readFile(join(workspace.path, 'still-available.csv'))).toEqual(
        Buffer.from('item,total\nselected,453\n')
      )
    } finally {
      await client.close()
    }
  }

  function persistedAnchor(deliveryId: string) {
    return fixture.db
      .select({ data: agentSessionMessageTable.data })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, deliveryId))
      .get()?.data.deliveryReplyAnchor
  }

  function completeWorker(work: Awaited<ReturnType<typeof dispatchWork>>, text: string) {
    const { sessionId, deliveryId } = work
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    expect(messages.claimSessionDeliveryTx(fixture.db, sessionId, deliveryId, reply.id)).toBeTruthy()
    return messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })
  }
  function completeCoordinator(sessionId: string, id: string, text: string) {
    messages.saveMessage({
      sessionId,
      message: { id, role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
    return finishManagedScheduleTurn({ sessionId, assistantMessageId: id, boundary: 'turn', status: 'success' })
  }

  it('waits for both scheduled assignments, reviews once on the private branch and publishes only the accepted result', async () => {
    const { origin, runId, contextId, schedule } = await scheduled()
    const db = fixture.db
    const sessionId = origin.sessionId
    const head = getAgentSessionHead(db, sessionId)
    const first = await dispatchWork(origin, { message: 'Prepare the report.' })
    const second = await dispatchWork(origin, { message: 'Verify risks.' })
    db.update(assistantWorkTable)
      .set({ jointItems: ['Report', 'Risks', 'Extra'] })
      .where(eq(assistantWorkTable.deliveryId, first.deliveryId))
      .run()
    expect(listWorkTargets(origin).work(first.workRef)).toMatchObject(first)
    const saved = () => agentTaskRunService.getManagedRunTx(db, runId)!
    const due = () => eligibleScheduledRunTx(db, sessionId)
    expect(completeCoordinator(sessionId, origin.turnRef, 'Dispatched')).toBe(true)
    expect(saved()).toMatchObject({ status: 'running', report: 'none', reasonCode: 'awaiting-work' })
    expect(due()).toBeNull()
    expect(flushScheduledPublications(sessionId)).toBe(false)
    expect(publications.works()).toEqual([])
    expect(() => publications.work(first.workRef)).toThrow()
    expect(publications.destination(second.sessionId)).toEqual({ kind: 'unavailable' })
    const accepted = messages.getSessionMessage(second.sessionId, second.deliveryId)
    expect(coordinatorService.nextBackgroundInputTx(db, second.sessionId, accepted)?.source).toBe('scheduled_delivery')
    expect(completeWorker(second, 'Risk B')).toBeTruthy()
    expect(due()).toBeNull()
    expect(completeWorker(first, 'Weekly report')).toBeTruthy()
    expect(getAgentSessionHead(db, sessionId)).toBe(head)
    expect(messages.listAcceptedSessionDeliveries(sessionId)).toHaveLength(0)
    expect(due()?.review?.results).toEqual([
      { item: 1, status: 'success', text: 'Weekly report' },
      { item: 2, status: 'success', text: 'Risk B' }
    ])
    expect(
      finishManagedScheduleTurn({ sessionId, assistantMessageId: origin.turnRef, boundary: 'turn', status: 'success' })
    ).toBe(true)
    expect(saved()).toMatchObject({ status: 'running', reasonCode: 'awaiting-work' })
    jobScheduleService.setEnabledTx(db, schedule.id, false)
    expect(due()).toBeNull()
    jobScheduleService.setEnabledTx(db, schedule.id, true)
    const refs = { userMessageId: randomUUID(), assistantMessageId: randomUUID() }
    db.transaction((tx) => {
      const pending = due()!.run
      const branch = reserveManagedScheduleContextTx(tx, sessionId, requireScheduledScopeTx(tx, sessionId, runId))
      expect(branch).toEqual({ contextId, parentId: origin.turnRef })
      messages.saveMessagesTx(tx, {
        sessionId,
        ...branch,
        managedScheduleRunId: runId,
        messages: [
          { id: refs.userMessageId, role: 'user', status: 'success', data: { parts: [] } },
          { id: refs.assistantMessageId, role: 'assistant', status: 'pending', data: { parts: [] } }
        ]
      })
      expect(agentTaskRunService.claimManagedReviewTx(tx, pending, refs)).toBe(true)
      messages.linkReplyTx(tx, sessionId, [refs.userMessageId], refs.assistantMessageId)
      expect(agentTaskRunService.claimManagedReviewTx(tx, pending, refs)).toBe(false)
    })
    expect(due()).toBeNull()
    agentTaskRunService.markManagedExecutionStartedTx(db, runId, origin.sourceRef, Date.now())
    expect(saved().executionStartedAt).toBeNull()
    agentTaskRunService.markManagedExecutionStartedTx(db, runId, refs.userMessageId, Date.now())
    expect(completeCoordinator(sessionId, refs.assistantMessageId, 'Weekly report with Risk B')).toBe(true)
    expect(flushScheduledPublications(sessionId)).toBe(true)
    expect(flushScheduledPublications(sessionId)).toBe(false)
    expect(saved()).toMatchObject({ status: 'completed', report: 'relayed' })
    expect(
      publications
        .conversation()
        .entries.filter((entry) => entry.kind === 'notice')
        .map((entry) => entry.text)
    ).toEqual(['Weekly report with Risk B'])
    expect(getAgentSessionHead(db, sessionId)).toBe(head)
  })

  it('delegated trace identifies private delivery history across resumed roots and stops at a clear boundary', async () => {
    const { origin } = await scheduled()
    const db = fixture.db
    const { sessionId, deliveryId } = await dispatchWork(origin, { message: 'Verify risks.' })
    const delivery = messages.getSessionMessage(sessionId, deliveryId)
    expect(assistantWorkService.isScheduledDeliveryMessageTx(db, delivery)).toBe(true)
    expect(coordinatorService.nextBackgroundInputTx(db, sessionId, delivery)?.source).toBe('scheduled_delivery')
    const store = randomUUID()
    const nativeRoot = randomUUID()
    db.insert(agentDurableStoreTable)
      .values({ id: store, fileName: store + '.sqlite', state: 'bound' })
      .run()
    db.insert(agentSessionContextTable)
      .values({
        id: nativeRoot,
        sessionId,
        runtimeKind: 'pi-durable',
        status: 'active',
        nativeThreadId: '31',
        durableStoreId: store
      })
      .run()
    messages.bindInputContextTx(db, sessionId, delivery.id, nativeRoot)

    const subsequent = randomUUID()
    const cleared = randomUUID()
    const afterClear = randomUUID()
    insertAgentSessionMessages(db, [
      { id: subsequent, parentId: deliveryId, sessionId, role: 'assistant', status: 'success', data: { parts: [] } },
      {
        id: cleared,
        parentId: subsequent,
        sessionId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'data-clear', data: {} }] }
      },
      { id: afterClear, parentId: cleared, sessionId, role: 'user', status: 'success', data: { parts: [] } }
    ])

    expect(assistantWorkService.hasScheduledDeliveryHistoryTx(db, sessionId, subsequent)).toBe(true)
    expect(assistantWorkService.hasScheduledDeliveryHistoryTx(db, sessionId, undefined, nativeRoot)).toBe(true)
    expect(assistantWorkService.hasScheduledDeliveryHistoryTx(db, sessionId, undefined, randomUUID())).toBe(false)
    expect(assistantWorkService.hasScheduledDeliveryHistoryTx(db, sessionId, afterClear)).toBe(false)
    expect(assistantWorkService.hasScheduledDeliveryHistoryTx(db, origin.sessionId, undefined, nativeRoot)).toBe(false)
  })

  it('ranks child work and receipts from a manual run as P1 user_work while keeping a later automatic run at P2', async () => {
    const db = fixture.db
    const manual = await scheduled({ operationKind: 'manual' })
    const manualWork = await dispatchWork(manual.origin, { message: 'Prepare the report.' })
    const manualDelivery = messages.getSessionMessage(manualWork.sessionId, manualWork.deliveryId)
    expect(assistantWorkService.isScheduledDeliveryMessageTx(db, manualDelivery)).toBe(true)
    expect(assistantWorkService.isBackgroundScheduledDeliveryMessageTx(db, manualDelivery)).toBe(false)
    expect(coordinatorService.nextBackgroundInputTx(db, manualWork.sessionId, manualDelivery)?.source).toBe('user_work')

    const manualReceipt = completeWorker(manualWork, 'Manual report')
    expect(manualReceipt).toBeTruthy()
    expect(assistantWorkService.isScheduledDeliveryMessageTx(db, manualReceipt!)).toBe(true)
    expect(assistantWorkService.isBackgroundScheduledDeliveryMessageTx(db, manualReceipt!)).toBe(false)
    expect(coordinatorService.nextBackgroundInputTx(db, manual.origin.sessionId, manualReceipt!)?.source).toBe(
      'user_work'
    )

    db.update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, manual.origin.turnRef))
      .run()
    expect(
      agentTaskRunService.finishManagedRunTx(db, agentTaskRunService.getManagedRunTx(db, manual.runId)!, 'completed')
    ).toBe(true)

    const auto = await scheduled({ existingScheduleId: manual.schedule.id })
    const autoWork = await dispatchWork(auto.origin, { message: 'Verify risks.' })
    const autoDelivery = messages.getSessionMessage(autoWork.sessionId, autoWork.deliveryId)
    expect(assistantWorkService.isScheduledDeliveryMessageTx(db, autoDelivery)).toBe(true)
    expect(assistantWorkService.isBackgroundScheduledDeliveryMessageTx(db, autoDelivery)).toBe(true)
    expect(coordinatorService.nextBackgroundInputTx(db, autoWork.sessionId, autoDelivery)?.source).toBe(
      'scheduled_delivery'
    )

    const autoReceipt = completeWorker(autoWork, 'Auto risk check')
    expect(autoReceipt).toBeTruthy()
    expect(assistantWorkService.isScheduledDeliveryMessageTx(db, autoReceipt!)).toBe(true)
    expect(assistantWorkService.isBackgroundScheduledDeliveryMessageTx(db, autoReceipt!)).toBe(true)
    expect(coordinatorService.nextBackgroundInputTx(db, auto.origin.sessionId, autoReceipt!)?.source).toBe(
      'scheduled_delivery'
    )
  })

  it('keeps the authored assignment and selected saved uploads in a default private worker, with one receipt per item', async () => {
    const { origin, selected, uploadSourceId } = await scheduled({ uploads: true })
    const db = fixture.db
    const hints = listWorkTargets(origin).visible
    const handle = createAssistantFileAttachmentHandle(selected!.id)
    expect(hints.materials).toEqual([`${handle} "selected.csv"`])
    expect(hints.workspaces).toEqual([])
    expect(hints.sessions).toEqual([])
    expect(hints.agents).toEqual([])
    expect(() => describeDispatchWork(origin, { message: '   ' })).toThrow()
    await expect(dispatchWork(origin, { message: '   ' })).rejects.toThrow()
    await expect(dispatchWork(origin, { message: 'Verify risks.', attachments: ['f1'] })).rejects.toThrow()
    await expect(dispatchWork(origin, { message: 'Verify risks.', target_session_id: 'existing' })).rejects.toThrow()
    await expect(dispatchWork(origin, { message: 'Verify risks.', workspace_id: workspaceId })).rejects.toThrow()
    expect(() => readProjectBrief(origin, workspaceId)).toThrow()
    expect(() => listWorkTargets(origin, undefined, workspaceId)).toThrow()
    await expect(
      coordinateProject(origin, { project: workspaceId, message: instruction, acceptance: 'Verify risks.' })
    ).rejects.toThrow()
    expect(mayDispatchScheduledWork(db, origin, 'coordinate_project')).toBe(false)
    const args = { message: 'Assess the risks and report blocking findings.', attachments: [handle] }
    const { identity, preview } = describeDispatchWork(origin, args)
    expect(preview).toMatchObject({ instructions: [args.message] })
    const result = await dispatchWork(origin, args, undefined, identity)
    expect(await dispatchWork(origin, args)).toEqual(result)
    const [row] = db.select().from(assistantWorkTable).all()
    const delivery = messages.getSessionMessage(result.sessionId, result.deliveryId)
    expect(row.sourceId).toBe(origin.sourceRef)
    expect(row.parentDeliveryId).toBeNull()
    expect(assistantWorkService.isDefaultPrivateTargetTx(db, row)).toBe(true)
    expect(persistedAnchor(result.deliveryId)).toBe(origin.turnRef)
    expect(delivery.delivery).toMatchObject({ replyPolicy: 'completion', status: 'accepted' })
    const contents = delivery.data.parts ?? []
    expect(contents[0]).toEqual({ type: 'text', text: args.message })
    const uploadPart = contents.find((part) => part.type === 'file')
    expect(uploadPart && readCherryMeta(uploadPart)?.fileEntryId).toBe(selected?.id)
    expect(contents).toHaveLength(2)
    expect(() => pa.assertWorkDeliveryTx(db, result.sessionId, result.deliveryId)).not.toThrow()
    await expectWorkerUpload(result, selected!.id, uploadSourceId)
  })

  it('preserves an accepted local worker on pause and denies new dispatch after phase or root changes', async () => {
    const db = fixture.db
    const { origin, live, runId, contextId, schedule, setInteractive } = await scheduled({ project: true })
    await expect(dispatchWork(origin, { message: instruction, workspace_id: unrelated })).rejects.toThrow()
    await expect(dispatchWork({ ...origin }, { message: instruction })).rejects.toThrow()
    const work = await dispatchWork(origin, { message: instruction })
    expect(db.select().from(assistantWorkTable).get()).toMatchObject({ workspaceId, parentDeliveryId: null })
    jobScheduleService.setEnabledTx(db, schedule.id, false)
    expect(() => pa.assertWorkDeliveryTx(db, work.sessionId, work.deliveryId)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_LOCKED' })
    )
    expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery?.status).toBe('accepted')
    jobScheduleService.setEnabledTx(db, schedule.id, true)
    db.update(assistantProjectTable)
      .set({ state: 'paused' })
      .where(eq(assistantProjectTable.workspaceId, workspaceId))
      .run()
    expect(() => pa.assertWorkDeliveryTx(db, work.sessionId, work.deliveryId)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_LOCKED' })
    )
    expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery?.status).toBe('accepted')
    db.update(assistantProjectTable)
      .set({ state: 'active' })
      .where(eq(assistantProjectTable.workspaceId, workspaceId))
      .run()
    expect(() => pa.assertWorkDeliveryTx(db, work.sessionId, work.deliveryId)).not.toThrow()
    for (const reasonCode of ['awaiting-work', 'reviewing-work']) {
      db.update(agentTaskRunTable).set({ reasonCode }).where(eq(agentTaskRunTable.id, runId)).run()
      expect(mayDispatchScheduledWork(db, origin, 'dispatch_work')).toBe(false)
      await expect(dispatchWork(origin, { title: 'Follow-up', message: instruction })).rejects.toThrow()
    }
    db.update(agentTaskRunTable).set({ reasonCode: null }).where(eq(agentTaskRunTable.id, runId)).run()
    db.update(agentSessionContextTable)
      .set({ nativeThreadId: '9912' })
      .where(eq(agentSessionContextTable.id, contextId))
      .run()
    expect(createTrustedTurn(live)).toBeUndefined()
    await expect(dispatchWork(origin, { title: 'Follow-up', message: instruction })).rejects.toThrow()
    setInteractive()
    expect(createTrustedTurn({ ...live, nativeRoot: '9912', headless: false })).toBeUndefined()
    expect(db.select().from(assistantWorkTable).all()).toHaveLength(1)
  })

  it('restricts global project coordination to the saved project and preserves the authorized M2 recursive handoff', async () => {
    const db = fixture.db
    const { origin, selected, uploadSourceId } = await scheduled({ project: true, globalTarget: true, uploads: true })
    const projects = listWorkTargets(origin).visible.workspaces
    expect(projects).toHaveLength(1)
    expect(() => readProjectBrief(origin, unrelated)).toThrow()
    expect(() => listWorkTargets(origin, undefined, unrelated)).toThrow()
    expect(listWorkTargets(origin, undefined, workspaceId).visible.project?.workspace_id).toBe(workspaceId)
    expect(mayDispatchScheduledWork(db, origin, 'coordinate_project')).toBe(true)
    const request = {
      project: workspaceId,
      message: 'Coordinate drafting and a separate risk assessment.',
      acceptance: 'Report blockers with proposed mitigations.',
      attachments: ['f2']
    }
    await expect(coordinateProject(origin, { ...request, project: unrelated })).rejects.toThrow()
    const assignment = await coordinateProject(origin, request)
    const project = seedCoordinatorTurn(db, workspaceId)
    expect(() => pa.assertCoordinatorClaimTx(db, project.sessionId, assignment.deliveryId)).not.toThrow()
    const envelope = messages.getSessionMessage(project.sessionId, assignment.deliveryId)
    expect(envelope.delivery).toMatchObject({ replyPolicy: 'none', status: 'accepted' })
    const textParts = envelope.data.parts?.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    expect(textParts).toEqual([
      expect.stringContaining(`Scheduled instruction:\n${instruction}`),
      expect.stringContaining(request.message),
      expect.stringContaining(request.acceptance)
    ])
    expect(JSON.stringify(textParts)).not.toContain('Private extra.')
    const fileParts = envelope.data.parts?.filter((part) => part.type === 'file')
    expect(fileParts?.map((part) => readCherryMeta(part)?.fileEntryId)).toEqual([selected!.id])
    expect(persistedAnchor(assignment.deliveryId)).toBe(origin.turnRef)
    const handoff = project.receive(assignment.deliveryId)
    expect(mayDispatchScheduledWork(db, handoff, 'coordinate_project')).toBe(false)
    const handle = createAssistantFileAttachmentHandle(selected!.id)
    expect(listWorkTargets(handoff).visible.materials).toEqual([`${handle} "selected.csv"`])
    const childMessage = 'Independently review the key risks.'
    const child = await dispatchWork(handoff, { message: childMessage, attachments: [handle] })
    expect(assistantWorkService.byDeliveryTx(db, child.deliveryId)).toMatchObject({
      parentDeliveryId: assignment.deliveryId
    })
    const payload = messages.getSessionMessage(child.sessionId, child.deliveryId)
    expect(payload.data.parts?.filter((part) => part.type === 'text')).toEqual([{ type: 'text', text: childMessage }])
    const uploadPart = payload.data.parts?.find((part) => part.type === 'file')
    expect(uploadPart && readCherryMeta(uploadPart)?.fileEntryId).toBe(selected?.id)
    expect(() => pa.assertWorkDeliveryTx(db, child.sessionId, child.deliveryId)).not.toThrow()
    expect(listWorkTargets(handoff).visible.work.map((w) => w.title)).toEqual([childMessage])
    expect(publications.works(workspaceId)).toEqual([])
    await expectWorkerUpload(child, selected!.id, uploadSourceId)
  })

  it('grants unattended approval only to the authorized coordinator call shape', async () => {
    const { origin } = await scheduled()
    const dispatch = coordinatorToolRuntimeName('dispatch_work')
    const coordinate = coordinatorToolRuntimeName('coordinate_project')
    const { fake, gate } = createPiTestGate(
      createPiInteractionPorts({
        root: () => root,
        coordinatorRoot: true,
        approval: {
          sessionId: origin.sessionId,
          workspacePath: dir,
          agentDataPath: dir,
          additionalReadOnlyRoots: [],
          getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
          getPermissionMode: () => 'default',
          isDisabled: () => false,
          coordinatorTools: new Set([dispatch, coordinate]),
          canDispatchScheduledWork: (name) =>
            mayDispatchScheduledWork(fixture.db, origin, name === dispatch ? 'dispatch_work' : 'coordinate_project')
        },
        toolCallIdentity: async (call) => ({ toolCallId: call.key }),
        emit: vi.fn()
      })
    )
    const root: ThreadId = await fake.createThread()
    const child = await fake.createThread()
    const attempt = (tool: string, args: Record<string, JsonValue>, thread = root) =>
      fake.withCall(thread, ({ memory }) =>
        gate.before(
          { thread, key: callKeyOf(randomUUID()), tool, args, nested: false, signal: new AbortController().signal },
          { goalRound: false, callWindow: [] },
          { memory, readPlan: async () => false }
        )
      )
    const shape = { message: 'Verify risks.' }
    expect((await attempt(dispatch, shape)).block).toBeUndefined()
    const disallowed: Record<string, JsonValue>[] = [
      { ...shape, delivery_id: 'old' },
      { ...shape, work_id: 'old', expected_revision: 1 },
      { ...shape, session_id: 'ordinary' },
      { ...shape, new_worktree: true },
      { items: [shape, { ...shape, session_id: 'ordinary' }] }
    ]
    for (const args of disallowed) expect((await attempt(dispatch, args)).block).toBeTruthy()
    expect((await attempt(dispatch, shape, child)).block).toBeTruthy()
    expect((await attempt(coordinate, shape)).block).toBeTruthy()
  })
})
