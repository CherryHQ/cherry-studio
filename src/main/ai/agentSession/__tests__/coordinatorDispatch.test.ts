import { tmpdir } from 'node:os'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { jobScheduleTable } from '@data/db/schemas/job'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { buildAgentUserContent } from '@main/ai/runtime/agentUserContent'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import {
  cancelWork,
  describeDispatchWork,
  dispatchWork,
  listWorkTargets,
  type WorkReceipt
} from '../coordinatorDispatch'
import { onCoordinatorEvent } from '../coordinatorEvents'
import { readCoordinatorFacts } from '../paAccess'
import { recoverSessionDeliveries } from '../recoverSessionDeliveries'

describe('coordinator work dispatch', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>

  beforeEach(() => {
    host = seedCoordinatorTurn(dbh.db)
    dbh.db
      .insert(agentTable)
      .values({
        id: 'assistant',
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values(
        ['A', 'B'].map((id, index) => ({ id, name: id, path: '/tmp/' + id, type: 'user', orderKey: 'b' + index }))
      )
      .run()
    sessions.create({ agentId: 'assistant', name: 'Recent', workspace: { type: 'user', workspaceId: 'B' } })
  })
  afterEach(() => {
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })

  const rows = () => dbh.db.select().from(assistantWorkTable).all()
  function finish(receipt: WorkReceipt) {
    const { sessionId, deliveryId } = receipt
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Report ready' }] } }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, reply.id))
    const result = messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })
    return { result: result!, reply }
  }
  it('emits only committed delivery references for dispatch and cancellation, including a replayed request', async ({
    onTestFinished
  }) => {
    const received: unknown[] = []
    const subscription = onCoordinatorEvent((event) => {
      if (event.kind === 'input' || event.kind === 'receipt') {
        const message = messages.getSessionMessage(event.sessionId, event.ref)
        received.push({ event, state: message.delivery?.status })
      }
    })
    onTestFinished(() => subscription.dispose())
    const turn = host.next('request')
    const args = { message: 'Prepare report' }
    const first = await dispatchWork(turn, args)
    await dispatchWork(turn, args)
    await cancelWork(turn, first.deliveryId)
    expect(received).toEqual([
      { event: { kind: 'input', sessionId: first.sessionId, ref: first.deliveryId }, state: 'accepted' },
      { event: { kind: 'receipt', sessionId: host.sessionId, ref: expect.any(String) }, state: 'accepted' }
    ])
  })

  it('uses the selected workspace and worktree instead of the sender or the target’s latest session', async () => {
    dbh.db
      .insert(agentWorkspaceEnvironmentTable)
      .values({
        id: 'tree',
        name: 'Checkout',
        path: tmpdir(),
        workspaceId: 'A',
        pluginId: 'git',
        provisionerId: 'test'
      })
      .run()
    const turn = host.next('request', 'Write the report')
    const args = { message: 'Write the report', workspace_id: 'A', environment: 'tree' }
    const [first, replayed] = await Promise.all([dispatchWork(turn, args), dispatchWork(turn, args)])
    expect(replayed).toEqual(first)
    expect(rows()).toHaveLength(1)
    const created = sessions.getById(first.sessionId)
    expect(created.agentId).toBe('assistant')
    expect(created.name).toBe('Write the report')
    expect(created.workspaceId).toBe('A')
    expect(created.environment?.path).toBe(tmpdir())
    expect(pa.getPurpose(first.sessionId)).toBe('worker')
    expect(() => sessions.getById(first.sessionId, { ordinaryOnly: true })).toThrow()
    expect(host.kick.mock.calls).toEqual([[first.sessionId]])
    const request = messages.getSessionMessage(first.sessionId, first.deliveryId)
    expect(request.delivery).toMatchObject({ status: 'accepted', replyPolicy: 'completion', coordinated: true })
    const content = buildAgentUserContent(request)
    expect(content).toContain('Write the report')
    for (const value of [host.sessionId, host.agentId, first.deliveryId, first.sessionId])
      expect(content).not.toContain(value)
    await expect(dispatchWork(turn, { ...args, workspace_id: 'B', environment: undefined })).rejects.toThrow()
    dbh.db.update(agentWorkspaceEnvironmentTable).set({ releasedAt: Date.now() }).run()
    expect(() => pa.assertWorkDeliveryTx(dbh.db, first.sessionId, first.deliveryId)).toThrow()
    await expect(
      dispatchWork(host.next('later', 'revise'), { message: 'revise', workRef: first.workRef, expectedRevision: 1 })
    ).rejects.toThrow()
    expect(rows()).toHaveLength(1)
  })
  it('uses the coordinator model only for a default worker without a model, leaving ordinary defaults alone', async () => {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'provider', name: 'Provider', isEnabled: true, orderKey: 'p0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'provider::model',
        providerId: 'provider',
        modelId: 'model',
        name: 'Model',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    dbh.db.update(agentTable).set({ model: 'provider::model' }).where(eq(agentTable.id, host.agentId)).run()
    const receipt = await dispatchWork(host.next('source'), { message: 'Draft a report' })
    expect(sessions.getById(receipt.sessionId).model).toBe('provider::model')
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'assistant')).get()?.model).toBeNull()
    const ordinary = sessions.create({ agentId: 'assistant', name: 'Existing', workspace: { type: 'system' } })
    expect(ordinary.model).toBeNull()
  })

  it('keeps the owner and original branch for a revision and refuses a second writer or re-target', async () => {
    const first = await dispatchWork(host.next('first'), { message: 'Write report' })
    const { result, reply } = finish(first)
    expect(readCoordinatorFacts(host.sessionId, result.id)).toEqual([
      { kind: 'result', ref: expect.stringMatching(/^w[\w-]{12}$/), status: 'completed' }
    ])
    const separate = messages.saveMessage({
      sessionId: first.sessionId,
      parentId: seedSessionRoot(dbh.db, first.sessionId),
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'other' }] } }
    })
    dbh.db
      .update(agentSessionTable)
      .set({ activeNodeId: separate.id })
      .where(eq(agentSessionTable.id, first.sessionId))
      .run()
    const turn = host.next('second', 'Translate to English')
    const edit = { workRef: first.workRef, expectedRevision: first.revision, message: 'Translate to English' }
    await expect(dispatchWork(turn, { ...edit, workspace_id: 'A' })).rejects.toThrow()
    const second = await dispatchWork(turn, edit)
    expect(second).toMatchObject({ sessionId: first.sessionId, workRef: first.workRef, revision: 2 })
    expect(second.deliveryId).not.toEqual(first.deliveryId)
    const row = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, second.deliveryId))
      .get()
    expect(row?.parentId).toEqual(reply.id)
    expect(row?.delivery?.replyPolicy).toBe('completion')
    expect(readCoordinatorFacts(host.sessionId, result.id)).toEqual([])
    await expect(dispatchWork(host.next('third'), edit)).rejects.toThrow()
    expect(rows()).toHaveLength(2)
  })
  it('allows linking only after all task bindings end, even when a report remains linked', () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Personal', workspace: { type: 'system' } })
    for (const id of ['a', 'b']) {
      dbh.db
        .insert(jobScheduleTable)
        .values({
          id,
          type: 'agent.task',
          name: id,
          trigger: { kind: 'interval', ms: 60_000 },
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' }
        })
        .run()
      expect(
        sessions.bindTaskScheduleTx(dbh.db, { taskScheduleId: id, sessionId: session.id, expectedAgentId: 'assistant' })
      ).toBe(true)
    }
    agentTaskConversationService.linkTx(dbh.db, 'a', session.id)
    expect(() => pa.setLinkedSession(session.id, true)).toThrow()
    sessions.clearTaskScheduleTx(dbh.db, 'a')
    expect(() => pa.setLinkedSession(session.id, true)).toThrow()
    sessions.clearTaskScheduleTx(dbh.db, 'b')
    expect(agentTaskConversationService.listTaskIdsForSessionsTx(dbh.db, [session.id])).toEqual(['a'])
    expect(() => pa.setLinkedSession(session.id, true)).not.toThrow()
  })
  it('checks the current ordinary grant on dispatch, claim, and receipt without changing the original entry', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Personal', workspace: { type: 'system' } })
    const origin = host.next('first', 'Write report')
    const args = { message: 'Write report', target_session_id: session.id }
    await expect(dispatchWork(origin, args)).rejects.toThrow()
    pa.setLinkedSession(session.id, true)
    const work = await dispatchWork(origin, args)
    expect(() => pa.assertWorkDeliveryTx(dbh.db, session.id, work.deliveryId)).not.toThrow()
    const { result } = finish(work)
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)?.requestId).toBe(work.deliveryId)
    pa.setLinkedSession(session.id, false)
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)).toBeUndefined()
    expect(sessions.getById(session.id, { ordinaryOnly: true }).id).toBe(session.id)
    pa.setLinkedSession(session.id, true)
    await expect(dispatchWork(origin, args)).rejects.toThrow()
    expect(listWorkTargets(origin).visible.work).toHaveLength(0)
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)).toBeUndefined()
  })
  it('separates independent jobs and rejects a disabled, unregistered or protected executor without partial writes', async () => {
    const origin = host.next('first', 'write a and b')
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'disabled', type: 'local', name: 'Disabled', orderKey: 'c1', instructions: '' },
        { id: 'explicit', type: 'pi-durable', name: 'Editor', orderKey: 'c2', instructions: '' }
      ])
      .run()
    const before = dbh.db.select().from(agentSessionTable).all().length
    for (const target of ['disabled', host.agentId, 'unknown']) {
      await expect(dispatchWork(origin, { message: 'write', target_agent_id: target })).rejects.toThrow()
    }
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
    const one = await dispatchWork(origin, { message: 'a', item: 1 })
    const two = await dispatchWork(origin, { message: 'b', item: 2, target_agent_id: 'explicit' })
    expect(sessions.getById(two.sessionId).agentId).toBe('explicit')
    expect(sessions.getById(two.sessionId).workspaceId).not.toBe(sessions.getById(one.sessionId).workspaceId)
    expect(rows()).toHaveLength(2)
  })
  it('rolls back the new session, first delivery and work metadata together on persistence failure', async () => {
    const origin = host.next('first')
    const count = () =>
      [agentSessionTable, agentSessionMessageTable, agentWorkspaceTable, assistantWorkTable].map(
        (table) => dbh.db.select().from(table).all().length
      )
    const before = count()
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER reject_work BEFORE INSERT ON assistant_work BEGIN SELECT RAISE(ABORT, 'rollback proof'); END"
    )
    try {
      await expect(dispatchWork(origin, { message: 'write' })).rejects.toThrow()
    } finally {
      dbh.sqlite.exec('DROP TRIGGER reject_work')
    }
    expect(count()).toEqual(before)
    expect(host.kick).not.toHaveBeenCalled()
  })
  it('keeps cancellation scoped to the owned delivery and preserves a newer live turn', async () => {
    const origin = host.next('first')
    const one = await dispatchWork(origin, { message: 'write' })
    const two = await dispatchWork(origin, { message: 'read', item: 2 })
    await cancelWork(origin, one.deliveryId)
    await cancelWork(origin, one.deliveryId)
    const results = messages.listAcceptedSessionDeliveries(host.sessionId)
    expect(results).toHaveLength(1)
    expect(readCoordinatorFacts(host.sessionId, results[0].id)[0]).toMatchObject({ status: 'cancelled' })
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, two.sessionId, two.deliveryId, 'old-reply'))
    host.setWorkerTurn('user-reply')
    await expect(cancelWork(origin, two.deliveryId)).rejects.toThrow()
    expect(host.abort).not.toHaveBeenCalled()
    host.setWorkerTurn('old-reply')
    await cancelWork(origin, two.deliveryId)
    expect(host.abort.mock.calls).toEqual([[two.sessionId, 'old-reply']])
  })
  it('reconstructs one missing completion on restart and ignores a late failure for the original request', async () => {
    const first = await dispatchWork(host.next('first'), { message: 'Write report' })
    const { sessionId, deliveryId } = first
    const stale = messages.getSessionMessage(sessionId, deliveryId)
    const done = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Done' }] } }
    })
    messages.linkReply(sessionId, [deliveryId], done.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, done.id))
    recoverSessionDeliveries()
    recoverSessionDeliveries()
    messages.failSessionDelivery(stale, { code: 'CANCELLED', message: 'late failure' })
    const results = messages.listAcceptedSessionDeliveries(host.sessionId)
    expect(results).toHaveLength(1)
    expect(readCoordinatorFacts(host.sessionId, results[0].id)).toEqual([
      { kind: 'result', ref: expect.stringMatching(/^w[\w-]{12}$/), status: 'completed' }
    ])
    expect(messages.getSessionMessage(sessionId, deliveryId).delivery?.status).toBe('consumed')
    expect(host.kick).toHaveBeenCalledOnce()
  })
  it('distinguishes two linked destinations with the same name and agent before approval', () => {
    const origin = host.next('linked', 'Check this.')
    const targets = Array.from({ length: 2 }, () =>
      sessions.create({ agentId: 'assistant', name: 'Review', workspace: { type: 'system' } })
    )
    for (const target of targets) pa.setLinkedSession(target.id, true)
    const views = targets.map(
      ({ id }) => describeDispatchWork(origin, { target_session_id: id, message: 'Check this.' }).preview
    )
    expect(views).toMatchObject(
      targets.map(({ id }) => ({ conversationName: 'Review', conversationLabel: id.slice(-8) }))
    )
    expect(views[0]).not.toEqual(views[1])
  })
  it('replays an acknowledged tool revision once even after its short reference was superseded', async () => {
    const first = await dispatchWork(host.next('first'), { message: 'Write report' })
    finish(first)
    const origin = host.next('second')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const args = { title: 'Weekly', message: 'Translate', work: listWorkTargets(origin).visible.work[0].ref, item: 1 }
    expect(tool.describeApproval!(origin, args).preview).toMatchObject({ workRef: first.workRef, revision: 1 })
    const original = await tool.execute(origin, args, signal)
    const replay = tool.describeApproval!(origin, args)
    expect(replay.preview.kind).toBe('work-receipt')
    expect(await tool.execute(origin, args, signal, replay.identity)).toEqual(original)
    expect(() => tool.describeApproval!(origin, { ...args, message: 'Send' })).toThrow()
    expect(await tool.execute(origin, { ...args, message: 'Send' }, signal)).toMatchObject({ isError: true })
    expect(rows().map((r) => r.revision)).toEqual([1, 2])
  })
  it('matches a receipt to one of two identically named works by its current short reference', async () => {
    const origin = host.next('pair')
    const args = { title: 'Weekly', message: 'Report' }
    const first = await dispatchWork(origin, args)
    await dispatchWork(origin, { ...args, item: 2 })
    const { result } = finish(first)
    const receipt = host.receive(result.id)
    const [fact] = readCoordinatorFacts(host.sessionId, result.id)
    const targets = listWorkTargets(receipt)
    expect(targets.visible.work).toHaveLength(2)
    expect(fact.ref).not.toBe(first.workRef)
    expect(targets.work(fact.ref)?.deliveryId).toBe(first.deliveryId)
    await expect(cancelWork(receipt, first.deliveryId)).rejects.toThrow()
  })
  it('delivers the approved message alone to a linked session and on revision', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Existing', workspace: { type: 'system' } })
    const origin = host.next('request', 'Check total. Private detail.')
    pa.setLinkedSession(session.id, true)
    const input = { target_session_id: session.id, message: 'Verify the sum.' }
    const { preview, identity } = describeDispatchWork(origin, input)
    expect(preview).toMatchObject({ instructions: [input.message] })
    const work = await dispatchWork(origin, input, undefined, identity)
    expect(messages.getSessionMessage(session.id, work.deliveryId).data.parts).toEqual([
      { type: 'text', text: input.message }
    ])
    finish(work)
    const revision = await dispatchWork(host.next('revision', 'Check tax.'), {
      workRef: work.workRef,
      expectedRevision: 1,
      message: 'Review sales tax.'
    })
    expect(messages.getSessionMessage(session.id, revision.deliveryId).data.parts).toEqual([
      { type: 'text', text: 'Review sales tax.' }
    ])
  })
  it('does not substitute a replacement link while preparing a delivery', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Selected', workspace: { type: 'system' } })
    const origin = host.next('source', 'Use the quote.')
    pa.setLinkedSession(session.id, true)
    const pending = dispatchWork(origin, {
      message: 'Use the quote.',
      target_session_id: session.id
    })
    pa.setLinkedSession(session.id, false)
    pa.setLinkedSession(session.id, true)
    await expect(pending).rejects.toThrow()
    expect(rows()).toEqual([])
    expect(messages.listAcceptedSessionDeliveries(session.id)).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })
  it('does not reuse an old session reference after a grant changes between batch items', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Linked', workspace: { type: 'system' } })
    const origin = host.next('relink')
    pa.setLinkedSession(session.id, true)
    const [target] = listWorkTargets(origin).visible.sessions
    host.kick.mockImplementationOnce(() => {
      pa.setLinkedSession(session.id, false)
      pa.setLinkedSession(session.id, true)
    })
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const result = await tool.execute(
      origin,
      {
        items: [
          { item: 1, title: 'Report', message: 'Prepare report' },
          { item: 2, title: 'Review', message: 'Submit for review', session: target.ref }
        ]
      },
      new AbortController().signal
    )
    expect(JSON.parse(result.output)).toMatchObject({ items: [{ accepted: true }, { accepted: false }] })
    expect(result.isError).toBe(true)
    expect(messages.listAcceptedSessionDeliveries(session.id)).toEqual([])
    expect(rows()).toHaveLength(1)
  })
  it('rejects ambiguous batches and worktree creation before accepting any member', async () => {
    const origin = host.next('batch')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const first = { item: 1, title: 'First', message: 'Prepare first report' }
    const second = { item: 2, title: 'Second', message: 'Prepare second report' }
    for (const args of [
      { items: [first, { ...second, item: 1 }] },
      { items: [first, { ...second, new_worktree: true }] },
      { items: [first, second], new_worktree: true },
      { items: [first, second], ...first }
    ]) {
      expect(() => tool.describeApproval!(origin, args)).toThrow()
      expect(await tool.execute(origin, args, new AbortController().signal)).toMatchObject({ isError: true })
    }
    expect(rows()).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('delivers only the worker instructions and rejects unrecognized content fields', async () => {
    const origin = host.next('mixed', 'Proofread Article A. Keep confidential: article B.')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const request = {
      title: 'Article A',
      message: 'Check the spelling in Article A.',
      item: 1
    }
    const legacy = { ...request, source_excerpts: ['Proofread Article A.'] }
    expect(await tool.execute(origin, legacy, signal)).toMatchObject({ isError: true })
    expect(rows()).toHaveLength(0)
    const response = await tool.execute(origin, request, signal)
    expect(JSON.parse(response.output)).toMatchObject({ accepted: true })
    const [work] = rows()
    const message = messages.getSessionMessage(work.sessionId, work.deliveryId)
    expect(message.data.parts).toEqual([{ type: 'text', text: request.message }])
    expect(await tool.execute(origin, legacy, signal)).toMatchObject({ isError: true })
    expect(
      await tool.execute(origin, { ...request, item: 3, parts: [{ type: 'file', url: 'file:///tmp/outside' }] }, signal)
    ).toMatchObject({ isError: true })
    expect(rows()).toHaveLength(1)
    expect(host.kick).toHaveBeenCalledOnce()
  })
  it('rejects copied credentials, a stale turn, fabricated inputs and short references from another turn', async () => {
    const origin = host.next('first')
    await expect(dispatchWork({ ...origin }, { message: 'forged' })).rejects.toThrow()
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const args = { title: 'Report', message: 'Draft', item: 1 }
    expect(await tool.execute(origin, { ...args, target_session_id: 'raw' }, signal)).toMatchObject({ isError: true })
    const accepted = JSON.parse((await tool.execute(origin, args, signal)).output)
    expect(accepted).toMatchObject({ accepted: true, work: expect.any(String) })
    expect(JSON.stringify(listWorkTargets(origin).visible)).not.toContain(rows()[0].sessionId)
    const next = host.next('second')
    expect(() => listWorkTargets(next).work(accepted.work)).toThrow()
    await expect(dispatchWork(origin, { item: 2, message: 'late' })).rejects.toThrow()
    expect(rows()).toHaveLength(1)
  })
})
