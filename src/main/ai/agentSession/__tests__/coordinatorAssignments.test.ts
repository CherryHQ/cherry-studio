import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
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

import { coordinateProject, describeProjectAssignment } from '../coordinatorAssignments'
import { dispatchWork, listWorkTargets, type WorkReceipt } from '../coordinatorDispatch'
import { claimMissingResponses } from '../coordinatorPublication'

describe('project assignment admission', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let root: string
  let project: string
  const text = 'Prepare the report. Verify risks.'
  const reserve = (title = 'Report') => ({ project, title, acceptance: 'Include a risk matrix.' })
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

  it('rolls back the first project and coordinator when assignment admission fails', async () => {
    const origin = host.next('rollback', text)
    const workspace = workspaces.findOrCreateByPath(path.join(root, 'rollback'))
    const pending = coordinateProject(origin, { ...reserve(), project: workspace.id })
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId: origin.sessionId,
      messageId: origin.sourceRef,
      timestampMs: Date.now(),
      parts: [{ type: 'text', text: 'Updated' }]
    })
    await expect(pending).rejects.toThrow('Selected work material')
    expect(pa.listProjects().map((scope) => scope.workspaceId)).toEqual([project])
    expect(pa.listCoordinatorSessionIds()).toEqual([host.sessionId])
    expect(all()).toHaveLength(0)
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('reuses a concurrent first binding but rejects settings changed during preparation', async () => {
    const origin = host.next('race', text)
    const a = workspaces.findOrCreateByPath(path.join(root, 'a'))
    const b = workspaces.findOrCreateByPath(path.join(root, 'b'))
    const pending = coordinateProject(origin, { ...reserve(), project: b.id })
    pa.updateProject(b.id, { expectedRevision: 0, instructions: 'Use source citations.' })
    await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(pa.resolveProject(b.id).binding).toBe('unbound')
    const results = await Promise.all(
      ['Costs', 'Risks'].map((title) => coordinateProject(origin, { ...reserve(title), project: a.id }))
    )
    expect(results[0].sessionId).toEqual(results[1].sessionId)
    expect(results[0].deliveryId).not.toEqual(results[1].deliveryId)
    expect(pa.listCoordinatorSessionIds()).toHaveLength(2)
  })

  it('rejects coordination and new direct work while a workspace is being deleted', async () => {
    const origin = host.next('locked', text)
    const workspace = workspaces.findOrCreateByPath(path.join(root, 'locked'))
    await workspaces.withWorkspaceDeletion(workspace.id, async () => {
      await expect(coordinateProject(origin, { ...reserve(), project: workspace.id })).rejects.toMatchObject({
        code: 'RESOURCE_LOCKED'
      })
      await expect(dispatchWork(origin, { workspace_id: workspace.id, message: text })).rejects.toMatchObject({
        code: 'RESOURCE_LOCKED'
      })
    })
    pa.ensureProjectCoordinator(project)
    await workspaces.withWorkspaceDeletion(project, async () => {
      await expect(coordinateProject(origin, reserve())).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    })
    expect(all()).toHaveLength(0)
    expect(pa.listProjects().map((scope) => scope.workspaceId)).toEqual([project])
  })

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
    await expect(
      coordinateProject(origin, { ...input, message: 'Do something else.' }, undefined, identity)
    ).rejects.toThrow()
    expect(all()).toHaveLength(1)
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
      coordinateProject(origin, reserve('Cost analysis')),
      coordinateProject(origin, reserve())
    ])
    expect(retry).toEqual(a)
    expect([a.item, b.item]).toEqual([1, 2])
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
    dbh.db.update(works).set({ item: 3 }).where(eq(works.deliveryId, b.deliveryId)).run()
    expect(
      listWorkTargets(origin)
        .visible.work.map((row) => row.item)
        .sort()
    ).toEqual([1, 3])
    expect(await coordinateProject(origin, reserve('Cost analysis'))).toEqual({ ...b, item: 3 })
    expect(all()).toHaveLength(2)
    expect(host.kick).toHaveBeenCalledTimes(2)
  })

  it.each(['dispatch_work', 'coordinate_project'])(
    'rejects obsolete group and version arguments before any %s delivery',
    async (name) => {
      const origin = host.next('invalid-group', text)
      const tool = createCoordinatorTools().find((t) => t.name === name)!
      const workspace = listWorkTargets(origin).visible.workspaces.find((row) => row.project === 'active')!
      const fields =
        name === 'coordinate_project'
          ? { workspace_id: workspace.workspace_id, acceptance: reserve().acceptance }
          : { message: text }
      const first = { title: 'Report', ...fields }
      const second = { title: 'Resume', ...fields }
      const group = { items: ['Report', 'Resume'] }
      for (const args of [
        { ...first, group },
        { group, items: [first, second] },
        { items: [first, { ...second, group }] },
        { ...first, item: 1 },
        { ...first, work_id: 'old', expected_revision: 1 },
        { ...first, expected_revision: 1 },
        { items: [first, { ...second, item: 2 }] },
        { items: [first, { ...second, work_id: 'old', expected_revision: 1 }] },
        { items: [first, { ...second, expected_revision: 1 }] }
      ]) {
        expect(() => tool.describeApproval!(origin, args)).toThrow()
        expect(await tool.execute(origin, args, new AbortController().signal)).toMatchObject({ isError: true })
        expect(all()).toEqual([])
        expect(dbh.db.select().from(assignments).all()).toEqual([])
        expect(host.kick).not.toHaveBeenCalled()
      }

      const retry = { items: [second] }
      const view = tool.describeApproval!(origin, retry)
      const result = await tool.execute(origin, retry, new AbortController().signal, view.identity)
      expect(JSON.parse(result.output)).toMatchObject({ items: [{ item: 1, accepted: true }] })
      expect(all().map((row) => row.item)).toEqual([1])
    }
  )

  it.each(['dispatch_work', 'coordinate_project'])(
    'corrects unavailable attachments consistently before a %s delivery',
    async (name) => {
      const origin = host.next('missing-material', text)
      const tool = createCoordinatorTools().find((entry) => entry.name === name)!
      const signal = new AbortController().signal
      const fields =
        name === 'coordinate_project' ? { workspace_id: project, acceptance: reserve().acceptance } : { message: text }
      const handle = 'file_0123456789abcdef'
      const bad = { title: 'Report', ...fields, attachments: [handle] }
      const failed = await tool.execute(origin, bad, signal)
      expect(failed.isError).toBe(true)
      expect(failed.output).toContain('attachments')
      expect(failed.output).toContain('list_work')
      expect(failed.output).not.toContain(handle)
      expect(() => tool.describeApproval!(origin, bad)).toThrow(failed.output)
      expect(all()).toEqual([])
      expect(host.kick).not.toHaveBeenCalled()

      const other = { title: 'Independent', ...fields }
      const batch = await tool.execute(origin, { items: [other, bad] }, signal)
      const [accepted, rejected] = JSON.parse(batch.output).items
      expect(accepted).toMatchObject({ accepted: true })
      expect(rejected).toMatchObject({ accepted: false, error: failed.output })
      expect(all()).toHaveLength(1)
      const corrected = await tool.execute(origin, { items: [other, { title: bad.title, ...fields }] }, signal)
      expect(JSON.parse(corrected.output).items).toEqual([accepted, expect.objectContaining({ accepted: true })])
      expect(all()).toHaveLength(2)
      expect(host.kick).toHaveBeenCalledTimes(2)
    }
  )

  it('corrects a revision with no new attachments using the original delivery_id', async () => {
    const draft = await dispatchWork(host.next('draft', text), { message: text })
    finish(draft)
    const origin = host.next('revise', 'Revise the report.')
    const tool = createCoordinatorTools().find((entry) => entry.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const edit = { delivery_id: draft.deliveryId, title: 'Report', message: 'Revise the report.' }
    const bad = { ...edit, attachments: ['file_0123456789abcdef'] }
    const failed = await tool.execute(origin, bad, signal)
    expect(failed.isError).toBe(true)
    expect(failed.output).toContain('delivery_id')
    expect(failed.output).toMatch(/omit attachments/i)
    expect(() => tool.describeApproval!(origin, bad)).toThrow(failed.output)
    expect(all()).toHaveLength(1)
    expect(messages.listAcceptedSessionDeliveries(draft.sessionId)).toEqual([])
    const revised = await tool.execute(origin, edit, signal)
    expect(JSON.parse(revised.output)).toMatchObject({
      accepted: true,
      work_id: draft.workRef,
      session_id: draft.sessionId,
      revision: 2
    })
    expect(all()).toHaveLength(2)
  })

  it('returns project receipts in request order and replays their assigned numbers after reordering', async () => {
    const origin = host.next('separate', text)
    const tool = createCoordinatorTools().find((t) => t.name === 'coordinate_project')!
    const location = listWorkTargets(origin).visible.workspaces.find((row) => row.project === 'active')!
    const { title, acceptance } = reserve()
    const args = {
      items: [
        { title, acceptance, workspace_id: location.workspace_id },
        { acceptance, title: 'Risks', workspace_id: location.workspace_id }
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
    const { items } = JSON.parse(result.output)
    expect(items).toMatchObject([{ item: 1 }, { item: 2 }])
    const retry = await tool.execute(origin, { items: [...args.items].reverse() }, new AbortController().signal)
    expect(JSON.parse(retry.output).items).toEqual([...items].reverse())
    expect(
      listWorkTargets(origin)
        .visible.work.map((row) => row.item)
        .sort()
    ).toEqual([1, 2])
    expect(messages.listAcceptedSessionDeliveries(pa.ensureProjectCoordinator(project).mainSessionId)).toHaveLength(2)
  })

  it('rejects a real delivery owned by another coordinator before redirecting its work', async () => {
    const owner = seedCoordinatorTurn(dbh.db, project)
    const turn = owner.next('project-owner', text, (session, source) =>
      publications.recordInputTx(dbh.db, session, source)
    )
    const work = await dispatchWork(turn, { message: text })
    finish(work)
    const origin = host.next('foreign', text)
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const args = { title: 'Report', message: 'Revise the report', delivery_id: work.deliveryId }
    expect(() => tool.describeApproval!(origin, args)).toThrow()
    expect(await tool.execute(origin, args, new AbortController().signal)).toMatchObject({ isError: true })
    expect(all().map((row) => row.deliveryId)).toEqual([work.deliveryId])
    expect(messages.listAcceptedSessionDeliveries(work.sessionId)).toEqual([])
  })

  it('accepts a new item after a revision and replays only that revision on retry', async () => {
    const first = host.next('independent', text)
    const draft = await dispatchWork(first, { message: text })
    finish(draft)
    const origin = host.next('combined', 'Revise the report and deliver it together with the resume.')
    const tool = createCoordinatorTools().find((t) => t.name === 'dispatch_work')!
    const signal = new AbortController().signal
    const update = {
      delivery_id: draft.deliveryId,
      title: 'Report',
      message: 'Revise the report'
    }
    const partial = await tool.execute(origin, update, signal)
    expect(JSON.parse(partial.output)).toEqual({
      accepted: true,
      item: 1,
      work_id: draft.workRef,
      session_id: draft.sessionId,
      revision: 2,
      delivery_id: expect.any(String)
    })
    const second = await tool.execute(origin, { title: 'Resume', message: 'Translate the resume' }, signal)
    expect(JSON.parse(second.output)).toMatchObject({ accepted: true, item: 2 })
    expect(await tool.execute(origin, update, signal)).toEqual(partial)
    expect(all()).toHaveLength(3)
  })

  it('rolls back the delivery with a rejected assignment and frees its item number', async () => {
    const origin = host.next('rollback', text)
    const owner = pa.ensureProjectCoordinator(project)
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER refuse_assignment BEFORE INSERT ON assistant_assignment BEGIN SELECT RAISE(ABORT,'failed to save assignment'); END;"
    )
    try {
      await expect(coordinateProject(origin, reserve())).rejects.toThrow()
      expect(messages.listAcceptedSessionDeliveries(owner.mainSessionId)).toEqual([])
      expect(host.kick).not.toHaveBeenCalled()
      expect(all()).toHaveLength(0)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER refuse_assignment')
    }
    const started = await coordinateProject(origin, reserve())
    expect(await coordinateProject(origin, reserve())).toEqual(started)
    expect(started.item).toBe(1)
    const worker = await dispatchWork(origin, { title: 'Resume', message: text })
    expect(worker.item).toBe(2)
    expect(
      all()
        .map((work) => work.item)
        .sort()
    ).toEqual([1, 2])
    expect(host.kick).toHaveBeenCalledTimes(2)
  })

  it('ignores a legacy manifest when filling another slot and explicitly covering both receipts', async () => {
    const origin = host.next('combined', text)
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    const first = await dispatchWork(origin, { title: 'Report', message: text })
    dbh.db
      .update(works)
      .set({ jointItems: ['Report', 'Resume', 'Extra'] })
      .run()
    const second = await dispatchWork(origin, { title: 'Resume', message: text })
    const a = finish(first)!
    const b = finish(second)!
    const receivedA = host.receive(a.id)
    const sent = await publishToUser(receivedA, {
      message: 'Report and resume',
      covered_delivery_ids: [first.deliveryId, second.deliveryId]
    })
    expect(publications.conversation().entries.at(-1)?.id).toBe(sent.messageId)
    const receivedB = host.receive(b.id)
    expect(claimMissingResponses([receivedB])).toEqual([])
    await expect(publishToUser(receivedB, { message: 'Another answer' })).rejects.toThrow()
    expect(publications.conversation().entries.filter((entry) => entry.kind === 'answer')).toHaveLength(1)
  })

  it('allows an independent answer while a sibling is pending and revises only the selected result', async () => {
    const origin = host.next('independent-answers', text)
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    const one = await dispatchWork(origin, { title: 'Report', message: text })
    const two = await dispatchWork(origin, { title: 'Resume', message: text })
    dbh.db
      .update(works)
      .set({ jointItems: ['Report', 'Resume'] })
      .where(eq(works.deliveryId, one.deliveryId))
      .run()
    const firstReceipt = host.receive(finish(one)!.id)
    await publishToUser(firstReceipt, { message: 'One is done' })
    expect(publications.work(two.workRef).status).toBe('accepted')
    finish(two)
    const next = host.next('replacement', text)
    const revision = await dispatchWork(next, { workRef: one.workRef, expectedRevision: one.revision, message: text })
    expect(listWorkTargets(next).visible.work).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ work_id: one.workRef, revision: 2, delivery_id: revision.deliveryId }),
        expect.objectContaining({ work_id: two.workRef, revision: 1, delivery_id: two.deliveryId })
      ])
    )
    expect(publications.work(two.workRef).status).toBe('completed')
  })

  it('limits a root to 64 distinct accepted slots and charges neither replays nor rollbacks', async () => {
    const origin = host.next('quota', text)
    const districtReport = (district: number) => coordinateProject(origin, reserve('District ' + district + ' report'))
    for (let district = 1; district <= 60; district++) await districtReport(district)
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
    const last = await Promise.allSettled([61, 62, 63, 64].map(districtReport))
    expect(last.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(last[3]).toMatchObject({ status: 'rejected' })
    const replay = await districtReport(61)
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
  const dbh = setupTestDatabase({ beforeMigration: '0072_pa_project_assignments' })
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
