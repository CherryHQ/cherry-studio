import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { observeCoordinatorDeliveries, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works
} from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { openAssignmentsTx } from '@data/services/assistantAssignments'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { reconcileAssignments } from '../coordinatorAssignmentRecovery'
import { coordinateProject } from '../coordinatorAssignments'
import { dispatchWork, cancelWork, listWorkTargets } from '../coordinatorDispatch'
import { listParentAssignments, replyToParent } from '../coordinatorReply'
import { coordinatorService } from '../CoordinatorService'
import { assertCoordinatorReceipt, type TrustedTurn } from '../paAccess'
import { recoverSessionDeliveries } from '../recoverSessionDeliveries'

describe('coordinator responsibility recovery', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let root: string
  let project: string
  const text = 'Prepare the report. Verify risks.'
  const reserve = (title = 'Prepare the report.') => ({
    project,
    title,
    message: text,
    acceptance: 'Verify risks.'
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

  async function consumedAssignments() {
    const other = workspaces.findOrCreateByPath(await mkdtemp(path.join(root, 'other-'))).id
    pa.enableProject({ workspaceId: other })
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, { ...reserve('Verify risks.'), project: other })
    settle(seedCoordinatorTurn(dbh.db, project).receive(a.deliveryId))
    settle(seedCoordinatorTurn(dbh.db, other).receive(b.deliveryId))
    return openAssignmentsTx(dbh.db).map(({ work }) => work)
  }

  it.each(['verification', 'notice insertion', 'notice validation'])(
    'recovers an independent project in the same sweep after a failure during %s',
    async (step) => {
      const [first, second] = await consumedAssignments()
      const kick = observeCoordinatorDeliveries()
      const notify = vi.spyOn(publications, 'notify')
      const fault =
        step === 'notice validation' ? DataApiErrorFactory.notFound('Notice') : new Error('Assignment recovery failed')
      if (step === 'verification') {
        vi.spyOn(assistantWorkService, 'verifyTx').mockImplementationOnce(() => {
          throw fault
        })
      } else {
        const insert = messages.acceptCoordinatorNoticeTx.bind(messages)
        vi.spyOn(messages, 'acceptCoordinatorNoticeTx').mockImplementationOnce((tx, input) => {
          insert(tx, input)
          throw fault
        })
      }

      await expect(reconcileAssignments()).rejects.toBe(fault)
      expect(state(first.deliveryId)).toMatchObject({ needsReview: false, reviewDeliveryId: null })
      const review = state(second.deliveryId)?.reviewDeliveryId
      expect(review).toBeTruthy()
      expect(replies().map((row) => row.id)).toEqual([review])
      expect(kick).toHaveBeenCalledExactlyOnceWith(second.sessionId)
      expect(notify).toHaveBeenCalledOnce()

      await reconcileAssignments()
      expect(state(first.deliveryId)?.reviewDeliveryId).toBeTruthy()
      expect(state(second.deliveryId)?.reviewDeliveryId).toBe(review)
      expect(replies()).toHaveLength(2)
      for (const work of [first, second]) {
        expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery?.status).toBe('consumed')
      }
    }
  )

  it('stops on a database failure without treating the assignment as unresolved', async () => {
    await consumedAssignments()
    const fault = DataApiErrorFactory.database(new Error('Database unavailable'))
    vi.spyOn(assistantWorkService, 'verifyTx').mockImplementationOnce(() => {
      throw fault
    })
    await expect(reconcileAssignments()).rejects.toBe(fault)
    expect(replies()).toHaveLength(0)
    expect(openAssignmentsTx(dbh.db).map(({ assignment }) => assignment.needsReview)).toEqual([false, false])
  })

  it.each(['pause', 'transaction failure'])('publishes committed reviews before stopping for a %s', async (reason) => {
    const [first, second] = await consumedAssignments()
    const notify = vi.spyOn(publications, 'notify')
    const fault = new Error('Transaction unavailable')
    const manager = { isWriteQuiesced: false }
    MockApplicationUtils.setService('AiStreamManager', manager)
    const publish = messages.publishDeliveryChanges.bind(messages)
    vi.spyOn(messages, 'publishDeliveryChanges').mockImplementationOnce((changes) => {
      publish(changes)
      if (reason === 'pause') manager.isWriteQuiesced = true
      else
        vi.spyOn(application.get('DbService'), 'withWriteTx').mockImplementationOnce(() => {
          throw fault
        })
    })

    if (reason === 'pause') await reconcileAssignments()
    else await expect(reconcileAssignments()).rejects.toBe(fault)
    expect(notify).toHaveBeenCalledOnce()
    expect(state(first.deliveryId)?.reviewDeliveryId).toBeTruthy()
    expect(state(second.deliveryId)?.reviewDeliveryId).toBeNull()
  })

  it('defers review only for the assignment with queued or in-flight parent help', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const b = await coordinateProject(origin, reserve('Verify risks.'))
    const owner = seedCoordinatorTurn(dbh.db, project)
    settle(owner.receive(a.deliveryId))
    const start = owner.receive(b.deliveryId)
    messages.selectBranch(host.sessionId, origin.turnRef)
    const progress = { final: false, message: 'Please confirm the recipient.' }
    const alert = await replyToParent(start, { ...progress, assignment_id: a.deliveryId, needs_attention: true })
    await replyToParent(start, { ...progress, assignment_id: b.deliveryId })
    settle(start)

    recoverSessionDeliveries()
    await Promise.all([reconcileAssignments(owner.sessionId), reconcileAssignments()])
    expect(state(a.deliveryId)).toMatchObject({ reviewDeliveryId: null, needsReview: false })
    expect(messages.listAcceptedSessionDeliveries(owner.sessionId).map((row) => row.id)).toEqual([
      state(b.deliveryId)?.reviewDeliveryId
    ])
    const queued = messages.listAcceptedSessionDeliveries(host.sessionId)
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, queued)?.id).toBe(alert.deliveryId)
    const handling = host.receive(alert.deliveryId)
    recoverSessionDeliveries()
    expect(messages.getSessionMessage(host.sessionId, alert.deliveryId).delivery?.status).toBe('delivering')
    await reconcileAssignments()
    expect(state(a.deliveryId)).toMatchObject({ reviewDeliveryId: null, needsReview: false })

    settle(handling)
    await Promise.all([reconcileAssignments(), reconcileAssignments(owner.sessionId)])
    const review = state(a.deliveryId)?.reviewDeliveryId
    expect(review).toBeTruthy()
    expect(messages.listAcceptedSessionDeliveries(owner.sessionId).map((row) => row.id)).toEqual([
      state(b.deliveryId)?.reviewDeliveryId,
      review
    ])
  })

  it.each(['failed', 'cancelled'] as const)(
    'reconciles %s parent help without leaving a stalled assignment',
    async (end) => {
      const origin = begin()
      const a = await coordinateProject(origin, reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      const start = owner.receive(a.deliveryId)
      const alert = await replyToParent(start, { final: false, needs_attention: true, message: 'Confirm recipient.' })
      settle(start)
      await reconcileAssignments()
      expect(state(a.deliveryId)?.reviewDeliveryId).toBeNull()

      if (end === 'cancelled') {
        await cancelWork(origin, a.deliveryId)
        await reconcileAssignments()
        expect(state(a.deliveryId)).toMatchObject({ outcome: 'cancelled', reviewDeliveryId: null })
        expect(messages.getSessionMessage(host.sessionId, alert.deliveryId).delivery?.status).toBe('consumed')
      } else {
        messages.failSessionDelivery(messages.getSessionMessage(host.sessionId, alert.deliveryId), {
          code: 'TARGET_UNAVAILABLE',
          message: 'Unavailable'
        })
        await reconcileAssignments()
        expect(state(a.deliveryId)?.reviewDeliveryId).toBeTruthy()
      }
    }
  )

  it('rechecks a consumed start once despite concurrent startup and a later sweep, then exposes missing evidence', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    settle(start)
    expect(messages.listRecoverableSessionDeliveries(owner.sessionId)).toEqual([])
    await Promise.all([reconcileAssignments(), reconcileAssignments()])
    const review = state(a.deliveryId)?.reviewDeliveryId
    expect(review).toBeTruthy()
    expect(replies().map((row) => row.id)).toEqual([review])
    assertCoordinatorReceipt(owner.sessionId, review!)
    expect(messages.getSessionMessage(owner.sessionId, a.deliveryId).delivery?.status).toBe('consumed')
    const follow = owner.receive(review!)
    expect(listWorkTargets(follow).visible.assignments).toHaveLength(1)
    settle(follow)
    await reconcileAssignments()
    expect(publications.work(a.workRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review' })
    expect(replies()).toHaveLength(1)
    expect(all()).toHaveLength(1)
  })

  it.each(['TARGET_UNAVAILABLE', 'EXTERNAL_OUTCOME_UNKNOWN'])(
    'reconciles an unclaimed start with %s without replay',
    async (code) => {
      const origin = begin()
      const a = await coordinateProject(origin, reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      const pending = messages.getSessionMessage(owner.sessionId, a.deliveryId)
      expect(messages.failSessionDelivery(pending, { code, message: 'private error detail' })).toBeNull()
      await reconcileAssignments()
      await reconcileAssignments()
      expect(all()).toHaveLength(1)
      if (code === 'EXTERNAL_OUTCOME_UNKNOWN') {
        expect(replies()).toHaveLength(0)
        expect(publications.work(a.workRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review' })
        expect(listWorkTargets(origin).visible.work).toMatchObject([{ status: 'blocked', outcome: null }])
        return
      }
      expect(replies()).toHaveLength(1)
      expect(JSON.stringify(messages.getSessionMessage(origin.sessionId, replies()[0].id))).not.toContain(
        'private error detail'
      )
      const receipt = replies()[0]
      assertCoordinatorReceipt(origin.sessionId, receipt.id)
      expect(pa.readCoordinatorReceipt(origin.sessionId, receipt.id)).toMatchObject({
        kind: 'final',
        outcome: 'failed',
        requestId: a.deliveryId
      })
      expect(publications.work(a.workRef)).toMatchObject({ status: 'failed', blocker: 'execution_failed' })
      expect(listWorkTargets(origin).visible.work).toMatchObject([{ outcome: 'failed', blocker: 'execution_failed' }])
      settle(host.receive(receipt.id))
      await reconcileAssignments()
      expect(replies()).toHaveLength(1)
    }
  )

  it.each(['failed', 'interrupted'] as const)(
    'keeps a child and its receipt claimable when the project start ended with %s',
    async (outcome) => {
      const a = await coordinateProject(begin(), reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      const start = owner.receive(a.deliveryId)
      const child = await dispatchWork(start, { message: text })
      dbh.db
        .update(inputs)
        .set({ status: outcome === 'failed' ? 'error' : 'paused' })
        .where(eq(inputs.id, start.turnRef))
        .run()
      messages.finalizeSessionDelivery({
        requestSessionId: start.sessionId,
        requestMessageId: start.sourceRef,
        assistantMessageId: start.turnRef,
        outcome
      })
      await reconcileAssignments()
      expect(state(a.deliveryId)).toMatchObject({ needsReview: false, reviewDeliveryId: null })
      pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
      const receipt = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
        code: 'TARGET_UNAVAILABLE',
        message: 'Unavailable'
      })!
      await reconcileAssignments()
      pa.assertCoordinatorClaimTx(dbh.db, owner.sessionId, receipt.id)
      const turn = owner.receive(receipt.id)
      await replyToParent(turn, { ...done, outcome: 'failed' })
      settle(turn)
      await reconcileAssignments()
      expect(publications.work(a.workRef)).toMatchObject({ status: 'failed', blocker: 'execution_failed' })
      expect(replies()).toHaveLength(1)
      expect(all()).toHaveLength(2)
    }
  )

  it('accepts a queued child and its reply after a long pause across the review checkpoint', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    settle(start)
    pa.updateProject(project, { expectedRevision: 1, state: 'paused' })
    vi.spyOn(Date, 'now').mockReturnValue(state(a.deliveryId)!.deadlineAt + 100)
    await reconcileAssignments()
    expect(() => pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)).toThrow()
    pa.updateProject(project, { expectedRevision: 2, state: 'active' })
    await reconcileAssignments()
    expect(state(a.deliveryId)?.needsReview).toBe(false)
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
    const receipt = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
      code: 'TARGET_UNAVAILABLE',
      message: 'Unavailable'
    })!
    await reconcileAssignments()
    pa.assertCoordinatorClaimTx(dbh.db, owner.sessionId, receipt.id)
    const turn = owner.receive(receipt.id)
    await replyToParent(turn, { ...done, outcome: 'partial' })
    expect(state(a.deliveryId)?.outcome).toBe('partial')
    expect(replies()).toHaveLength(1)
  })

  it('never restarts a task while a child or a still unread receipt explains the wait', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    settle(start)
    await reconcileAssignments()
    expect(replies()).toHaveLength(0)
    const pending = messages.getSessionMessage(child.sessionId, child.deliveryId)
    const receipt = messages.failSessionDelivery(pending, { code: 'TARGET_UNAVAILABLE', message: 'Not reachable' })!
    await reconcileAssignments()
    expect(replies()).toHaveLength(0)
    expect(state(a.deliveryId)?.outcome).toBeNull()
    const report = owner.receive(receipt.id)
    await replyToParent(report, { ...done, outcome: 'partial' })
    settle(report)
    await reconcileAssignments()
    expect(state(a.deliveryId)).toMatchObject({ outcome: 'partial', reviewDeliveryId: null })
    expect(replies()).toHaveLength(1)
    expect(publications.work(a.workRef)).toMatchObject({ blocker: 'needs_review' })
  })

  it.each(['workspace', 'project'] as const)(
    'keeps queued assignments and child deliveries after a %s rename',
    async (via) => {
      const rename = (name: string) => {
        if (via === 'workspace') workspaces.update(project, { name })
        else pa.updateProject(project, { name, expectedRevision: pa.resolveProject(project).revision })
      }
      const a = await coordinateProject(begin(), reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      rename('Editing')
      await reconcileAssignments()
      expect(state(a.deliveryId)).toMatchObject({ projectRevision: 2, needsReview: false })
      assertCoordinatorReceipt(owner.sessionId, a.deliveryId)
      const started = owner.receive(a.deliveryId)
      const child = await dispatchWork(started, { message: text })
      settle(started)
      rename('Review')
      await reconcileAssignments()
      expect(state(a.deliveryId)).toMatchObject({ projectRevision: 3, needsReview: false })
      pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
      expect(all()).toHaveLength(2)
    }
  )

  it.each([false, true])(
    'waits for independent work and its receipt before flagging missing evidence (reverse rows: %s)',
    async (reverse) => {
      const a = await coordinateProject(begin(), reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      const start = owner.receive(a.deliveryId)
      const first = await dispatchWork(start, { message: 'Prepare the report.' })
      const second = await dispatchWork(start, { message: 'Verify risks.' })
      settle(start)

      const unavailable = { code: 'TARGET_UNAVAILABLE' as const, message: 'Unavailable' }
      const lost = messages.failSessionDelivery(
        messages.getSessionMessage(first.sessionId, first.deliveryId),
        unavailable
      )!
      messages.failSessionDelivery(lost, unavailable)
      expect(messages.getSessionMessage(lost.sessionId, lost.id).delivery?.status).toBe('failed')

      dbh.sqlite.pragma(`reverse_unordered_selects = ${reverse ? 'ON' : 'OFF'}`)
      try {
        await reconcileAssignments()
        expect(state(a.deliveryId)).toMatchObject({ needsReview: false, reviewDeliveryId: null })
        pa.assertWorkDeliveryTx(dbh.db, second.sessionId, second.deliveryId)
        const unread = messages.failSessionDelivery(
          messages.getSessionMessage(second.sessionId, second.deliveryId),
          unavailable
        )!
        await reconcileAssignments()
        expect(state(a.deliveryId)).toMatchObject({ needsReview: false, reviewDeliveryId: null })
        pa.assertCoordinatorClaimTx(dbh.db, owner.sessionId, unread.id)

        settle(owner.receive(unread.id))
        await reconcileAssignments()
        expect(state(a.deliveryId)).toMatchObject({ needsReview: true, reviewDeliveryId: null })
        expect(replies()).toHaveLength(0)
        expect(all()).toHaveLength(3)
      } finally {
        dbh.sqlite.pragma('reverse_unordered_selects = OFF')
      }
    }
  )

  it('lets the coordinator consume an unknown external outcome without replaying the child', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    settle(start)
    const receipt = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
      code: 'EXTERNAL_OUTCOME_UNKNOWN',
      message: 'Execution could not be verified'
    })!

    await reconcileAssignments()
    expect(state(a.deliveryId)).toMatchObject({ needsReview: false, reviewDeliveryId: null })
    pa.assertCoordinatorClaimTx(dbh.db, owner.sessionId, receipt.id)
    settle(owner.receive(receipt.id))
    await reconcileAssignments()
    expect(state(a.deliveryId)).toMatchObject({ needsReview: true, reviewDeliveryId: null })
    expect(messages.getSessionMessage(child.sessionId, child.deliveryId).delivery).toMatchObject({
      status: 'failed',
      error: { code: 'EXTERNAL_OUTCOME_UNKNOWN' }
    })
    expect(replies()).toHaveLength(0)
    expect(all()).toHaveLength(2)
  })

  it('keeps the original unclaimed project and child inputs queued while paused and blocks archival', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const update = (state: 'paused' | 'active' | 'archived') =>
      pa.updateProject(project, { state, expectedRevision: pa.resolveProject(project).revision })
    update('paused')
    expect(() => assertCoordinatorReceipt(owner.sessionId, a.deliveryId)).toThrow()
    await reconcileAssignments()
    expect(replies()).toHaveLength(0)
    expect(messages.listAcceptedSessionDeliveries(owner.sessionId).map((row) => row.id)).toEqual([a.deliveryId])
    expect(() => update('archived')).toThrow()
    update('active')
    assertCoordinatorReceipt(owner.sessionId, a.deliveryId)
    const started = owner.receive(a.deliveryId)
    const child = await dispatchWork(started, { message: text })
    settle(started)
    update('paused')
    expect(() => pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)).toThrow()
    expect(messages.getSessionMessage(child.sessionId, child.deliveryId).delivery?.status).toBe('accepted')
    update('active')
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
    expect(state(a.deliveryId)?.projectRevision).toBe(pa.resolveProject(project).revision)
    expect(all()).toHaveLength(2)
  })

  it('keeps only the accepted assignment on hold when project instructions change', async () => {
    const a = await coordinateProject(begin(), reserve())
    dbh.db
      .update(works)
      .set({ jointItems: ['Report', 'Resume'] })
      .run()
    const owner = seedCoordinatorTurn(dbh.db, project)
    pa.updateProject(project, { expectedRevision: 1, instructions: 'Use a different source.' })
    await reconcileAssignments()
    expect(() => assertCoordinatorReceipt(owner.sessionId, a.deliveryId)).toThrow()
    expect(publications.work(a.workRef)).toMatchObject({
      status: 'blocked',
      blocker: 'needs_review'
    })
    expect(publications.work(a.workRef)).not.toHaveProperty('missingItems')
    expect(messages.listAcceptedSessionDeliveries(owner.sessionId).map((row) => row.id)).toEqual([a.deliveryId])
    expect(all()).toHaveLength(1)
  })

  it('cancels an assignment past its review checkpoint without interrupting a newer turn', async () => {
    const origin = begin()
    const a = await coordinateProject(origin, reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: text })
    settle(start)
    dbh.db.update(assignments).set({ deadlineAt: 1 }).where(eq(assignments.deliveryId, a.deliveryId)).run()
    await reconcileAssignments()
    expect(replies()).toHaveLength(0)
    expect(state(a.deliveryId)?.needsReview).toBe(false)
    pa.assertWorkDeliveryTx(dbh.db, child.sessionId, child.deliveryId)
    await cancelWork(origin, a.deliveryId)
    expect(messages.getSessionMessage(child.sessionId, child.deliveryId).delivery?.error?.code).toBe('CANCELLED')
    expect(owner.abort).not.toHaveBeenCalled()
    expect(state(a.deliveryId)?.outcome).toBe('cancelled')
    expect(replies()).toHaveLength(1)
  })

  it('reuses the same child item on a later receipt turn and fills only the missing delivery', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const start = owner.receive(a.deliveryId)
    const first = { message: 'Prepare the report.' }
    const child = await dispatchWork(start, first)
    settle(start)
    const receipt = messages.failSessionDelivery(messages.getSessionMessage(child.sessionId, child.deliveryId), {
      code: 'TARGET_UNAVAILABLE',
      message: 'Unavailable'
    })!
    const next = owner.receive(receipt.id)
    const repeated = await dispatchWork(next, first)
    expect(repeated).toEqual(child)
    expect(all().filter((work) => work.parentDeliveryId === a.deliveryId)).toHaveLength(1)
    const second = await dispatchWork(next, { message: 'Verify risks.' })
    await expect(replyToParent(next, done)).rejects.toMatchObject({ code: 'CHILD_WORK_PENDING' })
    expect(all().filter((work) => work.parentDeliveryId === a.deliveryId)).toHaveLength(2)
    const items = listWorkTargets(next).visible.work
    expect(items.map((row) => row.item).sort()).toEqual([1, 2])
    expect(items.find((row) => row.item === 1)?.delivery_id).toBe(child.deliveryId)
    expect(items.find((row) => row.item === 2)?.delivery_id).toBe(second.deliveryId)
    expect(messages.listAcceptedSessionDeliveries(second.sessionId)).toHaveLength(1)
  })

  it('checks the lifecycle hold at the destination after preparation and before admission', async () => {
    const origin = begin()
    const owner = pa.ensureProjectCoordinator(project)
    MockApplicationUtils.setService('AgentLifecycleService', {
      isAssignmentTargetLocked: (id: string) => id === owner.mainSessionId
    })
    await expect(coordinateProject(origin, reserve())).rejects.toThrow()
    expect(all()).toEqual([])
    expect(messages.listAcceptedSessionDeliveries(owner.mainSessionId)).toHaveLength(0)
    await dispatchWork(origin, { message: text, workspace_id: project })
    expect(all()).toHaveLength(1)
  })

  it('keeps a held request queued without starving a later authorized decision on the same branch', async () => {
    const first = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    pa.updateProject(project, { expectedRevision: 1, instructions: 'Use signed evidence.' })
    const independent = host.next('other', text)
    const later = await coordinateProject(independent, reserve())
    const accepted = messages.listAcceptedSessionDeliveries(owner.sessionId)
    expect(accepted.map((row) => row.id)).toEqual([first.deliveryId, later.deliveryId])
    expect(coordinatorService.nextReceiptTx(dbh.db, owner.sessionId, accepted)?.id).toBe(later.deliveryId)
    expect(messages.getSessionMessage(owner.sessionId, first.deliveryId).delivery?.status).toBe('accepted')
  })

  it.each(['review', 'receipt', 'unconfirmed receipt'] as const)(
    'keeps the other assignment open after cancellation during a %s',
    async (kind) => {
      const origin = begin()
      const a = await coordinateProject(origin, reserve())
      const b = await coordinateProject(origin, reserve('Verify risks.'))
      const owner = seedCoordinatorTurn(dbh.db, project)
      const initial = owner.receive(a.deliveryId)
      const worker = kind !== 'review' ? await dispatchWork(initial, { message: text }) : null
      settle(initial)
      settle(owner.receive(b.deliveryId))
      let next: string
      if (worker) {
        const child = messages.getSessionMessage(worker.sessionId, worker.deliveryId)
        next = messages.failSessionDelivery(child, { code: 'TARGET_UNAVAILABLE', message: 'Needs a decision' })!.id
      } else {
        await reconcileAssignments()
        next = state(a.deliveryId)!.reviewDeliveryId!
      }
      const active = owner.receive(next)
      const confirmed = kind !== 'unconfirmed receipt'
      owner.setWorkerTurn(confirmed ? active.turnRef : 'different-turn')
      await cancelWork(origin, a.deliveryId)
      await expect(replyToParent(active, done)).rejects.toThrow()
      expect(state(a.deliveryId)?.outcome).toBe('cancelled')
      expect(state(b.deliveryId)?.outcome).toBeNull()
      if (confirmed) expect(owner.abort).toHaveBeenCalledExactlyOnceWith(owner.sessionId, active.turnRef)
      else expect(owner.abort).not.toHaveBeenCalled()
    }
  )

  it.each(['expired', 'changed', 'flagged'] as const)(
    'keeps a %s obligation out of new project turns',
    async (reason) => {
      const a = await coordinateProject(begin(), reserve())
      const owner = seedCoordinatorTurn(dbh.db, project)
      settle(owner.receive(a.deliveryId))
      if (reason === 'changed')
        pa.updateProject(project, { expectedRevision: 1, instructions: 'Revised project instructions' })
      else
        dbh.db
          .update(assignments)
          .set(reason === 'expired' ? { deadlineAt: 1 } : { needsReview: true })
          .where(eq(assignments.deliveryId, a.deliveryId))
          .run()
      const b = await coordinateProject(host.next('next', text), reserve())
      const active = owner.receive(b.deliveryId)
      const forged = a.deliveryId
      expect(listParentAssignments(active).map((choice) => choice.assignment_id)).not.toContain(forged)
      await expect(replyToParent(active, { ...done, assignment_id: forged })).rejects.toThrow()
      expect(state(a.deliveryId)?.outcome).toBeNull()
      await replyToParent(active, done)
      expect(state(b.deliveryId)?.outcome).toBe('success')
    }
  )

  it('allows a confirmed terminal settlement during pause without authorizing another dispatch', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    const active = owner.receive(a.deliveryId)
    pa.updateProject(project, { expectedRevision: 1, state: 'paused' })
    workspaces.update(project, { name: 'Renamed during pause' })
    await expect(dispatchWork(active, { message: text })).rejects.toThrow()
    await replyToParent(active, done)
    expect(state(a.deliveryId)?.outcome).toBe('success')
  })

  it('holds a damaged branch for review without recreating either side', async () => {
    const a = await coordinateProject(begin(), reserve())
    const owner = seedCoordinatorTurn(dbh.db, project)
    settle(owner.receive(a.deliveryId))
    dbh.db.update(inputs).set({ replyId: null }).where(eq(inputs.id, 'request')).run()
    await reconcileAssignments()
    expect(replies()).toHaveLength(0)
    expect(state(a.deliveryId)?.needsReview).toBe(true)
    expect(publications.work(a.workRef).status).toBe('blocked')
    expect(pa.ensureProjectCoordinator(project).mainSessionId).toBe(owner.sessionId)
  })
})
