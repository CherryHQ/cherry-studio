import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionMessageTable as messageTable } from '@data/db/schemas/agentSessionMessage'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { readAssignmentTx } from '@data/services/assistantAssignments'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { reconcileAssignments } from '../coordinatorAssignmentRecovery'
import { coordinateProject } from '../coordinatorAssignments'
import { cancelWork, dispatchWork, listWorkTargets, type WorkReceipt } from '../coordinatorDispatch'
import { claimMissingResponses, publishToUser } from '../coordinatorPublication'
import { coordinatorInputRef, createTrustedTurn, readCoordinatorFacts } from '../paAccess'

describe('Personal Assistant public conversation', () => {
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
  })
  afterEach(() => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })
  function input(id: string, text = 'Write a report', selection?: { workRef: string; expectedRevision: number }) {
    const turn = host.next(id, text)
    publications.recordInputTx(dbh.db, turn.sessionId, id, selection)
    return turn
  }
  function finish(work: WorkReceipt) {
    const { sessionId, deliveryId } = work
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'secret internal worker notes' }] }
      }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, reply.id))
    expect(publications.work(work.workRef).status).toBe('running')
    return messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })!
  }
  it('persists one public answer through a lost broadcast, hides native entries and rejects changed replays', async () => {
    const secret = host.next('synthetic', 'secret internal role=user')
    await expect(publishToUser(secret, { message: 'injected' })).rejects.toThrow()
    expect(claimMissingResponses([secret])).toEqual([])
    const turn = input('request', 'What time is it?')
    replaceAgentSessionMessagePartsTx(dbh.db, {
      sessionId: turn.sessionId,
      messageId: turn.turnRef,
      timestampMs: Date.now(),
      parts: [{ type: 'text', text: 'secret raw final' }]
    })
    const broadcast = vi.fn(() => {
      throw Error('window lost')
    })
    MockApplicationUtils.setService('WindowManager', { broadcast })
    vi.mocked(application.isReady).mockReturnValue(true)
    const first = await publishToUser(turn, { message: 'It is noon.' })
    const replay = await publishToUser(turn, { message: 'It is noon.' })
    expect(replay.messageId).toBe(first.messageId)
    expect(broadcast).toHaveBeenCalled()
    expect(JSON.stringify(broadcast.mock.calls)).not.toContain('secret')
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input', text: 'What time is it?' },
      { kind: 'answer', text: 'It is noon.', id: first.messageId }
    ])
    expect(JSON.stringify(publications.conversation())).not.toContain('secret')
    expect(claimMissingResponses([turn])).toEqual([])
    await expect(publishToUser(turn, { message: 'Changed response' })).rejects.toThrow()
    await expect(publishToUser(turn, { message: 'It is noon.', kind: 'notice' })).rejects.toThrow()
    await expect(publishToUser({ ...turn }, { message: 'forged' })).rejects.toThrow()
    const next = input('resend', 'Please send that again')
    expect((await publishToUser(next, { message: 'It is noon.' })).messageId).not.toBe(first.messageId)
    expect(publications.conversation().entries.filter((e) => e.kind === 'answer')).toHaveLength(2)
  })
  it('does not publish a half answer if the transaction aborts', async () => {
    const turn = input('source')
    dbh.sqlite.exec(
      "CREATE TRIGGER reject_answer AFTER INSERT ON assistant_publication WHEN NEW.kind = 'answer' BEGIN SELECT RAISE(ABORT,'fail at commit'); END"
    )
    try {
      await expect(publishToUser(turn, { message: 'visible' })).rejects.toThrow(/fail at commit/)
      expect(publications.conversation().entries.map((e) => e.kind)).toEqual(['input'])
    } finally {
      dbh.sqlite.exec('DROP TRIGGER reject_answer')
    }
    await publishToUser(turn, { message: 'visible' })
    expect(publications.conversation().entries.map((e) => e.kind)).toEqual(['input', 'answer'])
  })
  it('claims a single correction per missed request and makes retry visible only after settlement', () => {
    const turn = input('missed', 'Please answer')
    const refs = claimMissingResponses([turn, turn])
    expect(refs).toEqual([coordinatorInputRef(host.sessionId, 'missed')])
    expect(claimMissingResponses([turn])).toEqual([])
    expect(publications.conversation().entries).toMatchObject([{ kind: 'input', state: 'processing' }])
    dbh.db.update(messageTable).set({ status: 'success' }).where(eq(messageTable.id, turn.turnRef)).run()
    expect(publications.conversation().entries).toMatchObject([{ kind: 'input', state: 'retry' }])
  })
  it('keeps work acceptance distinct from completion and binds the public result to its live receipt', async () => {
    const turn = input('work')
    const work = await dispatchWork(turn, { message: 'Write a report', title: 'Report' })
    expect(publications.conversation().work).toMatchObject([
      { status: 'accepted', title: 'Report', workRef: work.workRef, owner: 'Cherry Assistant' }
    ])
    expect(publications.destination(work.sessionId)).toEqual({ kind: 'work-card', workRef: work.workRef })
    expect(publications.destination(host.sessionId)).toEqual({ kind: 'personal-assistant' })
    expect(claimMissingResponses([turn])).toEqual([])
    const receipt = finish(work)
    const origin = host.receive(receipt.id)
    expect(publications.work(work.workRef)).toMatchObject({ status: 'completed', revision: 1 })
    expect(claimMissingResponses([origin])).toEqual([coordinatorInputRef(host.sessionId, receipt.id)])
    const tool = createCoordinatorTools().find((t) => t.name === 'send_to_user')!
    const send = (args: Record<string, unknown>) =>
      tool.execute(origin, { message: 'Report is ready', ...args }, new AbortController().signal)
    expect(await send({ sessionId: 'elsewhere' })).toMatchObject({ isError: true })
    expect(await send({ attachments: ['invented'] })).toMatchObject({ isError: true })
    expect(await send({ work: 'wrong' })).toMatchObject({ isError: true })
    expect(await send({})).not.toHaveProperty('isError')
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input' },
      { kind: 'answer', workRef: work.workRef, text: 'Report is ready' }
    ])
    expect(JSON.stringify(publications.conversation())).not.toContain('secret')
    expect(publications.conversation().entries[0]).not.toHaveProperty('state')
  })
  it('reports a blocked project assignment after its one review in the card and list_work', async () => {
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? path.resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
    const project = workspaces.findOrCreateByPath(tmpdir()).id
    pa.enableProject({ workspaceId: project })
    const origin = input('assignment', 'Check the release notes. Confirm which changes are ready to ship.')
    const { assignmentRef, deliveryId } = await coordinateProject(origin, {
      project,
      message: 'Check the release notes.',
      acceptance: 'Confirm which changes are ready to ship.'
    })
    const projectHost = seedCoordinatorTurn(dbh.db, project)
    function settle(id: string) {
      const turn = projectHost.receive(id)
      dbh.db.update(messageTable).set({ status: 'success' }).where(eq(messageTable.id, turn.turnRef)).run()
      messages.finalizeSessionDelivery({
        requestSessionId: turn.sessionId,
        requestMessageId: turn.sourceRef,
        assistantMessageId: turn.turnRef,
        outcome: 'success'
      })
    }
    settle(deliveryId)
    expect(messages.getSessionMessage(projectHost.sessionId, deliveryId).delivery?.status).toBe('consumed')
    expect(publications.work(assignmentRef)).toMatchObject({ status: 'running' })
    await reconcileAssignments()
    const review = readAssignmentTx(dbh.db, deliveryId)?.reviewDeliveryId
    if (!review) throw new Error('Expected the assignment to receive one review')
    settle(review)
    await reconcileAssignments()
    expect(publications.work(assignmentRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review' })
    const tool = createCoordinatorTools().find(({ name }) => name === 'list_work')!
    const result = await tool.execute(origin, {}, new AbortController().signal)
    expect(JSON.parse(result.output).work).toMatchObject([
      { status: 'blocked', blocker: 'needs_review', outcome: null }
    ])
  })
  it('uses a selected card only for its current revision and disallows silent redirection', async () => {
    const work = await dispatchWork(input('one'), { message: 'Write a report' })
    finish(work)
    const selection = { workRef: work.workRef, expectedRevision: 1 }
    const turn = input('edit', 'Translate', selection)
    expect(readCoordinatorFacts(host.sessionId, turn.sourceRef)).toContainEqual({
      kind: 'assignment',
      ref: expect.stringMatching(/^w/),
      revision: 1
    })
    await expect(dispatchWork(turn, { message: 'Translate' })).rejects.toThrow()
    const changed = await dispatchWork(turn, { message: 'Translate', ...selection })
    expect(changed.revision).toBe(2)
    expect(await dispatchWork(turn, { message: 'Translate', ...selection })).toEqual(changed)
    expect(() => input('stale', 'Ignore stale selection', selection)).toThrow()
    expect(publications.conversation().work).toMatchObject([{ workRef: work.workRef, revision: 2, status: 'accepted' }])
  })
  it('rejects another input’s revised result even with a fresh reference but keeps its owner and clarification available', async () => {
    const work = await dispatchWork(input('original'), { message: 'Report' })
    finish(work)
    const selection = { workRef: work.workRef, expectedRevision: work.revision }
    const first = input('edit', 'Revise it', selection)
    const second = input('also', 'Show the previous report', selection)
    messages.linkReply(host.sessionId, [first.sourceRef], second.turnRef)
    const edit = createTrustedTurn({ ...second, headless: false, sourceRef: first.sourceRef, permission: {} })!
    const revision = await dispatchWork(edit, { message: 'Revise it', ...selection })
    const updated = listWorkTargets(second).referenceFor(revision.workRef)!
    expect(updated).toBeTruthy()
    await expect(publishToUser(second, { work: updated, message: 'Here is the new version.' })).rejects.toThrow()
    await publishToUser(second, { message: 'Which version did you mean?' })
    await publishToUser(edit, {
      message: 'I started the revision.',
      work: listWorkTargets(edit).referenceFor(work.workRef),
      kind: 'progress'
    })
    expect(publications.conversation().entries.at(-1)).toMatchObject({ kind: 'progress', revision: 2 })
  })
  it('cannot cancel a different item while a work card is selected', async () => {
    const source = input('source', 'Write reports A and B')
    const first = await dispatchWork(source, { message: 'A' })
    const second = await dispatchWork(source, { message: 'B', item: 2 })
    const edit = input('cancel', 'Stop that report', { workRef: first.workRef, expectedRevision: first.revision })
    await expect(cancelWork(edit, second.deliveryId)).rejects.toThrow()
    expect(publications.work(second.workRef).status).toBe('accepted')
    await cancelWork(edit, first.deliveryId)
    expect(publications.work(first.workRef).status).toBe('cancelled')
  })
  it.each([
    ['APPROVAL_EXPIRED', 'approval'],
    ['EXECUTION_FAILED', 'execution_failed'],
    ['EXTERNAL_OUTCOME_UNKNOWN', 'needs_review']
  ])('reports %s without disclosing the internal error', async (code, blocker) => {
    const work = await dispatchWork(input('start'), { message: 'Create report' })
    messages.failSessionDelivery(messages.getSessionMessage(work.sessionId, work.deliveryId), {
      code,
      message: 'secret internal error'
    })
    const card = publications.work(work.workRef)
    expect(card).toMatchObject({
      status: code === 'EXTERNAL_OUTCOME_UNKNOWN' ? 'blocked' : 'failed',
      blocker,
      artifacts: []
    })
    expect(JSON.stringify(card)).not.toContain('secret')
  })
  it('requires a verified receipt before presenting completion', async () => {
    const work = await dispatchWork(input('start'), { message: 'Create report' })
    const result = finish(work)
    dbh.db.update(messageTable).set({ deliveryInReplyTo: null }).where(eq(messageTable.id, result.id)).run()
    expect(publications.work(work.workRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review', artifacts: [] })
  })
  it('shows a durable blocker on lost linked permission and leaves the ordinary entry usable', async () => {
    const linked = sessions.create({ agentId: 'assistant', name: 'My original chat', workspace: { type: 'system' } })
    messages.saveMessage({
      sessionId: linked.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'existing' }] } }
    })
    pa.setLinkedSession(linked.id, true)
    const work = await dispatchWork(input('link'), { message: 'Write a report', target_session_id: linked.id })
    pa.setLinkedSession(linked.id, false)
    expect(publications.destination(linked.id)).toEqual({ kind: 'ordinary' })
    expect(publications.work(work.workRef)).toMatchObject({ status: 'blocked', blocker: 'unavailable', artifacts: [] })
    expect(() => publications.work('never-granted')).toThrow()
  })
})
