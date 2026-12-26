import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import { fileEntryTable } from '@data/db/schemas/file'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { readCoordinatedMaterialDeliveryTx, recordCoordinatorArtifactsTx } from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { readWorkProcess } from '@data/services/assistantWorkProcess'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { coordinateProject } from '../coordinatorAssignments'
import { dispatchWork, cancelWork, listWorkTargets } from '../coordinatorDispatch'
import { onCoordinatorEvent } from '../coordinatorEvents'
import { claimMissingResponses } from '../coordinatorPublication'
import { listParentAssignments, replyToParent } from '../coordinatorReply'
import { coordinatorService } from '../CoordinatorService'
import { assertCoordinatorReceipt, readCoordinatorFacts, type TrustedTurn } from '../paAccess'
describe('scoped project replies', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let root: string
  let project: string
  const text = 'Prepare the report. Verify risks.'
  const reportAcceptance = 'A reviewed report is ready.'
  const risksAcceptance = 'Blocking risks have mitigations.'
  const reserve = () => ({
    project,
    title: 'Prepare the report.',
    message: 'Prepare the report.',
    acceptance: reportAcceptance
  })
  const reserveRisks = () => ({
    project,
    title: 'Verify risks.',
    message: 'Verify risks.',
    acceptance: risksAcceptance
  })
  const all = () => dbh.db.select().from(works).all()
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-assign-'))
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? path.resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
    host = seedCoordinatorTurn(dbh.db)
    project = workspaces.findOrCreateByPath(root).id
    pa.enableProject({ workspaceId: project })
  })
  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  const replies = () =>
    dbh.db
      .select()
      .from(inputs)
      .all()
      .filter((row) => row.delivery?.projectEvent)
  const state = (id: string) => dbh.db.select().from(assignments).where(eq(assignments.deliveryId, id)).get()
  const done = { message: 'Verified', final: true, outcome: 'success' as const }
  const progress = { message: 'First pass', final: false }
  const findTool = (name: string) => createCoordinatorTools().find((tool) => tool.name === name)!
  function settle(turn: TrustedTurn) {
    dbh.db.update(inputs).set({ status: 'success' }).where(eq(inputs.id, turn.turnRef)).run()
    return messages.finalizeSessionDelivery({
      requestSessionId: turn.sessionId,
      requestMessageId: turn.sourceRef,
      assistantMessageId: turn.turnRef,
      outcome: 'success'
    })
  }
  function begin() {
    const origin = host.next('request', text)
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    return origin
  }

  it('reports the completed child despite an unassigned item in a historical manifest', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const projectHost = seedCoordinatorTurn(dbh.db, project)
    assertCoordinatorReceipt(projectHost.sessionId, a.deliveryId)
    const turn = projectHost.receive(a.deliveryId)
    expect(listParentAssignments(turn)).toMatchObject([{ acceptance: reportAcceptance, revision: 1 }])
    await expect(publishToUser(turn, { message: 'I should not publish' })).rejects.toThrow()
    await expect(coordinateProject(turn, reserveRisks())).rejects.toThrow()
    const child = await dispatchWork(turn, { message: text })
    expect(all().find((row) => row.deliveryId === child.deliveryId)).toMatchObject({
      workspaceId: project,
      ownerSessionId: turn.sessionId,
      parentDeliveryId: a.deliveryId
    })
    expect(await dispatchWork(turn, { message: text })).toEqual(child)
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
    expect(settle(turn)).toBeNull()
    expect(messages.getSessionMessage(turn.sessionId, a.deliveryId).delivery).toMatchObject({
      status: 'consumed',
      turnRef: null
    })
    expect(state(a.deliveryId)?.outcome).toBeNull()
    expect(publications.work(a.workRef)).toMatchObject({ status: 'running' })
    const answer = messages.saveMessage({
      sessionId: child.sessionId,
      parentId: child.deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'details' }] } }
    })
    messages.linkReply(child.sessionId, [child.deliveryId], answer.id)
    messages.claimSessionDeliveryTx(dbh.db, child.sessionId, child.deliveryId, answer.id)
    const returned = messages.finalizeSessionDelivery({
      requestSessionId: child.sessionId,
      requestMessageId: child.deliveryId,
      assistantMessageId: answer.id,
      outcome: 'success'
    })!
    dbh.db
      .update(works)
      .set({ jointItems: ['Report', 'Extra'] })
      .where(eq(works.deliveryId, child.deliveryId))
      .run()
    const feedback = projectHost.receive(returned.id)
    expect(listWorkTargets(feedback).visible.work[0]).not.toHaveProperty('joint')
    expect(state(a.deliveryId)?.outcome).toBeNull()
    expect(claimMissingResponses([feedback])).toEqual([])
    const notice = await replyToParent(feedback, done)
    expect(await replyToParent(feedback, done)).toEqual(notice)
    expect(state(a.deliveryId)).toMatchObject({ outcome: 'success', finalDeliveryId: notice.deliveryId })
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([a.deliveryId])
    expect(settle(feedback)).toBeNull()
    const childCard = publications.work(child.workRef, project)
    expect(childCard.status).toBe('completed')
    expect(childCard.blocker).toBeUndefined()
    expect(publications.conversation().entries.map((e) => e.kind)).toEqual(['input'])
    const global = host.receive(notice.deliveryId)
    expect(publications.work(a.workRef).status).toBe('completed')
    await publishToUser(global, { message: 'Final report' })
    expect(publications.conversation().entries.map((e) => e.text)).toEqual([text, 'Final report'])
  })

  it('keeps accepted children claimable on an early final and lets the same parent report progress', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    const reply = findTool('reply')
    const signal = new AbortController().signal

    for (const outcome of ['success', 'partial', 'failed', 'cancelled']) {
      const early = await reply.execute(start, { ...done, outcome }, signal)
      expect(early.isError).toBe(true)
      expect(JSON.parse(early.output)).toMatchObject({ code: 'CHILD_WORK_PENDING' })
    }
    expect(state(a.deliveryId)).toMatchObject({ outcome: null, finalDeliveryId: null })
    expect(replies()).toHaveLength(0)
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
    await replyToParent(start, progress)
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([null])
    settle(start)
    const receipt = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
      code: 'TARGET_UNAVAILABLE',
      message: 'Unavailable'
    })!
    const report = owner.receive(receipt.id)
    await replyToParent(report, { ...done, outcome: 'partial' })
    expect(state(a.deliveryId)?.outcome).toBe('partial')
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([null, a.deliveryId])
  })

  it('keeps a paused child eligible on resume even when the active coordinator tries to close it', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    pa.updateProject(project, { expectedRevision: 1, state: 'paused' })
    for (const outcome of ['partial', 'success', 'failed', 'cancelled'] as const) {
      await expect(replyToParent(start, { ...done, outcome })).rejects.toMatchObject({ code: 'CHILD_WORK_PENDING' })
    }
    expect(replies()).toHaveLength(0)
    settle(start)
    pa.updateProject(project, { expectedRevision: 2, state: 'active' })
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
  })

  it('keeps unread sibling receipts pending until the coordinator is handling the last one', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const first = await dispatchWork(start, { message: 'Prepare the report.' })
    const second = await dispatchWork(start, { message: 'Verify risks.' })
    settle(start)
    const fail = (child: typeof first) =>
      messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
        code: 'TARGET_UNAVAILABLE',
        message: 'Unavailable'
      })!
    const firstReceipt = fail(first)
    const lastReceipt = fail(second)
    const turn = owner.receive(firstReceipt.id)
    await expect(replyToParent(turn, done)).rejects.toMatchObject({ code: 'CHILD_WORK_PENDING' })
    expect(replies()).toHaveLength(0)
    settle(turn)
    const last = owner.receive(lastReceipt.id)
    await replyToParent(last, { ...done, outcome: 'failed', message: 'Both workers were unavailable.' })
    expect(state(a.deliveryId)?.outcome).toBe('failed')
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([a.deliveryId])
  })

  it('will not report success when the worker result could not be delivered', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    const reason = { code: 'TARGET_UNAVAILABLE' as const, message: 'Unavailable' }
    const notice = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), reason)!
    messages.failSessionDelivery(notice, reason)
    await expect(replyToParent(start, done)).rejects.toMatchObject({ code: 'CHILD_RESULT_UNVERIFIED' })
    expect(state(a.deliveryId)?.outcome).toBeNull()
    expect(replies()).toHaveLength(0)
  })

  it('requires a current named choice when two assignments are open and never routes by the last input', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserveRisks())
    const projectHost = seedCoordinatorTurn(dbh.db, project)
    const active = projectHost.receive(a.deliveryId)
    const options = listParentAssignments(active)
    expect(options).toHaveLength(2)
    const first = options.find((row) => row.title === reportAcceptance)!.assignment_id
    await expect(replyToParent(active, done)).rejects.toMatchObject({ code: 'AMBIGUOUS_TARGET', choices: options })
    const queued = await findTool('reply').execute(
      active,
      { ...done, assignment_id: b.deliveryId },
      new AbortController().signal
    )
    expect(queued).toMatchObject({ isError: true, output: expect.stringContaining('not started') })
    expect(replies()).toHaveLength(0)
    settle(active)
    const next = projectHost.receive(b.deliveryId)
    expect(first).toBe(a.deliveryId)
    const assignment_id = first
    const before = state(a.deliveryId)?.deadlineAt
    const info = await replyToParent(next, { ...progress, assignment_id })
    expect(await replyToParent(next, { ...progress, assignment_id })).toEqual(info)
    expect(state(a.deliveryId)).toMatchObject({ outcome: null, deadlineAt: before })
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([null])
    const latest = host.next('later', 'A separate user request')
    const end = await replyToParent(next, { ...done, assignment_id })
    expect(await replyToParent(next, { ...done, assignment_id })).toEqual(end)
    await expect(replyToParent(next, { ...progress, assignment_id, message: 'Late' })).rejects.toThrow()
    await expect(replyToParent(next, { ...done, assignment_id, outcome: 'failed' })).rejects.toThrow()
    expect(state(b.deliveryId)?.outcome).toBeNull()
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([null, a.deliveryId])
    expect(latest.sourceRef).not.toBe(origin.sourceRef)
    expect(messages.getSessionMessage(host.sessionId, info.deliveryId).delivery).toMatchObject({
      status: 'consumed',
      projectEvent: { kind: 'progress', startId: a.deliveryId }
    })
    expect(listWorkTargets(latest, a.workRef).visible.work[0]).not.toHaveProperty('progress')
    expect(pa.readCoordinatorReceipt(host.sessionId, end.deliveryId)).toMatchObject({
      kind: 'final',
      requestId: a.deliveryId
    })
    expect(publications.work(b.workRef).status).toBe('running')
  })

  function finishWithFile(child: Awaited<ReturnType<typeof dispatchWork>>) {
    const answer = messages.saveMessage({
      sessionId: child.sessionId,
      parentId: child.deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Verified.' }] } }
    })
    messages.linkReply(child.sessionId, [child.deliveryId], answer.id)
    messages.claimSessionDeliveryTx(dbh.db, child.sessionId, child.deliveryId, answer.id)
    const file = dbh.db.transaction((tx) => {
      const artifact = tx
        .insert(fileEntryTable)
        .values({ origin: 'internal', name: 'approved', ext: 'csv', size: 32 })
        .returning()
        .get()
      const delivery = readCoordinatedMaterialDeliveryTx(tx, child.sessionId, answer.id)!
      recordCoordinatorArtifactsTx(tx, delivery, [
        { fileEntryId: artifact.id, mediaType: 'text/csv', url: 'cherry-file://' + artifact.id, path: 'approved.csv' }
      ])
      return artifact
    })
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: child.sessionId,
      requestMessageId: child.deliveryId,
      assistantMessageId: answer.id,
      outcome: 'success'
    })!
    return { receipt, file }
  }

  it('publishes a verified successful file with a partial project result after a sibling failure', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: 'Prepare the report.' })
    const failed = await dispatchWork(start, { message: 'Verify risks.' })
    settle(start)
    const failure = messages.failSessionDelivery(messages.getSessionMessage(failed.sessionId, failed.deliveryId), {
      code: 'TARGET_UNAVAILABLE',
      message: 'Unavailable'
    })!
    settle(owner.receive(failure.id))
    const { receipt, file } = finishWithFile(child)
    const feedback = owner.receive(receipt.id)
    const [item] = listWorkTargets(feedback).visible.work.filter((entry) => entry.results?.length)
    const attachments = [item.results![0]]
    await expect(replyToParent(feedback, { ...done, outcome: 'failed', attachments })).rejects.toThrow()
    await expect(
      replyToParent(feedback, {
        ...done,
        outcome: 'partial',
        attachments: [{ delivery_id: a.deliveryId, file_entry_id: file.id }]
      })
    ).rejects.toThrow()
    const report = await replyToParent(feedback, {
      message: 'Report ready, risks not verified',
      final: true,
      outcome: 'partial',
      attachments
    })
    settle(feedback)
    const global = host.receive(report.deliveryId)
    expect(publications.work(a.workRef)).toMatchObject({
      status: 'blocked',
      blocker: 'needs_review',
      artifacts: [{ fileEntryId: file.id }]
    })
    const [projectResult] = listWorkTargets(global).visible.work
    expect(projectResult).toMatchObject({ outcome: 'partial', results: [{ name: 'approved.csv' }] })
    const process = () => readWorkProcess(a.workRef, { expectedRevision: a.revision })
    expect(process().delivered).toBe(false)
    await publishToUser(global, {
      message: 'Partial report',
      work_id: projectResult.work_id,
      expected_revision: projectResult.revision,
      attachments: [projectResult.results![0]]
    })
    expect(process().delivered).toBe(true)
    expect(publications.conversation().entries.at(-1)).toMatchObject({
      kind: 'answer',
      attachments: [{ fileEntryId: file.id }]
    })
  })

  it('refreshes result references for an open sibling only on its authorized reply target', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserveRisks())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    settle(start)
    const { receipt, file } = finishWithFile(child)
    const feedback = owner.receive(receipt.id)
    expect(readCoordinatorFacts(owner.sessionId, receipt.id)).toEqual([
      { kind: 'assignment', inputId: receipt.id, assignmentId: a.deliveryId, workId: a.workRef, revision: a.revision },
      {
        kind: 'result',
        inputId: receipt.id,
        workId: child.workRef,
        revision: child.revision,
        deliveryId: child.deliveryId,
        status: 'completed'
      }
    ])
    const own = listWorkTargets(feedback).visible
    const [result] = own.work[0].results!
    expect(result.name).toBe('approved.csv')
    expect(own.assignments).toContainEqual(expect.objectContaining({ title: reportAcceptance, results: [result] }))
    settle(feedback)
    const direct = owner.next('direct', text, (session, source) => publications.recordInputTx(dbh.db, session, source))
    const directList = listWorkTargets(direct).visible
    expect(directList).toMatchObject({ assignments: [], work: [] })
    expect(JSON.stringify(directList)).not.toContain(result.name)

    const turn = owner.receive(b.deliveryId)
    const signal = new AbortController().signal
    const list = findTool('list_work')
    const listed = await list.execute(turn, {}, signal)
    const options: {
      assignment_id: string
      title: string
      results?: { delivery_id: string; file_entry_id: string; name: string }[]
    }[] = JSON.parse(listed.output).assignments
    const first = options.find((choice) => choice.title === reportAcceptance)!
    const second = options.find((choice) => choice.title === risksAcceptance)!
    expect(first.results).toEqual([{ name: 'approved.csv', delivery_id: child.deliveryId, file_entry_id: file.id }])
    expect(second.results).toBeUndefined()
    expect(first.results![0]).toEqual(result)
    const current = { delivery_id: result.delivery_id, file_entry_id: result.file_entry_id }
    expect(listWorkTargets(turn).visible.work.some((row) => row.work_id === child.workRef)).toBe(false)
    await expect(
      dispatchWork(turn, { message: text, workRef: child.workRef, expectedRevision: child.revision })
    ).rejects.toThrow()
    const reply = findTool('reply')
    const report = (assignment_id: string, label: typeof current) =>
      reply.execute(turn, { ...done, assignment_id, attachments: [label] }, signal)
    expect((await report(first.assignment_id, { ...current, delivery_id: b.deliveryId })).isError).toBe(true)
    expect((await report(second.assignment_id, current)).isError).toBe(true)
    expect(replies()).toHaveLength(0)
    expect(JSON.parse((await report(first.assignment_id, current)).output)).toEqual({
      reported: true,
      final: true,
      assignment_id: a.deliveryId,
      message_id: replies()[0].id
    })
    expect(replies().map((row) => row.deliveryInReplyTo)).toEqual([a.deliveryId])
    expect(publications.work(a.workRef).artifacts).toMatchObject([{ fileEntryId: file.id, name: 'approved.csv' }])
    expect(state(b.deliveryId)?.outcome).toBeNull()
    expect((await list.execute(turn, {}, signal)).output).not.toContain(result.name)
  })

  it('cancels only the current delivery of direct project work and checks the live worker turn', async () => {
    const global = await dispatchWork(begin(), { message: text, workspace_id: project })
    const owner = seedCoordinatorTurn(dbh.db, project)
    const next = (id: string) =>
      owner.next(id, text, (session, source) => publications.recordInputTx(dbh.db, session, source))
    const first = await dispatchWork(next('initial'), { message: text })
    const cancel = findTool('cancel_work')
    const request = (turn: TrustedTurn, delivery_id: string) =>
      cancel.execute(turn, { delivery_id }, new AbortController().signal)
    const stop = next('stop')
    expect(await request(stop, global.deliveryId)).toMatchObject({ isError: true })
    pa.assertWorkDeliveryTx(dbh.db, global.sessionId, global.deliveryId)
    expect(JSON.parse((await request(stop, first.deliveryId)).output)).toEqual({
      requested: true,
      delivery_id: first.deliveryId
    })
    const revised = await dispatchWork(next('reopen'), {
      message: text,
      workRef: first.workRef,
      expectedRevision: first.revision
    })
    const current = next('stop-again')
    expect(await request(current, first.deliveryId)).toMatchObject({ isError: true })
    const { sessionId, deliveryId } = revised
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, 'worker-turn'))
    owner.setWorkerTurn('independent-turn')
    expect(await request(current, deliveryId)).toMatchObject({ isError: true })
    expect(owner.abort).not.toHaveBeenCalled()
    owner.setWorkerTurn('worker-turn')
    expect(JSON.parse((await request(current, deliveryId)).output)).toEqual({
      requested: true,
      delivery_id: deliveryId
    })
    expect(owner.abort.mock.calls).toEqual([[sessionId, 'worker-turn']])
  })

  it('rejects a background receipt and a missing project source when cancelling direct work', async () => {
    const owner = seedCoordinatorTurn(dbh.db, project)
    const next = (id: string) =>
      owner.next(id, text, (session, source) => publications.recordInputTx(dbh.db, session, source))
    const initial = next('initial')
    const first = await dispatchWork(initial, { message: text })
    const second = await dispatchWork(initial, { message: 'Verify risks.' })
    await cancelWork(initial, first.deliveryId)
    const [receipt] = messages.listAcceptedSessionDeliveries(owner.sessionId)
    const completion = owner.receive(receipt.id)
    await expect(cancelWork(completion, second.deliveryId)).rejects.toThrow()
    settle(completion)
    const current = next('stop')
    dbh.db
      .update(inputs)
      .set({ data: sql`json_remove(${inputs.data}, '$.paInput')` })
      .where(eq(inputs.id, initial.sourceRef))
      .run()
    await expect(cancelWork(current, second.deliveryId)).rejects.toThrow()
    expect(messages.getSessionMessage(second.sessionId, second.deliveryId).delivery?.status).toBe('accepted')
  })

  it('reserves cancellation of delegated children for the global owner even with the raw delivery id', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserveRisks())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    await expect(cancelWork(start, child.deliveryId)).rejects.toThrow()
    settle(start)
    const turn = owner.receive(b.deliveryId)
    await expect(cancelWork(turn, child.deliveryId)).rejects.toThrow()
    const direct = owner.next('direct', text, (session, source) => publications.recordInputTx(dbh.db, session, source))
    await expect(cancelWork(direct, child.deliveryId)).rejects.toThrow()
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
  })

  it.each([done.message, 'Second report verified'])(
    'requires an explicit target for "%s" when an open assignment and a final replay are available',
    async (message) => {
      const origin = begin()
      const a = await coordinateProject(origin, reserve())
      const b = await coordinateProject(origin, reserveRisks())
      const owner = seedCoordinatorTurn(dbh.db, project)
      expect(settle(owner.receive(a.deliveryId))).toBeNull()
      const turn = owner.receive(b.deliveryId)
      const reply = findTool('reply')
      const listWork = findTool('list_work')
      const signal = new AbortController().signal
      const { assignments: options }: { assignments: ReturnType<typeof listParentAssignments> } = JSON.parse(
        (await listWork.execute(turn, {}, signal)).output
      )
      expect(options).toHaveLength(2)
      const first = options.find((choice) => choice.title === reportAcceptance)!
      const remaining = options.find((choice) => choice.title === risksAcceptance)!
      const firstReply = { ...done, assignment_id: first.assignment_id }
      const secondReply = { ...done, message }
      const committed = await reply.execute(turn, firstReply, signal)
      const firstFinal = state(a.deliveryId)?.finalDeliveryId
      expect(JSON.parse(committed.output)).toEqual({
        reported: true,
        final: true,
        assignment_id: a.deliveryId,
        message_id: firstFinal
      })
      expect(firstFinal).toBeTruthy()
      expect(JSON.parse((await listWork.execute(turn, {}, signal)).output)).toMatchObject({
        assignments: [remaining]
      })

      const ambiguous = await reply.execute(turn, secondReply, signal)
      expect(ambiguous.isError).toBe(true)
      expect(JSON.parse(ambiguous.output)).toEqual({ code: 'AMBIGUOUS_TARGET', choices: [remaining] })
      expect(await reply.execute(turn, firstReply, signal)).toEqual(committed)
      expect(state(b.deliveryId)).toMatchObject({ outcome: null, finalDeliveryId: null })
      expect(replies().map((row) => [row.id, row.deliveryInReplyTo])).toEqual([[firstFinal, a.deliveryId]])

      const selected = { ...secondReply, assignment_id: remaining.assignment_id }
      const secondCommitted = await reply.execute(turn, selected, signal)
      expect(await reply.execute(turn, selected, signal)).toEqual(secondCommitted)
      expect(await reply.execute(turn, firstReply, signal)).toEqual(committed)
      const secondFinal = state(b.deliveryId)?.finalDeliveryId
      expect(JSON.parse(secondCommitted.output)).toEqual({
        reported: true,
        final: true,
        assignment_id: b.deliveryId,
        message_id: secondFinal
      })
      expect(state(a.deliveryId)).toMatchObject({ outcome: 'success', finalDeliveryId: firstFinal })
      expect(state(b.deliveryId)).toMatchObject({ outcome: 'success', finalDeliveryId: secondFinal })
      expect(replies().map((row) => [row.id, row.deliveryInReplyTo])).toEqual([
        [firstFinal, a.deliveryId],
        [secondFinal, b.deliveryId]
      ])
    }
  )

  it('rolls back a failed final, races cancellation, and will not claim success for an unrelated branch', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const turn = owner.receive(a.deliveryId)
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER no_final BEFORE UPDATE OF final_delivery_id ON assistant_assignment BEGIN SELECT RAISE(ABORT,'fail at commit'); END;"
    )
    try {
      await expect(replyToParent(turn, done)).rejects.toThrow()
      expect(state(a.deliveryId)?.outcome).toBeNull()
      expect(replies()).toHaveLength(0)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER no_final')
    }
    await Promise.allSettled([cancelWork(origin, a.deliveryId), replyToParent(turn, done)])
    const rows = replies()
    expect(rows).toHaveLength(1)
    expect(state(a.deliveryId)?.finalDeliveryId).toBe(rows[0].id)
    expect(['success', 'cancelled']).toContain(state(a.deliveryId)?.outcome)
    dbh.db.update(inputs).set({ parentId: origin.sourceRef }).where(eq(inputs.id, rows[0].id)).run()
    expect(pa.readCoordinatorReceipt(host.sessionId, rows[0].id)).toBeUndefined()
  })

  it('closes a cancelled start once, rejects late work and does not interrupt a different active turn', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const turn = owner.receive(a.deliveryId)
    owner.setWorkerTurn('something-else')
    await cancelWork(origin, a.deliveryId)
    await cancelWork(origin, a.deliveryId)
    expect(state(a.deliveryId)?.outcome).toBe('cancelled')
    await expect(replyToParent(turn, done)).rejects.toThrow()
    await expect(dispatchWork(turn, { message: text })).rejects.toThrow()
    expect(replies().map((r) => r.deliveryInReplyTo)).toEqual([a.deliveryId])
    expect(owner.abort).not.toHaveBeenCalled()
    expect(publications.work(a.workRef).status).toBe('cancelled')
  })

  it('binds the advertised project command to the approved workspace, material and current revision', async () => {
    host.next('earlier', 'Private payroll from another request.')
    const origin = begin()
    const projectTool = findTool('coordinate_project')
    const targets = listWorkTargets(origin).visible
    const { title, message, acceptance } = reserve()
    const args = {
      title,
      message,
      acceptance,
      workspace_id: targets.workspaces.find((location) => location.project)!.workspace_id
    }
    const approved = projectTool.describeApproval!(origin, args)
    expect(approved.preview).toMatchObject({
      kind: 'dispatch-work',
      scope: 'workspace',
      instructions: [
        expect.stringContaining(text),
        expect.stringContaining(args.message),
        expect.stringContaining(reportAcceptance)
      ]
    })
    const signal = new AbortController().signal
    pa.updateProject(project, { expectedRevision: pa.resolveProject(project).revision, instructions: 'New scope' })
    expect(await projectTool.execute(origin, args, signal, approved.identity)).toMatchObject({ isError: true })
    expect(pa.resolveProject(project).binding).toBe('unbound')
    const refresh = projectTool.describeApproval!(origin, args)
    const accepted = await projectTool.execute(origin, args, signal, refresh.identity)
    expect(JSON.parse(accepted.output)).toMatchObject({ accepted: true })
    const owner = seedCoordinatorTurn(dbh.db, project)
    const handoff = messages.getSessionMessage(owner.sessionId, all()[0].deliveryId)
    const delivered = handoff.data.parts?.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    expect(delivered).toEqual(refresh.preview.kind === 'dispatch-work' ? refresh.preview.instructions : undefined)
    expect(JSON.stringify(delivered)).not.toContain('Private payroll')
    const turn = owner.receive(all()[0].deliveryId)
    const reply = findTool('reply')
    expect(await reply.execute(turn, { ...done, sessionId: host.sessionId }, signal)).toMatchObject({ isError: true })
    for (const [invalid, field] of [
      [{ message: 'missing outcome', final: true }, 'outcome'],
      [{ ...done, final: false }, 'outcome'],
      [{ ...done, outcome: 'failed', attachments: [{ delivery_id: 'd', file_entry_id: 'f' }] }, 'attachments'],
      [{ ...done, assignment_id: 'not-a-current-assignment' }, 'assignment_id']
    ] as const) {
      const result = await reply.execute(turn, invalid, signal)
      expect(result.isError).toBe(true)
      expect(result.output).toContain(field)
      expect(result.output).not.toContain('not-a-current-assignment')
    }
    expect(replies()).toHaveLength(0)
    const committed = await reply.execute(turn, done, signal)
    expect(JSON.parse(committed.output)).toMatchObject({ reported: true })
    expect(await reply.execute(turn, done, signal)).toEqual(committed)
    expect(await reply.execute(turn, { ...done, message: 'A different result' }, signal)).toMatchObject({
      isError: true
    })
    const [work] = all()
    const [final] = replies()
    expect(final.deliveryInReplyTo).toBe(work.deliveryId)
    expect(state(work.deliveryId)).toMatchObject({ outcome: 'success', finalDeliveryId: final.id })
    expect(replies()).toHaveLength(1)
  })

  it('keeps the active head and the next receipt branch stable during a routine update', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const start = seedCoordinatorTurn(dbh.db, project).receive(a.deliveryId)
    messages.selectBranch(host.sessionId, origin.turnRef)
    const alert = await replyToParent(start, { ...progress, needs_attention: true })
    expect(messages.captureHead(host.sessionId)).toBe(alert.deliveryId)
    const silent = await replyToParent(start, { final: false, message: 'Checking the next file' })
    expect(messages.captureHead(host.sessionId)).toBe(alert.deliveryId)
    expect(messages.branchTip(host.sessionId, alert.deliveryId)).toBe(alert.deliveryId)
    const final = await replyToParent(start, done)
    expect(messages.captureHead(host.sessionId)).toBe(final.deliveryId)
    expect(messages.branchTip(host.sessionId, origin.turnRef)).toBe(final.deliveryId)
    expect(messages.sharesBranch(host.sessionId, silent.deliveryId, final.deliveryId)).toBe(false)
    const history = messages.listSessionMessages(host.sessionId).items
    expect(history.find((row) => row.id === final.deliveryId)?.siblings).toEqual([final.deliveryId])
  })

  it('keeps routine progress out of recovery and wakes the owner once for an explicit request', async ({
    onTestFinished
  }) => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const start = seedCoordinatorTurn(dbh.db, project).receive(a.deliveryId)
    const events: string[] = []
    const subscription = onCoordinatorEvent((event) => {
      if (event.kind === 'receipt' && event.sessionId === host.sessionId) events.push(event.ref)
    })
    onTestFinished(() => subscription.dispose())
    const update = { final: false, message: 'Blocked on the last check' }
    const silent = await replyToParent(start, update)
    expect(await replyToParent(start, { ...update, needs_attention: false })).toEqual(silent)
    expect(messages.listRecoverableSessionDeliveries(host.sessionId)).toEqual([])
    expect(events).toEqual([])
    expect(() => pa.assertCoordinatorClaimTx(dbh.db, host.sessionId, silent.deliveryId)).toThrow()
    const request = { ...update, needs_attention: true }
    const reply = findTool('reply')
    const signal = new AbortController().signal
    const alert = await reply.execute(start, request, signal)
    const { message_id, attention_queued } = JSON.parse(alert.output)
    expect(attention_queued).toBe(true)
    expect(message_id).not.toEqual(silent.deliveryId)
    expect(await reply.execute(start, request, signal)).toEqual(alert)
    expect(messages.listAcceptedSessionDeliveries(host.sessionId).map((m) => m.id)).toEqual([message_id])
    expect(events).toEqual([message_id])
    const result = { ...done, message: update.message }
    const final = await replyToParent(start, { ...result, needs_attention: false })
    expect(await replyToParent(start, { ...result, needs_attention: true })).toEqual(final)
    expect(events).toEqual([message_id, final.deliveryId])
    messages.selectBranch(host.sessionId, final.deliveryId)
    const accepted = messages.listAcceptedSessionDeliveries(host.sessionId)
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, accepted)?.id).toBe(final.deliveryId)
    expect(messages.listRecoverableSessionDeliveries(host.sessionId).map((m) => m.id)).toEqual([final.deliveryId])
    expect(messages.getSessionMessage(host.sessionId, message_id).delivery).toMatchObject({
      status: 'consumed',
      projectEvent: { kind: 'progress', startId: a.deliveryId }
    })
  })

  it('retires only unclaimed requests for the assignment that closed', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserveRisks())
    const projectHost = seedCoordinatorTurn(dbh.db, project)
    settle(projectHost.receive(b.deliveryId))
    const start = projectHost.receive(a.deliveryId)
    const request = { ...progress, needs_attention: true, assignment_id: a.deliveryId }
    const current = await replyToParent(start, request)
    const active = host.receive(current.deliveryId)
    const pending = await replyToParent(start, { ...request, message: 'Still waiting' })
    const sibling = await replyToParent(start, { ...request, assignment_id: b.deliveryId })
    const final = await replyToParent(start, { ...done, assignment_id: a.deliveryId })
    expect(messages.getSessionMessage(host.sessionId, current.deliveryId).delivery).toMatchObject({
      status: 'delivering',
      turnRef: active.turnRef
    })
    expect(messages.getSessionMessage(host.sessionId, pending.deliveryId).delivery?.status).toBe('consumed')
    expect(messages.listAcceptedSessionDeliveries(host.sessionId).map((m) => m.id)).toEqual([
      sibling.deliveryId,
      final.deliveryId
    ])
  })

  it('shows only the latest verified progress on an explicit work lookup', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserveRisks())
    const start = seedCoordinatorTurn(dbh.db, project).receive(a.deliveryId)
    await replyToParent(start, { ...progress, assignment_id: a.deliveryId })
    const latest = await replyToParent(start, { message: 'Second pass', final: false, assignment_id: a.deliveryId })
    const next = host.next('status', 'How is the report coming along?')
    expect(listWorkTargets(next).visible.work.some((row) => 'progress' in row)).toBe(false)
    expect(listWorkTargets(next, b.workRef).visible.work[0]).not.toHaveProperty('progress')
    const lookup = () => listWorkTargets(next, a.workRef).visible.work[0]
    expect(lookup()).toMatchObject({ progress: { message_id: latest.deliveryId, message: 'Second pass' } })
    expect(lookup()).not.toHaveProperty('receipt')
    dbh.db.update(inputs).set({ deliverySenderSessionId: host.sessionId }).where(eq(inputs.id, latest.deliveryId)).run()
    expect(lookup()).not.toHaveProperty('progress')
  })

  it('never upgrades an internal progress event to a public completion or repeats a closed outcome', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const info = await replyToParent(start, { ...progress, needs_attention: true })
    const event = host.receive(info.deliveryId)
    expect(claimMissingResponses([event])).toEqual([])
    await expect(publishToUser(event, { message: 'Complete' })).rejects.toThrow()
    await publishToUser(event, { message: 'Checking the numbers', kind: 'progress' })
    expect(publications.conversation().entries.map((entry) => entry.kind)).toEqual(['input', 'progress'])
    const final = await replyToParent(start, done)
    await expect(publishToUser(event, { message: 'Stale progress', kind: 'progress' })).rejects.toThrow()
    expect(state(a.deliveryId)?.finalDeliveryId).toBe(final.deliveryId)
  })

  it('gives a later project decision a scoped summary of earlier direct work without the other project or private title', async () => {
    const earlier = host.next('previous', text + ' unrelated salary')
    const previous = await dispatchWork(earlier, { title: 'unrelated salary', message: text, workspace_id: project })
    await dispatchWork(earlier, { message: 'unrelated salary' })
    const item = await coordinateProject(begin(), { ...reserve(), title: 'private payroll memo' })
    const owner = seedCoordinatorTurn(dbh.db, project)
    const turn = owner.receive(item.deliveryId)
    const visible = listWorkTargets(turn).visible
    expect(visible.previousWork).toMatchObject([
      {
        title: text,
        status: 'accepted',
        work_id: previous.workRef,
        revision: previous.revision,
        session_id: previous.sessionId,
        delivery_id: previous.deliveryId
      }
    ])
    expect(visible.assignments).toMatchObject([{ title: reportAcceptance, acceptance: reportAcceptance }])
    expect(JSON.stringify(visible)).not.toContain('private payroll memo')
    expect(JSON.stringify(visible)).not.toContain('unrelated salary')
    expect(() => listWorkTargets(turn).work(previous.workRef, previous.revision)).toThrow()
  })

  it('rejects project peer work, a custom executor, and a forged start before spending any slot', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const turn = owner.receive(a.deliveryId)
    await expect(dispatchWork(turn, { message: text, workspace_id: 'foreign' })).rejects.toThrow()
    await expect(dispatchWork(turn, { message: text, target_agent_id: origin.agentId })).rejects.toThrow()
    await expect(replyToParent(origin, done)).rejects.toThrow()
    expect(listWorkTargets(turn).visible.sessions).toEqual([])
    expect(all()).toHaveLength(1)
    dbh.db.update(assignments).set({ replyAnchor: 'unrelated' }).where(eq(assignments.deliveryId, a.deliveryId)).run()
    expect(pa.readCoordinatorReceipt(turn.sessionId, a.deliveryId)).toBeUndefined()
    await expect(replyToParent(turn, done)).rejects.toThrow()
    expect(replies()).toHaveLength(0)
  })
})
