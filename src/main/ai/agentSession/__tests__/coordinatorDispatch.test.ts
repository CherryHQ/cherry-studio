import { tmpdir } from 'node:os'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentProviderBindingTable, agentProviderTable } from '@data/db/schemas/agentProvider'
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
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { buildAgentUserContent } from '@main/ai/runtime/agentUserContent'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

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
        model: seedCoordinatorTargetModel(dbh.db),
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
    const { identity } = describeDispatchWork(turn, args)
    await expect(
      dispatchWork(turn, { message: args.message, workspace_id: 'B' }, undefined, identity)
    ).rejects.toThrow()
    expect(rows()).toEqual([])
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
    const [trusted, body] = content.split('<<<CHERRY_SESSION_CONTENT ')
    expect(trusted).toContain('<system-reminder>')
    expect(body).not.toContain('<system-reminder>')
    for (const value of [host.sessionId, host.agentId, first.deliveryId, first.sessionId])
      expect(content).not.toContain(value)
    dbh.db.update(agentWorkspaceEnvironmentTable).set({ releasedAt: Date.now() }).run()
    expect(() => pa.assertWorkDeliveryTx(dbh.db, first.sessionId, first.deliveryId)).toThrow()
    await expect(
      dispatchWork(host.next('later', 'revise'), { message: 'revise', workRef: first.workRef, expectedRevision: 1 })
    ).rejects.toThrow()
    expect(rows()).toHaveLength(1)
  })
  it('rejects receipts and retries when the same environment points at a different checkout', async () => {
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
    const turn = host.next('checkout')
    const args = { message: 'Write the report', workspace_id: 'A', environment: 'tree' }
    const first = await dispatchWork(turn, args)
    const { result } = finish(first)
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)?.requestId).toBe(first.deliveryId)
    dbh.db
      .update(agentWorkspaceEnvironmentTable)
      .set({ path: process.cwd() })
      .where(eq(agentWorkspaceEnvironmentTable.id, 'tree'))
      .run()
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)).toBeUndefined()
    expect(() => listWorkTargets(turn, first.workRef)).toThrow()
    await expect(dispatchWork(turn, args)).rejects.toThrow()
  })
  it.each(['missing model', 'disabled model', 'disabled provider', 'embedding model'])(
    'keeps Pi history readable while blocking dispatch for %s',
    async (reason) => {
      const origin = host.next('lookup')
      if (reason === 'missing model')
        dbh.db.update(agentTable).set({ model: null }).where(eq(agentTable.id, 'assistant')).run()
      if (reason === 'disabled model') dbh.db.update(userModelTable).set({ isEnabled: false }).run()
      if (reason === 'disabled provider') dbh.db.update(userProviderTable).set({ isEnabled: false }).run()
      if (reason === 'embedding model')
        dbh.db
          .update(userModelTable)
          .set({ capabilities: [MODEL_CAPABILITY.EMBEDDING] })
          .run()
      const ordinary = sessions.create({ agentId: 'assistant', name: 'Notes', workspace: { type: 'system' } })
      const turn = listWorkTargets(origin)
      expect.soft(turn.visible.sessions).not.toContainEqual(expect.objectContaining({ session_id: ordinary.id }))
      expect.soft(turn.visible.agents).not.toContainEqual(expect.objectContaining({ agent_id: 'assistant' }))
      const history = createCoordinatorTools().find(({ name }) => name === 'session_search')!
      const found = await history.execute(origin, { query: 'Notes' }, new AbortController().signal)
      expect(JSON.parse(found.output).sessions).toContainEqual(expect.objectContaining({ session_id: ordinary.id }))
      for (const target of [{ target_session_id: ordinary.id }, { target_agent_id: 'assistant' }]) {
        const args = { ...target, message: 'Check this.' }
        expect.soft(() => describeDispatchWork(origin, args)).toThrow()
        await expect.soft(dispatchWork(origin, args)).rejects.toThrow()
      }
      expect(rows()).toHaveLength(0)
    }
  )

  it('uses a session override and rechecks it before admission if the session loses its model', async () => {
    dbh.db.update(agentTable).set({ model: null }).where(eq(agentTable.id, 'assistant')).run()
    const session = sessions.create({
      agentId: 'assistant',
      name: 'Report',
      model: 'provider::model',
      workspace: { type: 'system' }
    })
    const origin = host.next('override')
    const args = { target_session_id: session.id, target_agent_id: 'assistant', message: 'Inspect.' }
    const targets = listWorkTargets(origin)
    expect(targets.visible.sessions).toContainEqual(expect.objectContaining({ session_id: session.id }))
    expect(targets.agent('assistant')).toBe('assistant')
    const pending = dispatchWork(origin, args)
    sessions.update(session.id, { model: null })
    await expect(pending).rejects.toThrow()
    expect(rows()).toHaveLength(0)
    sessions.update(session.id, { model: 'provider::model' })
    const receipt = await dispatchWork(origin, args)
    sessions.update(session.id, { model: null })
    expect(await dispatchWork(origin, args)).toEqual(receipt)
    expect(pa.readCoordinatorReceipt(host.sessionId, finish(receipt).result.id)?.requestId).toBe(receipt.deliveryId)
  })

  it.each(['session_id', 'agent_id'] as const)(
    'replays an accepted dispatch_work by %s after model removal without admitting new work',
    async (field) => {
      const origin = host.next('request')
      const target =
        field === 'agent_id'
          ? 'assistant'
          : sessions.create({ agentId: 'assistant', name: 'Report', workspace: { type: 'system' } }).id
      const tool = createCoordinatorTools().find(({ name }) => name === 'dispatch_work')!
      const signal = new AbortController().signal
      const args = { input_id: origin.sourceRef, [field]: target, title: 'Report', message: 'Check totals.' }
      const accepted = await tool.execute(origin, args, signal)
      expect(JSON.parse(accepted.output)).toMatchObject({ accepted: true })
      dbh.db.update(agentTable).set({ model: null }).where(eq(agentTable.id, 'assistant')).run()

      expect(await tool.execute(origin, args, signal)).toEqual(accepted)
      expect(tool.describeApproval!(origin, args).preview.kind).toBe('work-receipt')
      expect(await tool.execute(origin, { ...args, message: 'Replace totals.' }, signal)).toMatchObject({
        isError: true
      })
      expect(await tool.execute(origin, { ...args, title: 'Another report' }, signal)).toMatchObject({ isError: true })
      expect(rows()).toHaveLength(1)
      expect(host.kick).toHaveBeenCalledOnce()
    }
  )

  it('accepts a bound external harness without a provider model', async () => {
    runtimeDriverRegistry.register({
      type: 'local',
      validateSession: async () => {},
      connect: async () => {
        throw new Error('Unexpected connection')
      }
    })
    dbh.db
      .insert(agentTable)
      .values({ id: 'external', type: 'local', name: 'External', instructions: '', orderKey: 'e1' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'native', executable: 'fixture' }).run()
    dbh.db
      .insert(agentProviderBindingTable)
      .values({
        agentId: 'external',
        providerId: 'native',
        enabled: true,
        model: { kind: 'native-default' }
      })
      .run()
    const ordinary = sessions.create({ agentId: 'external', name: 'Local', workspace: { type: 'system' } })
    const origin = host.next('external')
    const turn = listWorkTargets(origin)
    expect(turn.visible.sessions).toContainEqual(expect.objectContaining({ session_id: ordinary.id }))
    expect(turn.visible.agents).toContainEqual(expect.objectContaining({ agent_id: 'external' }))
    await expect(
      dispatchWork(origin, { target_session_id: ordinary.id, message: 'Check this.' })
    ).resolves.toMatchObject({ sessionId: ordinary.id })
  })

  it('limits ordinary discovery, revision and cancellation to the project selected for this input', async () => {
    pa.enableProject({ workspaceId: 'A' })
    const chosen = sessions.create({
      agentId: 'assistant',
      name: 'Recent',
      workspace: { type: 'user', workspaceId: 'A' }
    })
    const first = await dispatchWork(host.next('before'), { message: 'First report', workspace_id: 'B' })
    const turn = host.next('project-a')
    publications.recordInputTx(dbh.db, turn.sessionId, turn.sourceRef, undefined, 'A')
    const choices = listWorkTargets(turn)
    expect(choices.visible.sessions).toMatchObject([{ session_id: chosen.id }])
    expect(() => listWorkTargets(turn, first.workRef)).toThrow()
    expect(() => choices.delivery(first.deliveryId)).toThrow()
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const args = { title: 'Report', message: 'Revise', delivery_id: first.deliveryId }
    expect(await tool.execute(turn, args, new AbortController().signal)).toMatchObject({ isError: true })
    await expect(cancelWork(turn, first.deliveryId)).rejects.toThrow()
    expect(messages.getSessionMessage(first.sessionId, first.deliveryId).delivery?.status).toBe('accepted')
    const second = await dispatchWork(turn, { message: 'Second report', target_session_id: chosen.id })
    expect(second.sessionId).toBe(chosen.id)
  })
  it('uses the coordinator model only for a default worker without a model, leaving ordinary defaults alone', async () => {
    dbh.db.update(agentTable).set({ model: null }).where(eq(agentTable.id, 'assistant')).run()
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
      expect.objectContaining({
        kind: 'result',
        workId: first.workRef,
        deliveryId: first.deliveryId,
        revision: 1,
        status: 'completed'
      })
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
  it('applies PA eligibility before limiting recent sessions, message hits and name hits', async () => {
    const create = (text: string) => {
      const session = sessions.create({ agentId: 'assistant', name: 'Inventory', workspace: { type: 'system' } })
      const note = messages.saveMessage({
        sessionId: session.id,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
      return { id: session.id, messageId: note.id }
    }
    const allowed = create('Stocktake notes from the warehouse')
    dbh.db.update(agentSessionTable).set({ lastActivityAt: 1 }).where(eq(agentSessionTable.id, allowed.id)).run()
    const blocked = create('Stocktake')
    dbh.db
      .insert(jobScheduleTable)
      .values({
        id: 'stocktake',
        type: 'agent.task',
        name: 'Stocktake',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      .run()
    agentTaskConversationService.bindTx(dbh.db, 'stocktake', blocked.id)

    const project = pa.enableProject({ workspaceId: 'B' })
    for (let index = 0; index < 20; index++)
      sessions.create({ agentId: 'assistant', name: 'Paused ' + index, workspace: { type: 'user', workspaceId: 'B' } })
    pa.updateProject('B', { state: 'paused', expectedRevision: project.revision })
    const origin = host.next('inventory')
    const tool = createCoordinatorTools().find((entry) => entry.name === 'session_search')!
    const search = async (query: string) => {
      const result = await tool.execute(origin, { query, limit: 1 }, new AbortController().signal)
      expect(result.isError, result.output).toBeFalsy()
      return JSON.parse(result.output).sessions
    }
    expect.soft(await search('Inventory')).toMatchObject([{ session_id: allowed.id }])
    expect
      .soft(await search('Stocktake'))
      .toMatchObject([{ session_id: allowed.id, matches: [{ message_id: allowed.messageId }] }])
    expect(listWorkTargets(origin).visible.sessions).toContainEqual(expect.objectContaining({ session_id: allowed.id }))
  })
  it('allows ordinary dispatch only after all task bindings end, even when a report remains linked', () => {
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
    const origin = host.next('task')
    const select = () => listWorkTargets(origin).session(session.id)
    expect(listWorkTargets(origin).visible.sessions).not.toContainEqual(
      expect.objectContaining({ session_id: session.id })
    )
    expect(select).toThrow()
    sessions.clearTaskScheduleTx(dbh.db, 'a')
    expect(select).toThrow()
    sessions.clearTaskScheduleTx(dbh.db, 'b')
    expect(agentTaskConversationService.listTaskIdsForSessionsTx(dbh.db, [session.id])).toEqual(['a'])
    expect(select).not.toThrow()
  })
  it('discovers ordinary sessions directly and rejects an altered workspace on receipt and replay', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Personal', workspace: { type: 'system' } })
    const origin = host.next('first', 'Write report')
    const args = { message: 'Write report', target_session_id: session.id }
    expect(listWorkTargets(origin).visible.sessions).toContainEqual(
      expect.objectContaining({ session_id: session.id, name: 'Personal' })
    )
    const work = await dispatchWork(origin, args)
    expect(() => pa.assertWorkDeliveryTx(dbh.db, session.id, work.deliveryId)).not.toThrow()
    const { result } = finish(work)
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)?.requestId).toBe(work.deliveryId)
    expect(listWorkTargets(origin, work.workRef).visible.work).toMatchObject([
      {
        work_id: work.workRef,
        delivery_id: work.deliveryId,
        revision: 1,
        session_id: session.id,
        receipt: { message_id: result.id, outcome: 'success', message: 'Report ready' }
      }
    ])
    dbh.db.update(agentSessionTable).set({ workspaceId: 'A' }).where(eq(agentSessionTable.id, session.id)).run()
    expect(pa.readCoordinatorReceipt(host.sessionId, result.id)).toBeUndefined()
    expect(sessions.getById(session.id, { ordinaryOnly: true }).id).toBe(session.id)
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
        {
          id: 'explicit',
          type: 'pi-durable',
          model: 'provider::model',
          name: 'Editor',
          orderKey: 'c2',
          instructions: ''
        }
      ])
      .run()
    const before = dbh.db.select().from(agentSessionTable).all().length
    for (const target of ['disabled', host.agentId, 'unknown']) {
      await expect(dispatchWork(origin, { message: 'write', target_agent_id: target })).rejects.toThrow()
    }
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(before)
    const one = await dispatchWork(origin, { message: 'a' })
    const two = await dispatchWork(origin, { message: 'b', target_agent_id: 'explicit' })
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
    const two = await dispatchWork(origin, { message: 'read' })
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
      expect.objectContaining({
        kind: 'result',
        workId: first.workRef,
        deliveryId: first.deliveryId,
        revision: 1,
        status: 'completed'
      })
    ])
    expect(messages.getSessionMessage(sessionId, deliveryId).delivery?.status).toBe('consumed')
    expect(host.kick).toHaveBeenCalledOnce()
  })
  it('distinguishes two ordinary destinations with the same name and agent before approval', () => {
    const origin = host.next('linked', 'Check this.')
    const targets = Array.from({ length: 2 }, () =>
      sessions.create({ agentId: 'assistant', name: 'Review', workspace: { type: 'system' } })
    )
    const views = targets.map(
      ({ id }) => describeDispatchWork(origin, { target_session_id: id, message: 'Check this.' }).preview
    )
    expect(views).toMatchObject(
      targets.map(({ id }) => ({ conversationName: 'Review', conversationLabel: id.slice(-8) }))
    )
    expect(views[0]).not.toEqual(views[1])
  })

  it('creates and revises work on the same input, replaying each normalized request only once', async () => {
    const origin = host.next('same-input', 'Prepare a report and translate it.')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const draft = { title: 'Weekly', message: 'Write report' }
    const created = await tool.execute(origin, draft, signal)
    const first = JSON.parse(created.output)
    expect(first).toMatchObject({ accepted: true, item: 1, revision: 1 })
    finish(rows()[0])

    const edit = { ...draft, delivery_id: first.delivery_id, message: 'Translate the report' }
    const approved = tool.describeApproval!(origin, edit)
    const updated = await tool.execute(origin, edit, signal, approved.identity)
    const second = JSON.parse(updated.output)
    expect(second).toMatchObject({
      accepted: true,
      item: 2,
      work_id: first.work_id,
      session_id: first.session_id,
      revision: 2
    })
    expect(second.delivery_id).not.toBe(first.delivery_id)
    const retry = { ...edit, message: '  Translate the report  ' }
    expect(await tool.execute(origin, retry, signal)).toEqual(updated)
    expect(await tool.execute(origin, draft, signal)).toEqual(created)
    expect(rows().map((row) => row.deliveryId)).toEqual([first.delivery_id, second.delivery_id])
    expect(messages.listAcceptedSessionDeliveries(first.session_id)).toMatchObject([{ id: second.delivery_id }])
    expect(host.kick.mock.calls.filter(([id]) => id === first.session_id)).toHaveLength(2)
  })

  it('replays an acknowledged tool revision once by the original delivery ID', async () => {
    const first = await dispatchWork(host.next('first'), { message: 'Write report' })
    finish(first)
    const origin = host.next('second')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const args = {
      title: 'Weekly',
      message: 'Translate',
      delivery_id: first.deliveryId
    }
    expect(tool.describeApproval!(origin, args).preview).toMatchObject({ workRef: first.workRef, revision: 1 })
    const original = await tool.execute(origin, args, signal)
    const replay = tool.describeApproval!(origin, args)
    expect(replay.preview.kind).toBe('work-receipt')
    expect(await tool.execute(origin, args, signal, replay.identity)).toEqual(original)
    expect(() => tool.describeApproval!(origin, { ...args, message: 'Send' })).toThrow()
    expect(await tool.execute(origin, { ...args, message: 'Send' }, signal)).toMatchObject({ isError: true })
    expect(rows().map((r) => r.revision)).toEqual([1, 2])
  })
  it('matches a receipt to one of two identically named works by stable work and delivery IDs', async () => {
    const origin = host.next('pair')
    const args = { title: 'Weekly', message: 'Report' }
    const first = await dispatchWork(origin, args)
    await dispatchWork(origin, { ...args, message: 'Review the report' })
    const { result } = finish(first)
    const receipt = host.receive(result.id)
    const [fact] = readCoordinatorFacts(host.sessionId, result.id)
    const targets = listWorkTargets(receipt)
    expect(targets.visible.work).toHaveLength(2)
    expect(fact).toMatchObject({ workId: first.workRef, deliveryId: first.deliveryId })
    expect(targets.work(first.workRef)?.deliveryId).toBe(first.deliveryId)
    expect(targets.visible.sessions).toEqual([])
    await expect(cancelWork(receipt, first.deliveryId)).rejects.toThrow()
  })
  it('delivers the approved message alone to an ordinary session and on revision', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Existing', workspace: { type: 'system' } })
    const origin = host.next('request', 'Check total. Private detail.')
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
  it('does not substitute a different workspace while preparing a delivery', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Selected', workspace: { type: 'system' } })
    const origin = host.next('source', 'Use the quote.')
    const pending = dispatchWork(origin, {
      message: 'Use the quote.',
      target_session_id: session.id
    })
    dbh.db.update(agentSessionTable).set({ workspaceId: 'A' }).where(eq(agentSessionTable.id, session.id)).run()
    await expect(pending).rejects.toThrow()
    expect(rows()).toEqual([])
    expect(messages.listAcceptedSessionDeliveries(session.id)).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })
  it('does not reuse a session archived between batch items', async () => {
    const session = sessions.create({ agentId: 'assistant', name: 'Linked', workspace: { type: 'system' } })
    const origin = host.next('relink')
    host.kick.mockImplementationOnce(() => {
      dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()
    })
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const result = await tool.execute(
      origin,
      {
        items: [
          { title: 'Report', message: 'Prepare report' },
          { title: 'Review', message: 'Submit for review', session_id: session.id }
        ]
      },
      new AbortController().signal
    )
    const [accepted, rejected] = JSON.parse(result.output).items
    expect(accepted).toMatchObject({ accepted: true, item: 1 })
    expect(rejected).toEqual({ title: 'Review', accepted: false, error: expect.any(String) })
    expect(result.isError).toBe(true)
    expect(messages.listAcceptedSessionDeliveries(session.id)).toEqual([])
    expect(rows()).toHaveLength(1)
  })
  it('replays a partially accepted batch in request order and assigns only the corrected work a new number', async () => {
    const origin = host.next('retry-batch')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const first = { title: 'Report', message: 'Prepare the report' }
    const second = { title: 'Review', message: 'Review the report' }
    const pending = await tool.execute(origin, { items: [{ ...first, session_id: 'missing' }, second] }, signal)
    expect(pending.isError).toBe(true)
    const [failed, accepted] = JSON.parse(pending.output).items
    expect(failed).toEqual({ title: first.title, accepted: false, error: expect.any(String) })
    expect(accepted).toMatchObject({ accepted: true, item: 1 })
    expect(rows()).toHaveLength(1)

    const batch = { items: [first, second] }
    const corrected = await tool.execute(origin, batch, signal)
    expect(corrected.isError).toBeFalsy()
    expect(JSON.parse(corrected.output).items).toEqual([expect.objectContaining({ accepted: true, item: 2 }), accepted])
    expect(await tool.execute(origin, batch, signal)).toEqual(corrected)
    expect(rows().map((row) => row.item)).toEqual([1, 2])
    expect(host.kick).toHaveBeenCalledTimes(2)
  })

  it('rejects ambiguous batches and worktree creation before accepting any member', async () => {
    const origin = host.next('batch')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const first = { title: 'First', message: 'Prepare first report' }
    const second = { title: 'Second', message: 'Prepare second report' }
    for (const args of [
      { items: [first, { ...second, item: 2 }] },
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
      message: 'Check the spelling in Article A.'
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
      await tool.execute(origin, { ...request, parts: [{ type: 'file', url: 'file:///tmp/outside' }] }, signal)
    ).toMatchObject({ isError: true })
    expect(rows()).toHaveLength(1)
    expect(host.kick).toHaveBeenCalledOnce()
  })
  it('reuses stable identities across turns while rejecting fabricated targets, stale turns, stale revisions and old cancellations', async () => {
    const origin = host.next('first')
    await expect(dispatchWork({ ...origin }, { message: 'forged' })).rejects.toThrow()
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const args = { title: 'Report', message: 'Draft' }
    expect(await tool.execute(origin, { ...args, target_session_id: 'raw' }, signal)).toMatchObject({ isError: true })
    const accepted = JSON.parse((await tool.execute(origin, args, signal)).output)
    const [row] = rows()
    expect(accepted).toMatchObject({
      accepted: true,
      work_id: row.workRef,
      revision: 1,
      delivery_id: row.deliveryId,
      session_id: row.sessionId
    })
    finish(row)
    const next = host.next('second')
    expect(() => listWorkTargets(next).session(row.sessionId)).toThrow()
    expect(() => listWorkTargets(next).session(host.sessionId)).toThrow()
    await expect(dispatchWork(next, { message: 'forged', target_session_id: row.sessionId })).rejects.toThrow()
    await expect(dispatchWork(origin, { message: 'late' })).rejects.toThrow()
    const edit = { ...args, message: 'Translate', delivery_id: accepted.delivery_id }
    const revised = JSON.parse((await tool.execute(next, edit, signal)).output)
    expect(revised).toMatchObject({ accepted: true, work_id: row.workRef, revision: 2, session_id: row.sessionId })
    const latest = host.next('third')
    expect(await tool.execute(latest, edit, signal)).toMatchObject({ isError: true })
    await expect(cancelWork(latest, accepted.delivery_id)).rejects.toThrow()
    expect(messages.getSessionMessage(row.sessionId, revised.delivery_id).delivery?.status).toBe('accepted')
    expect(rows()).toHaveLength(2)
  })
})
