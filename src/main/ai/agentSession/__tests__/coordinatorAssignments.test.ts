import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { coordinateProject, describeProjectAssignment, readJointWorkTx } from '../coordinatorAssignments'
import { dispatchWork, listWorkTargets, type WorkReceipt } from '../coordinatorDispatch'
import { claimMissingResponses } from '../coordinatorPublication'

describe('project assignment admission', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let root: string
  let project: string
  const text = 'Prepare the report. Verify risks.'
  const reserve = (item = 1) => ({ project, item, title: 'Report', acceptance: 'Include a risk matrix.' })
  const group = { items: ['Report', 'Resume'] }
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

  function finish(work: WorkReceipt) {
    const { sessionId, deliveryId } = work
    const answer = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'ok' }] } }
    })
    messages.linkReply(sessionId, [deliveryId], answer.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, answer.id))
    return messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: answer.id,
      outcome: 'success'
    })
  }

  it('delivers the current request intact and separates the assignment and acceptance in preview and storage', async () => {
    host.next('earlier', 'Private history')
    const origin = host.next('current')
    const first = '  请核对季度数据。\n    保留缩进。'
    const last = 'Do not translate.  '
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId: origin.sessionId,
      messageId: origin.sourceRef,
      timestampMs: Date.now(),
      parts: [
        { type: 'text', text: first },
        { type: 'text', text: last }
      ]
    })
    const input = { project, message: 'Inspect the March numbers.', acceptance: 'Return a table.' }
    const { preview, identity } = describeProjectAssignment(origin, input)
    const instructions = [
      `User request:\n${first}\n${last}\nEnd of user request.`,
      'Coordinator assignment:\nInspect the March numbers.',
      'Acceptance criteria:\nReturn a table.'
    ]
    expect(preview).toMatchObject({ instructions })
    const receipt = await coordinateProject(origin, input, undefined, identity)
    const { mainSessionId } = pa.ensureProjectCoordinator(project)
    expect(messages.getSessionMessage(mainSessionId, receipt.deliveryId).data.parts).toEqual(
      instructions.map((text) => ({ type: 'text', text }))
    )
    expect(dbh.db.select().from(assignments).get()?.acceptance).toBe(input.acceptance)
    await expect(coordinateProject(origin, { ...input, message: 'Do something else.' })).rejects.toThrow()
  })

  it('rejects a changed user request during preparation and rolls back the stale assignment', async () => {
    const origin = host.next('changed', text)
    const { mainSessionId } = pa.ensureProjectCoordinator(project)
    const { identity } = describeProjectAssignment(origin, reserve())
    const pending = coordinateProject(origin, reserve())
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId: origin.sessionId,
      messageId: origin.sourceRef,
      timestampMs: Date.now(),
      parts: [{ type: 'text', text: text + ' Exclude the draft.' }]
    })
    await expect(pending).rejects.toThrow('Selected work material')
    await expect(coordinateProject(origin, reserve(), undefined, identity)).rejects.toThrow()
    expect(messages.listAcceptedSessionDeliveries(mainSessionId)).toEqual([])
    expect(dbh.db.select().from(assignments).all()).toEqual([])
    expect(all()).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('persists two distinct items for the same project and returns an exact receipt only once', async () => {
    const origin = host.next('one', text + ' Include costs.')
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    const [a, b, retry] = await Promise.all([
      coordinateProject(origin, reserve()),
      coordinateProject(origin, reserve(2)),
      coordinateProject(origin, reserve())
    ])
    expect(retry).toEqual(a)
    expect(a.workRef).not.toEqual(b.workRef)
    expect(a.deliveryId).not.toEqual(b.deliveryId)
    expect(host.kick).toHaveBeenCalledTimes(2)
    expect(dbh.db.select().from(assignments).all()).toHaveLength(2)
    const { mainSessionId } = pa.ensureProjectCoordinator(project)
    const start = messages.getSessionMessage(mainSessionId, a.deliveryId)
    expect(start.data.parts).toEqual([
      { type: 'text', text: `User request:\n${text} Include costs.\nEnd of user request.` },
      { type: 'text', text: 'Acceptance criteria:\nInclude a risk matrix.' }
    ])
    expect(start.delivery).toMatchObject({
      status: 'accepted',
      replyPolicy: 'none',
      coordinated: true,
      sender: { sessionId: host.sessionId }
    })
    expect(publications.conversation().work).toHaveLength(2)
    await expect(coordinateProject(origin, { ...reserve(), acceptance: 'Prepare the report.' })).rejects.toThrow()
    await expect(dispatchWork(origin, { item: 1, message: text })).rejects.toThrow()
    expect(all()).toHaveLength(2)
  })

  it('accepts project items independently without turning a batch into a joint publication', async () => {
    const origin = host.next('separate', text)
    const tool = createCoordinatorTools().find((t) => t.name === 'coordinate_project')!
    const location = listWorkTargets(origin).visible.workspaces.find((row) => row.project === 'active')!
    const { title, acceptance } = reserve()
    const args = {
      items: [
        { item: 1, title, acceptance, workspace_id: location.workspace_id },
        { item: 2, acceptance, title: 'Risks', workspace_id: location.workspace_id }
      ]
    }
    const invalid = { items: [args.items[0], { ...args.items[1], work_id: 'missing-revision' }] }
    expect(await tool.execute(origin, invalid, new AbortController().signal)).toMatchObject({ isError: true })
    expect(all()).toEqual([])
    const view = tool.describeApproval!(origin, args)
    const result = await tool.execute(origin, args, new AbortController().signal, view.identity)
    expect(JSON.parse(result.output)).toEqual({
      items: all().map((row) => ({
        item: row.item,
        accepted: true,
        work_id: row.workRef,
        session_id: row.sessionId,
        revision: row.revision,
        delivery_id: row.deliveryId
      }))
    })
    expect(all().map((row) => row.jointItems)).toEqual([null, null])
    expect(messages.listAcceptedSessionDeliveries(pa.ensureProjectCoordinator(project).mainSessionId)).toHaveLength(2)
  })

  it('keeps a newly declared group open when its first member revises an independent draft', async () => {
    const first = host.next('independent', text)
    const draft = await dispatchWork(first, { item: 1, message: text })
    finish(draft)
    const origin = host.next('combined', 'Revise the report and deliver it together with the resume.')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const partial = await tool.execute(
      origin,
      {
        work_id: draft.workRef,
        expected_revision: draft.revision,
        group,
        item: 1,
        title: 'Report',
        message: 'Revise the report'
      },
      signal
    )
    expect(JSON.parse(partial.output)).toEqual({
      accepted: true,
      item: 1,
      work_id: draft.workRef,
      session_id: draft.sessionId,
      revision: 2,
      delivery_id: expect.any(String)
    })
    expect(readJointWorkTx(dbh.db, JSON.parse(partial.output).delivery_id)).toMatchObject({
      missing: ['Resume'],
      ready: false
    })
    const second = await tool.execute(
      origin,
      { group, item: 2, title: 'Resume', message: 'Translate the resume' },
      signal
    )
    expect(JSON.parse(second.output)).toMatchObject({ accepted: true, item: 2 })
    const revised = all().find((row) => row.revision === 2)!
    expect(readJointWorkTx(dbh.db, revised.deliveryId)).toMatchObject({ missing: [], ready: false })
  })

  it('rolls back a rejected assignment, its delivery and first joint manifest together', async () => {
    const origin = host.next('rollback', text)
    const owner = pa.ensureProjectCoordinator(project)
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER refuse_assignment BEFORE INSERT ON assistant_assignment BEGIN SELECT RAISE(ABORT,'failed to save assignment'); END;"
    )
    try {
      await expect(coordinateProject(origin, { ...reserve(), group })).rejects.toThrow()
      expect(messages.listAcceptedSessionDeliveries(owner.mainSessionId)).toEqual([])
      expect(host.kick).not.toHaveBeenCalled()
      expect(all()).toHaveLength(0)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER refuse_assignment')
    }
    const started = await coordinateProject(origin, { ...reserve(), group })
    expect(readJointWorkTx(dbh.db, started.deliveryId)).toMatchObject({ missing: ['Resume'] })
    await expect(coordinateProject(origin, { ...reserve(2), group: { items: ['Report', 'Other'] } })).rejects.toThrow()
    expect(all()).toHaveLength(1)
    await dispatchWork(origin, { title: 'Resume', item: 2, message: text, group })
    expect(readJointWorkTx(dbh.db, started.deliveryId)).toMatchObject({ missing: [], ready: false })
  })

  it('publishes one joint answer across separate receipt turns', async () => {
    const origin = host.next('joint', text)
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    const first = await dispatchWork(origin, { item: 1, message: text, group })
    await expect(publishToUser(origin, { message: 'Done' })).rejects.toThrow()
    await expect(publishToUser(origin, { message: 'Done', kind: 'notice' })).rejects.toThrow()
    const second = await dispatchWork(origin, { item: 2, message: text, group })
    const a = finish(first)!
    const b = finish(second)!
    const receivedA = host.receive(a.id)
    const sent = await publishToUser(receivedA, { message: 'Report and resume' })
    expect(publications.conversation().entries.at(-1)?.id).toBe(sent.messageId)
    const receivedB = host.receive(b.id)
    expect(claimMissingResponses([receivedB])).toEqual([])
    await expect(publishToUser(receivedB, { message: 'Another joint answer' })).rejects.toThrow()
    expect(publications.conversation().entries.filter((entry) => entry.kind === 'answer')).toHaveLength(1)
  })

  it('holds a terminal response for the missing partner and lets a new revision replace only its own item', async () => {
    const origin = host.next('joint-revise', text)
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    const one = await dispatchWork(origin, { item: 1, message: text, group })
    const two = await dispatchWork(origin, { item: 2, message: text, group })
    const firstReceipt = host.receive(finish(one)!.id)
    await publishToUser(firstReceipt, { message: 'One is done', kind: 'progress' })
    expect(claimMissingResponses([firstReceipt])).toEqual([])
    await expect(publishToUser(firstReceipt, { message: 'All done' })).rejects.toThrow()
    finish(two)
    expect(readJointWorkTx(dbh.db, one.deliveryId)?.ready).toBe(true)
    const next = host.next('replacement', text)
    const revision = await dispatchWork(next, { workRef: one.workRef, expectedRevision: one.revision, message: text })
    expect(readJointWorkTx(dbh.db, two.deliveryId)).toMatchObject({
      ready: false,
      members: [
        { revision: 2, deliveryId: revision.deliveryId },
        { revision: 1, deliveryId: two.deliveryId }
      ]
    })
    finish(revision)
    expect(readJointWorkTx(dbh.db, revision.deliveryId)?.ready).toBe(true)
  })

  it('limits a root to 64 distinct accepted slots and charges neither replays nor rollbacks', async () => {
    const origin = host.next('quota', text)
    for (let item = 1; item <= 60; item++) await coordinateProject(origin, reserve(item))
    const parent = all().find((row) => row.item === 1)!
    // Persisted child work still costs a slot even after its executor is gone.
    dbh.db
      .insert(works)
      .values({
        ...parent,
        ownerSessionId: parent.sessionId,
        sourceId: parent.deliveryId,
        parentDeliveryId: parent.deliveryId,
        deliveryId: 'prior-child',
        workRef: 'child-work',
        agentId: 'former-executor',
        sessionId: 'removed-session'
      })
      .run()
    const last = await Promise.allSettled([61, 62, 63, 64].map((item) => coordinateProject(origin, reserve(item))))
    expect(last.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(last[3]).toMatchObject({ status: 'rejected' })
    const replay = await coordinateProject(origin, reserve(61))
    expect(last[0]).toMatchObject({ status: 'fulfilled', value: replay })
    expect(all()).toHaveLength(64)
    expect(host.kick).toHaveBeenCalledTimes(63)
    expect(messages.listAcceptedSessionDeliveries(parent.sessionId)).toHaveLength(63)
  })

  it('does not allocate for a paused target or accept empty criteria', async () => {
    const origin = host.next('scope', text)
    const selected = pa.resolveProject(project)
    await expect(coordinateProject(origin, { ...reserve(), acceptance: '  ' })).rejects.toThrow()
    pa.updateProject(project, { expectedRevision: selected.revision, state: 'paused' })
    await expect(coordinateProject(origin, reserve())).rejects.toThrow()
    expect(pa.resolveProject(project).binding).toBe('unbound')
    expect(
      dbh.db
        .select()
        .from(inputs)
        .all()
        .some((m) => m.delivery)
    ).toBe(false)
    expect(all()).toHaveLength(0)
  })

  it('preserves a stable work reference across a single winning explicit handover', async () => {
    const owner = host.next('new', text)
    const work = await dispatchWork(owner, { title: 'Report', message: text, workspace_id: project })
    finish(work)
    const agentId = sessions.getById(work.sessionId).agentId!
    const model = seedCoordinatorTargetModel(dbh.db)
    const target = () =>
      sessions.create({ agentId, model, name: 'Other', workspace: { type: 'user', workspaceId: project } })
    const a = target(),
      b = target()
    const next = host.next('move', 'Take over this work.')
    const transfer = (target_session_id: string) =>
      dispatchWork(next, {
        transfer: true,
        target_session_id,
        workRef: work.workRef,
        expectedRevision: 1,
        message: 'Take over the draft.'
      })
    const moved = await Promise.allSettled([a, b].map(({ id }) => transfer(id)))
    expect(moved.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const current = all().find((w) => w.revision === 2)!
    expect(current.workRef).toBe(work.workRef)
    expect([a.id, b.id]).toContain(current.sessionId)
    expect(
      messages.listAcceptedSessionDeliveries(a.id).length + messages.listAcceptedSessionDeliveries(b.id).length
    ).toBe(1)
    expect(messages.getSessionMessage(current.sessionId, current.deliveryId).data.parts).toEqual([
      { type: 'text', text: 'Take over the draft.' }
    ])
    expect(await transfer(current.sessionId)).toMatchObject({
      deliveryId: current.deliveryId,
      revision: 2
    })
  })
})

