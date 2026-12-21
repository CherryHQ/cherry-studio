import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers as api } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { cancelWork, dispatchWork, listWorkTargets, type WorkReceipt } from '@main/ai/agentSession/coordinatorDispatch'
import { publishToUser } from '@main/ai/agentSession/coordinatorPublication'
import { assertSessionAccess, ordinarySessionAccess } from '@main/ai/agentSession/paAccess'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { ErrorCode } from '@shared/data/api/errors'
import type { WorkSelection } from '@shared/data/api/schemas/personalAssistant'
import { type HandlerResult, isCustomStatusResult } from '@shared/data/api/types'

function payload<T>(result: HandlerResult<T>): T {
  return isCustomStatusResult<T>(result) ? result.data : result
}

describe('Projects read models and work continuation', () => {
  const dbh = setupTestDatabase()
  let directory: string
  const instruction = 'Write a report.'
  const list = (workspaceId: string) => api['/pa/works'].GET({ query: { workspaceId } }).then(payload)
  const detail = (id: string, workspaceId?: string) =>
    api['/pa/works/:id'].GET({ params: { id }, query: workspaceId ? { workspaceId } : undefined }).then(payload)
  const conversation = (coordinatorWorkspaceId?: string) =>
    api['/pa/conversation']
      .GET({ query: coordinatorWorkspaceId ? { coordinatorWorkspaceId } : undefined })
      .then(payload)
  const destination = (sessionId: string) => api['/pa/entry/:sessionId'].GET({ params: { sessionId } }).then(payload)
  const notFound = { code: ErrorCode.NOT_FOUND }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pa-project-works-'))
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await rm(directory, { force: true, recursive: true })
  })

  async function project(name: string) {
    const path = join(directory, name)
    await mkdir(path)
    const workspaceId = workspaces.findOrCreateByPath(path).id
    pa.enableProject({ workspaceId })
    return workspaceId
  }

  function request(
    host: ReturnType<typeof seedCoordinatorTurn>,
    sourceId: string,
    text = instruction,
    selection?: WorkSelection
  ) {
    return host.next(sourceId, text, (sessionId, sourceRef) =>
      publications.recordInputTx(dbh.db, sessionId, sourceRef, selection)
    )
  }

  function finish(work: WorkReceipt) {
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Worker draft' }] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)
    messages.claimSessionDeliveryTx(dbh.db, work.sessionId, work.deliveryId, reply.id)
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: work.sessionId,
      requestMessageId: work.deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })!
    return { reply, receipt }
  }

  it('changes only the selected private worker, rejects an old window and restores the current agent default', async () => {
    const workspaceId = await project('A')
    const host = seedCoordinatorTurn(dbh.db, workspaceId)
    const origin = request(host, 'work-model')
    const work = await dispatchWork(origin, { message: instruction })
    const sibling = await dispatchWork(origin, { message: instruction, item: 2 })
    const agentId = agentSessionService.getById(work.sessionId).agentId!
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'p', name: 'Provider', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        ['a', 'b'].map((modelId, i) => ({
          id: 'p::' + modelId,
          providerId: 'p',
          modelId,
          name: modelId,
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a' + i
        }))
      )
      .run()
    const endpoint = api['/pa/works/:id/model']
    const params = { id: work.workRef }
    const query = { workspaceId, expectedRevision: 1 }
    const read = () => endpoint.GET({ params, query }).then(payload)
    const initial = await read()
    expect(initial).toMatchObject({ model: null, canReset: false, source: 'worker' })
    expect(initial).not.toHaveProperty('sessionId')
    const change = (model: 'p::a' | 'p::b' | null, expectedVersion = initial.version!) =>
      endpoint.PUT({ params, body: { ...query, expectedVersion, model } })
    await change('p::a')
    expect(agentSessionService.getById(work.sessionId).model).toBe('p::a')
    expect(agentSessionService.getById(sibling.sessionId).model).toBeNull()
    await expect(change('p::b')).rejects.toMatchObject({ code: ErrorCode.CONCURRENT_MODIFICATION })
    await expect(change(null, (await read()).version)).rejects.toMatchObject(notFound)
    dbh.db.update(agentTable).set({ model: 'p::b' }).where(eq(agentTable.id, agentId)).run()
    await change(null, (await read()).version)
    expect(agentSessionService.getById(work.sessionId).model).toBeNull()
    expect(await read()).toMatchObject({ model: 'p::b', overridden: false })
    const active = await read()
    pa.updateProject(workspaceId, { state: 'archived', expectedRevision: 1 })
    await expect(change('p::a', active.version)).rejects.toThrow()
    expect(agentSessionService.getById(work.sessionId).model).toBeNull()
  })

  it('has distinct public history and keeps unopened, forged and damaged bindings unavailable', async () => {
    const a = await project('A')
    const b = await project('B')
    await expect(conversation(a)).rejects.toMatchObject(notFound)
    expect(pa.resolveProject(a).binding).toBe('unbound')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const bHost = seedCoordinatorTurn(dbh.db, b)
    for (const [host, label] of [
      [global, 'global'],
      [aHost, 'A'],
      [bHost, 'B']
    ] as const) {
      const turn = request(host, 'input-' + label, label + ' input')
      await publishToUser(turn, { message: label + ' answer' })
    }
    expect(() => aHost.next('unadmitted-project-input')).toThrow('Missing trusted coordinator fixture')
    expect(await conversation(a)).not.toHaveProperty('schedulingEnabled')
    MockApplicationUtils.setService('AgentJobsService', { listPaPlans: () => [] })
    await expect(conversation()).resolves.toMatchObject({ schedulingEnabled: true })
    await expect(conversation(a)).resolves.toMatchObject({ schedulingEnabled: true })
    const texts = async (id?: string) => (await conversation(id)).entries.map(({ text }) => text)
    await expect(texts()).resolves.toEqual(['global input', 'global answer'])
    await expect(texts(a)).resolves.toEqual(['A input', 'A answer'])
    await expect(texts(b)).resolves.toEqual(['B input', 'B answer'])
    expect(() => assertSessionAccess(aHost.sessionId, ordinarySessionAccess)).toThrow()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, aHost.sessionId))
      .run()
    await expect(conversation(a)).rejects.toMatchObject(notFound)
    await expect(texts(b)).resolves.toEqual(['B input', 'B answer'])
  })

  it('revises the exact project work and returns its completion to the project conversation', async () => {
    const a = await project('A')
    const b = await project('B')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const other = await dispatchWork(request(global, 'global-work'), {
      title: 'Report',
      message: instruction,
      workspace_id: a
    })
    const aTurn = request(aHost, 'local-work')
    const local = await dispatchWork(aTurn, { title: 'Report', message: instruction })
    const { reply, receipt } = finish(local)
    const completion = aHost.receive(receipt.id)
    await publishToUser(completion, { message: 'A report is ready' })
    await expect(destination(other.sessionId)).resolves.toEqual({ kind: 'work-card', workRef: other.workRef })
    await expect(destination(local.sessionId)).resolves.toEqual({
      kind: 'work-card',
      workRef: local.workRef,
      workspaceId: a
    })
    await expect(detail(other.workRef, a)).resolves.toMatchObject({ workspaceId: a, continuation: {} })
    await expect(detail(local.workRef, a)).resolves.toMatchObject({
      workspaceId: a,
      continuation: { coordinatorWorkspaceId: a },
      status: 'completed'
    })
    await expect(detail(local.workRef)).rejects.toMatchObject(notFound)
    await expect(detail(local.workRef, b)).rejects.toMatchObject(notFound)
    expect((await list(a)).map(({ workRef }) => workRef).sort()).toEqual([other.workRef, local.workRef].sort())
    await expect(list(b)).resolves.toEqual([])
    expect((await conversation(a)).work.map(({ workRef }) => workRef)).toEqual([local.workRef])
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, 'A report is ready'])
    expect((await conversation()).entries.map(({ text }) => text)).toEqual([instruction])

    expect(() => request(aHost, 'forged-owner', instruction, { workRef: other.workRef, expectedRevision: 1 })).toThrow(
      expect.objectContaining(notFound)
    )
    const selected = { workRef: local.workRef, expectedRevision: 1 }
    const updated = await dispatchWork(request(aHost, 'revise-local', instruction, selected), {
      title: 'Report',
      message: instruction,
      ...selected
    })
    expect(updated).toMatchObject({ workRef: local.workRef, sessionId: local.sessionId, revision: 2 })
    const anchor = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, updated.deliveryId))
      .get()
    expect(anchor?.parentId).toBe(reply.id)
    expect(() => request(aHost, 'stale-revision', instruction, selected)).toThrow(expect.objectContaining(notFound))
    await expect(detail(other.workRef, a)).resolves.toMatchObject({ revision: 1 })
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.sessionId))
      .run()
    await expect(detail(local.workRef, a)).rejects.toMatchObject(notFound)
    expect((await list(a)).map(({ workRef }) => workRef)).toEqual([other.workRef])
  })

  it.each(['paused', 'archived'] as const)(
    'settles only a claimed direct receipt while the project is %s',
    async (state) => {
      const a = await project('A')
      seedCoordinatorTurn(dbh.db)
      const host = seedCoordinatorTurn(dbh.db, a)
      const turn = request(host, 'direct')
      const ready = await dispatchWork(turn, { message: instruction })
      const queued = await dispatchWork(turn, { message: instruction, item: 2 })
      const { receipt } = finish(ready)
      const locked = { code: ErrorCode.RESOURCE_LOCKED }
      pa.updateProject(a, { state, expectedRevision: 1 })
      expect(() => pa.assertCoordinatorClaimTx(dbh.db, host.sessionId, receipt.id)).toThrow(
        expect.objectContaining(locked)
      )
      pa.updateProject(a, { state: 'active', expectedRevision: 2 })
      pa.assertCoordinatorClaimTx(dbh.db, host.sessionId, receipt.id)
      const completion = host.receive(receipt.id)
      pa.updateProject(a, { state, expectedRevision: 3 })
      expect(() => pa.assertWorkDeliveryTx(dbh.db, queued.sessionId, queued.deliveryId)).toThrow(
        expect.objectContaining(locked)
      )
      await expect(dispatchWork(completion, { message: instruction })).rejects.toMatchObject(locked)
      await expect(cancelWork(completion, queued.deliveryId)).rejects.toMatchObject(locked)
      await expect(publishToUser(completion, { message: 'In progress.', kind: 'progress' })).rejects.toMatchObject(
        notFound
      )
      const result = { message: 'Report delivered.' }
      const first = await publishToUser(completion, result)
      await expect(publishToUser(completion, result)).resolves.toEqual(first)
      dbh.db
        .update(agentSessionMessageTable)
        .set({ status: 'success' })
        .where(eq(agentSessionMessageTable.id, completion.turnRef))
        .run()
      messages.finalizeSessionDelivery({
        requestSessionId: host.sessionId,
        requestMessageId: receipt.id,
        assistantMessageId: completion.turnRef,
        outcome: 'success'
      })
      pa.updateProject(a, { state: 'active', expectedRevision: 4 })
      pa.assertWorkDeliveryTx(dbh.db, queued.sessionId, queued.deliveryId)
      expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, result.message])
      expect((await conversation()).entries).toEqual([])
      expect(await detail(ready.workRef, a)).not.toHaveProperty('blocker')
      await expect(publishToUser(completion, result)).rejects.toMatchObject(notFound)
    }
  )

  it('keeps project inputs and authorized work available when the independent global binding breaks', async () => {
    const a = await project('A')
    const global = seedCoordinatorTurn(dbh.db)
    const host = seedCoordinatorTurn(dbh.db, a)
    const other = await dispatchWork(request(global, 'global-work'), { message: instruction, workspace_id: a })
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, global.sessionId))
      .run()
    const turn = request(host, 'project-work')
    const local = await dispatchWork(turn, { message: instruction })
    await expect.soft(list(a)).resolves.toMatchObject([{ workRef: local.workRef }])
    await expect(detail(other.workRef, a)).rejects.toMatchObject(notFound)
    const targets = listWorkTargets(turn)
    expect(targets.visible.work).toHaveLength(1)
    expect(targets.work(targets.visible.work[0].work_id)?.workRef).toBe(local.workRef)
    expect(targets.visible.previousWork ?? []).toEqual([])
    await publishToUser(turn, { message: 'Working on it.' })
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, 'Working on it.'])
    expect(() => pa.ensureGlobal()).toThrow()
  })

  it('redirects a project worker to its current card without requiring a global coordinator', async () => {
    const a = await project('A')
    const host = seedCoordinatorTurn(dbh.db, a)
    const local = await dispatchWork(request(host, 'project-work'), { message: instruction })
    await expect(destination(local.sessionId)).resolves.toEqual({
      kind: 'work-card',
      workspaceId: a,
      workRef: local.workRef
    })
    await expect(destination(host.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    expect(pa.getGlobalBinding()).toBeUndefined()
    const { receipt } = finish(local)
    const completion = host.receive(receipt.id)
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.sessionId))
      .run()
    await expect(destination(local.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    await expect(publishToUser(completion, { message: 'Revoked report' })).rejects.toMatchObject(notFound)
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction])
  })

  it('keeps assignment children read-only and hides their completions from the project conversation', async () => {
    const a = await project('A')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const origin = request(global, 'delegation')
    const parent = await coordinateProject(origin, { project: a, acceptance: instruction, message: instruction })
    const start = aHost.receive(parent.deliveryId)
    const child = await dispatchWork(start, { message: instruction })
    const { receipt } = finish(child)
    const delegatedCompletion = aHost.receive(receipt.id)
    await expect(publishToUser(delegatedCompletion, { message: 'Delegated private result' })).rejects.toMatchObject(
      notFound
    )
    await expect(destination(child.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    expect(await detail(child.workRef, a)).not.toHaveProperty('continuation')
    await expect(detail(child.workRef)).rejects.toMatchObject(notFound)
    expect(await conversation(a)).toEqual({ entries: [], work: [] })
    expect(dbh.db.select().from(assistantWorkTable).all()).toHaveLength(2)
  })
})