describe('upgrading existing coordinator work', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0071_pa_project_assignments' })
  it('preserves existing revisions without assigning a project or a joint manifest', () => {
    dbh.sqlite.exec(`
    INSERT INTO agent_workspace (id,name,type,path,order_key,created_at,updated_at) VALUES('legacy','Old','user','/old','a0',1,1);
    INSERT INTO agent_session(id,workspace_id,name,order_key,last_activity_at,created_at,updated_at) VALUES ('kept','legacy','Ordinary','a0',1,1,1);
    INSERT INTO assistant_work(delivery_id,work_ref,revision,owner_session_id,source_id,item,fingerprint,title,session_id,agent_id,workspace_id,created_at) VALUES ('r1','work',1,'kept','old-request',1,'hash','Report','worker','assistant','legacy',1)
   `)
    applyMigrations(dbh.db, path.resolve('migrations/sqlite-drizzle'))
    expect(dbh.db.select().from(works).all()).toMatchObject([
      { deliveryId: 'r1', title: 'Report', parentDeliveryId: null, jointItems: null }
    ])
    expect(dbh.db.select().from(assignments).all()).toEqual([])
    expect(() =>
      dbh.db
        .insert(assignments)
        .values({
          deliveryId: 'r1',
          replyAnchor: 'reply',
          projectRevision: 1,
          acceptance: 'ok',
          outcome: 'success',
          deadlineAt: 1
        })
        .run()
    ).toThrow()
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
