import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messageTable } from '@data/db/schemas/agentSessionMessage'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { readAssignmentTx } from '@data/services/assistantAssignments'
import { readCoordinatedMaterialDeliveryTx, recordCoordinatorArtifactsTx } from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'

import { reconcileAssignments } from '../coordinatorAssignmentRecovery'
import { coordinateProject } from '../coordinatorAssignments'
import { cancelWork, dispatchWork, listWorkTargets, type WorkReceipt } from '../coordinatorDispatch'
import { claimMissingResponses, declareUserText } from '../coordinatorPublication'
import { replyToParent } from '../coordinatorReply'
import { createTrustedTurn, readCoordinatorFacts, type TrustedTurn } from '../paAccess'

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
    toolApprovalRegistry.clear()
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
  it('rebuilds one answer through a lost broadcast without making the private reply visible', async () => {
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
    expect(publications.conversation().entries.at(-1)?.id).toBe(first.messageId)
    expect(broadcast).toHaveBeenCalled()
    expect(JSON.stringify(broadcast.mock.calls)).not.toContain('secret')
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input', text: 'What time is it?' },
      { kind: 'answer', text: 'It is noon.', id: first.messageId }
    ])
    expect(JSON.stringify(publications.conversation())).not.toContain('secret')
    expect(claimMissingResponses([turn])).toEqual([])
    const another = await publishToUser(turn, { message: 'It is noon.' })
    expect(another.messageId).not.toBe(first.messageId)
    expect(
      publications
        .conversation()
        .entries.filter((e) => e.kind === 'answer')
        .map((e) => e.id)
    ).toEqual([first.messageId, another.messageId])
    await expect(publishToUser({ ...turn }, { message: 'forged' })).rejects.toThrow()
    const next = input('resend', 'Please send that again')
    expect((await publishToUser(next, { message: 'It is noon.' })).messageId).not.toBe(first.messageId)
    expect(publications.conversation().entries.filter((e) => e.kind === 'answer')).toHaveLength(3)
  })
  it('groups only answers for the same input and retains their original author across model changes', async () => {
    const first = input('report', 'Write my report')
    const second = input('also', 'What time is it?')
    messages.linkReply(host.sessionId, [first.sourceRef], second.turnRef)
    const report = createTrustedTurn({ ...second, headless: false, sourceRef: first.sourceRef, permission: {} })!
    const original = { id: host.agentId, name: 'Original', model: { id: 'a', name: 'Model A', provider: 'local' } }
    dbh.db.update(messageTable).set({ messageSnapshot: original }).where(eq(messageTable.id, second.turnRef)).run()
    const start = await publishToUser(report, { message: 'Overview' })
    const end = await publishToUser(report, { message: 'Next steps' })
    const other = await publishToUser(second, { message: 'Noon' })

    const later = input('later', 'Send it again')
    const updated = { ...original, name: 'Updated', model: { ...original.model, id: 'b', name: 'Model B' } }
    dbh.db.update(messageTable).set({ messageSnapshot: updated }).where(eq(messageTable.id, later.turnRef)).run()
    const repeated = await publishToUser(later, { message: 'Overview' })
    const answers = publications.conversation().entries.filter((entry) => entry.kind === 'answer')
    expect(answers).toMatchObject([
      { id: start.messageId, replyGroupId: start.messageId, messageSnapshot: original },
      { id: end.messageId, replyGroupId: start.messageId, messageSnapshot: original },
      { id: other.messageId, replyGroupId: other.messageId, messageSnapshot: original },
      { id: repeated.messageId, replyGroupId: repeated.messageId, messageSnapshot: updated }
    ])
    expect(JSON.stringify(answers)).not.toContain(second.turnRef)
  })
  it.each(['mcp__workspace__send_to_user', 'mcp__cherry_tools__send_to_user'])(
    'resolves archived declarations from %s by their exact part and displays the committed result once',
    (toolName) => {
      const origin = input('archived')
      const message = 'Complete'
      const declaration = declareUserText(origin, { message })
      const update = {
        order: ['part'],
        parts: new Map([
          [
            'part',
            {
              type: 'dynamic-tool' as const,
              state: 'output-available' as const,
              toolName,
              toolCallId: 'call',
              input: { message },
              output: { ...declaration, detail: 'x'.repeat(33 * 1024) }
            }
          ]
        ])
      }
      expect(publications.conversation().entries.map((e) => e.kind)).toEqual(['input'])
      for (let replay = 0; replay < 2; replay++) {
        messages.saveCompletedMessageParts(origin.sessionId, origin.turnRef, update)
        expect(
          dbh.sqlite
            .prepare('SELECT count(*) FROM agent_session_tool_output WHERE message_id = ?')
            .pluck()
            .get(origin.turnRef)
        ).toBe(1)
        expect(publications.conversation().entries).toMatchObject([
          { kind: 'input' },
          { id: declaration.message_id, text: message }
        ])
        expect(claimMissingResponses([origin])).toEqual([])
      }
    }
  )
  it('does not publish a half answer if the transaction aborts', async () => {
    const turn = input('source')
    dbh.sqlite.exec(
      "CREATE TRIGGER reject_answer AFTER INSERT ON agent_session_message_part WHEN NEW.type = 'dynamic-tool' BEGIN SELECT RAISE(ABORT,'fail at commit'); END"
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
    expect(refs).toEqual(['missed'])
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
    expect(claimMissingResponses([origin])).toEqual([])
    const lookup = createCoordinatorTools().find((tool) => tool.name === 'list_work')!
    const signal = new AbortController().signal
    const byWork = { work_id: work.workRef }
    const outOfScope = await lookup.execute(origin, { ...byWork, workspace_id: 'not-authorized' }, signal)
    expect(outOfScope).toMatchObject({ isError: true, output: expect.stringContaining('omit workspace_id') })
    expect(outOfScope.output).not.toContain('not-authorized')
    expect(JSON.parse((await lookup.execute(origin, byWork, signal)).output).work).toMatchObject([
      { delivery_id: work.deliveryId, receipt: { message_id: receipt.id, delivered: false } }
    ])
    const tool = createCoordinatorTools().find((t) => t.name === 'send_to_user')!
    const send = (args: Record<string, unknown>) =>
      tool.execute(origin, { message: 'Report is ready', ...args }, new AbortController().signal)
    expect(await send({ sessionId: 'elsewhere' })).toMatchObject({ isError: true })
    expect(await send({ attachments: ['invented'] })).toMatchObject({ isError: true })
    expect(await send({ work_id: work.workRef })).toMatchObject({ isError: true })
    expect(await send({ work_id: work.workRef, expected_revision: 2 })).toMatchObject({ isError: true })
    expect(await send({ work_id: 'wrong', expected_revision: 1 })).toMatchObject({ isError: true })
    expect(await send({})).not.toHaveProperty('isError')
    expect(publications.conversation().entries).toHaveLength(1)
    await publishToUser(origin, { message: 'Report is ready' })
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input' },
      { kind: 'answer', workRef: work.workRef, text: 'Report is ready' }
    ])
    expect(JSON.stringify(publications.conversation())).not.toContain('secret')
    expect(publications.conversation().entries[0]).not.toHaveProperty('state')
  })
  async function listWork(origin: TrustedTurn) {
    const tool = createCoordinatorTools().find(({ name }) => name === 'list_work')!
    const result = await tool.execute(origin, {}, new AbortController().signal)
    return JSON.parse(result.output).work
  }
  function settle(turn: TrustedTurn) {
    dbh.db.update(messageTable).set({ status: 'success' }).where(eq(messageTable.id, turn.turnRef)).run()
    messages.finalizeSessionDelivery({
      requestSessionId: turn.sessionId,
      requestMessageId: turn.sourceRef,
      assistantMessageId: turn.turnRef,
      outcome: 'success'
    })
  }
  it('keeps verified success and flags an unanswered receipt for review in list_work', async () => {
    const work = await dispatchWork(input('start'), { message: 'Create report' })
    settle(host.receive(finish(work).id))
    const followUp = input('follow-up', 'Is the report ready?')
    expect(publications.work(work.workRef)).toMatchObject({ status: 'completed', blocker: 'needs_review' })
    expect(await listWork(followUp)).toMatchObject([
      { status: 'consumed', outcome: 'success', blocker: 'needs_review' }
    ])
  })
  it('can publish one result while a sibling runs and settle the sibling independently', async () => {
    const turn = input('original')
    const a = await dispatchWork(turn, { message: 'Report' })
    const b = await dispatchWork(turn, { message: 'Translation' })
    const first = host.receive(finish(a).id)
    await publishToUser(first, { message: 'Report ready' })
    settle(first)
    expect(publications.work(b.workRef).status).toBe('accepted')
    const second = host.receive(finish(b).id)
    await expect(
      publishToUser(second, {
        message: 'Both ready',
        covered_delivery_ids: [a.deliveryId, b.deliveryId]
      })
    ).rejects.toThrow()
    await publishToUser(second, { message: 'Translation ready' })
    expect(
      publications
        .conversation()
        .entries.filter((row) => row.kind === 'answer')
        .map((row) => row.text)
    ).toEqual(['Report ready', 'Translation ready'])
  })
  it.each([true, false])(
    'keeps a follow-up on the selected result of an earlier request (published = %s)',
    async (published) => {
      const turn = input('original')
      const a = await dispatchWork(turn, { message: 'A' })
      const b = await dispatchWork(turn, { message: 'B' })
      settle(host.receive(finish(a).id))
      const last = host.receive(finish(b).id)
      if (published)
        await publishToUser(last, { message: 'A and B', covered_delivery_ids: [a.deliveryId, b.deliveryId] })
      settle(last)

      const followUp = input('explain', 'Explain B', { workRef: b.workRef, expectedRevision: b.revision })
      const answer = { message: 'About B', work_id: b.workRef, expected_revision: b.revision }
      expect(() =>
        declareUserText(followUp, { ...answer, covered_delivery_ids: [a.deliveryId, b.deliveryId] })
      ).toThrow()
      await publishToUser(followUp, answer)
      expect(publications.conversation().entries.at(-1)).toMatchObject({
        kind: 'answer',
        text: answer.message,
        workRef: b.workRef,
        revision: b.revision
      })
      expect(publications.work(a.workRef).blocker).toBe(published ? undefined : 'needs_review')
    }
  )
  it('can summarize a revision and a new result from the same request without consuming earlier work', async () => {
    const original = input('original')
    const a = await dispatchWork(original, { message: 'A' })
    const b = await dispatchWork(original, { message: 'B' })
    settle(host.receive(finish(a).id))
    settle(host.receive(finish(b).id))
    const turn = input('revision')
    const revision = await dispatchWork(turn, {
      workRef: a.workRef,
      expectedRevision: a.revision,
      message: 'Revise A'
    })
    const c = await dispatchWork(turn, { message: 'C' })
    const receipt = finish(revision)
    finish(c)
    expect(() =>
      declareUserText(turn, { message: 'Old request', covered_delivery_ids: [revision.deliveryId, b.deliveryId] })
    ).toThrow()
    await publishToUser(turn, { message: 'A2 and C', covered_delivery_ids: [revision.deliveryId, c.deliveryId] })
    expect(publications.work(b.workRef).blocker).toBe('needs_review')
    const delayed = host.receive(receipt.id)
    await expect(publishToUser(delayed, { message: 'A2 and C again' })).rejects.toThrow()
    settle(delayed)
    expect(publications.work(revision.workRef).blocker).toBeUndefined()
  })
  it.each([true, false])(
    'covers one fast result on the user turn only when named (explicit = %s)',
    async (explicit) => {
      const turn = input('quick')
      await publishToUser(turn, { message: 'Immediate answer' })
      const work = await dispatchWork(turn, { message: 'Calculate' })
      const summary = { message: '1517', covered_delivery_ids: [work.deliveryId] }
      expect(() => declareUserText(turn, summary)).toThrow()
      const receipt = finish(work)
      if (explicit) {
        const send = createCoordinatorTools().find((tool) => tool.name === 'send_to_user')!
        expect((await send.execute(turn, summary, new AbortController().signal)).isError).toBeFalsy()
        await publishToUser(turn, summary)
        expect(() => declareUserText(turn, summary)).toThrow()
      } else {
        await publishToUser(turn, { message: summary.message })
      }
      const delayed = host.receive(receipt.id)
      if (explicit) await expect(publishToUser(delayed, { message: '1517 again' })).rejects.toThrow()
      settle(delayed)
      expect(publications.work(work.workRef).blocker).toBe(explicit ? undefined : 'needs_review')
      const followUp = input('check-result', 'Which results did you deliver?')
      const query = createCoordinatorTools().find((tool) => tool.name === 'list_work')!
      const detail = await query.execute(followUp, { work_id: work.workRef }, new AbortController().signal)
      expect(JSON.parse(detail.output).work).toMatchObject([
        { delivery_id: work.deliveryId, receipt: { outcome: 'success', delivered: explicit } }
      ])
    }
  )
  it('covers only the named results after the combined answer commits across receipt turns', async () => {
    const turn = input('summary')
    const one = await dispatchWork(turn, { message: 'Calculate' })
    const two = await dispatchWork(turn, { message: 'Translate' })
    const three = await dispatchWork(turn, { message: 'Review' })
    settle(host.receive(finish(one).id))
    settle(host.receive(finish(three).id))
    const origin = host.receive(finish(two).id)
    const combined = {
      message: '1517 and Still waters run deep.',
      covered_delivery_ids: [one.deliveryId, two.deliveryId]
    }
    expect(() =>
      declareUserText(origin, { ...combined, covered_delivery_ids: [one.deliveryId, three.deliveryId] })
    ).toThrow()
    declareUserText(origin, combined)
    expect(publications.work(one.workRef).blocker).toBe('needs_review')
    await publishToUser(origin, combined)
    expect(() => declareUserText(origin, combined)).toThrow()
    settle(origin)
    expect(publications.conversation().entries.filter((entry) => entry.kind === 'answer')).toMatchObject([
      { workRef: two.workRef, revision: two.revision, text: combined.message }
    ])
    expect(publications.work(one.workRef).blocker).toBeUndefined()
    expect(publications.work(two.workRef).blocker).toBeUndefined()
    expect(publications.work(three.workRef).blocker).toBe('needs_review')
  })
  it('rejects unverified coverage and prevents a later receipt from repeating a committed summary', async () => {
    const elsewhere = await dispatchWork(input('separate'), { message: 'Separate request' })
    settle(host.receive(finish(elsewhere).id))
    const turn = input('together')
    const one = await dispatchWork(turn, { message: 'First' })
    const two = await dispatchWork(turn, { message: 'Second' })
    const three = await dispatchWork(turn, { message: 'Pending' })
    const failed = await dispatchWork(turn, { message: 'Fails' })
    messages.failSessionDelivery(messages.getSessionMessage(failed.sessionId, failed.deliveryId), {
      code: 'EXECUTION_FAILED',
      message: 'Worker failed'
    })
    const old = await dispatchWork(turn, { message: 'Old version' })
    settle(host.receive(finish(old).id))
    await dispatchWork(input('revision'), { message: 'Revised', workRef: old.workRef, expectedRevision: old.revision })
    const firstReceipt = finish(one)
    const later = finish(two)
    const origin = host.receive(firstReceipt.id)
    const send = createCoordinatorTools().find((tool) => tool.name === 'send_to_user')!
    const deliver = (ids: string[], kind = 'answer') =>
      send.execute(origin, { message: 'Summary', kind, covered_delivery_ids: ids }, new AbortController().signal)
    const ids = [one.deliveryId, two.deliveryId]
    for (const invalid of [
      elsewhere.deliveryId,
      three.deliveryId,
      one.deliveryId,
      failed.deliveryId,
      old.deliveryId,
      'unknown'
    ]) {
      expect((await deliver([one.deliveryId, invalid])).isError).toBe(true)
    }
    const invalidCoverage = await deliver([one.deliveryId, 'not-a-result'])
    expect(invalidCoverage.output).toContain('covered_delivery_ids')
    expect(invalidCoverage.output).not.toContain('not-a-result')
    for (const kind of ['progress', 'notice']) {
      expect(await deliver(ids, kind)).toMatchObject({ isError: true, output: expect.stringContaining('kind=answer') })
    }
    const missingRevision = await send.execute(
      origin,
      { message: 'Summary', work_id: one.workRef, covered_delivery_ids: ids },
      new AbortController().signal
    )
    expect(missingRevision).toMatchObject({ isError: true, output: expect.stringContaining('expected_revision') })
    expect((await deliver(ids)).isError).toBeFalsy()
    await publishToUser(origin, { message: 'Summary', covered_delivery_ids: ids })
    settle(origin)
    const delayed = host.receive(later.id)
    await expect(publishToUser(delayed, { message: 'Second again' })).rejects.toThrow()
    settle(delayed)
    expect(publications.work(two.workRef).blocker).toBeUndefined()
  })
  it('allows a direct answer to request an early stop without making the flag public', async () => {
    const send = createCoordinatorTools().find((tool) => tool.name === 'send_to_user')!
    const result = await send.execute(input('direct'), { message: '42', end_turn: true }, new AbortController().signal)
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.output).pa).toMatchObject({ sourceId: 'direct', kind: 'answer' })
    expect(JSON.parse(result.output).pa).not.toHaveProperty('end_turn')
  })
  async function startAssignment() {
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? path.resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
    const project = workspaces.findOrCreateByPath(tmpdir()).id
    pa.enableProject({ workspaceId: project })
    const origin = input('assignment', 'Check the release notes. Confirm which changes are ready to ship.')
    const { workRef, deliveryId } = await coordinateProject(origin, {
      project,
      message: 'Check the release notes.',
      acceptance: 'Confirm which changes are ready to ship.'
    })
    return {
      origin,
      workRef,
      deliveryId,
      workspaceId: project,
      projectHost: seedCoordinatorTurn(dbh.db, project)
    }
  }
  it.each(['direct', 'delegated'])(
    'projects live questions and approvals without exposing their payloads for %s work',
    async (route) => {
      const project = route === 'delegated' ? await startAssignment() : undefined
      const origin = project?.origin ?? input('request')
      const sender = project ? project.projectHost.receive(project.deliveryId) : origin
      const worker = await dispatchWork(sender, { message: 'Write a report' })
      if (project) settle(sender)
      const { sessionId, deliveryId } = worker
      const answer = messages.saveMessage({
        sessionId,
        parentId: deliveryId,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      messages.linkReply(sessionId, [deliveryId], answer.id)
      messages.claimSessionDeliveryTx(dbh.db, sessionId, deliveryId, answer.id)
      const runtime = application.get('AgentSessionRuntimeService')
      MockApplicationUtils.setService('AgentSessionRuntimeService', {
        ...runtime,
        pendingWorkInteraction: (id: string) => toolApprovalRegistry.pendingWorkInteraction(id)
      })
      const workRef = project?.workRef ?? worker.workRef
      expect(publications.work(workRef).status).toBe('running')
      let current = true
      const args = { path: 'secret-path', content: 'secret-content' }
      const register = (approvalId: string, question = false) =>
        toolApprovalRegistry.register({
          sessionId,
          approvalId,
          toolCallId: approvalId + '-call',
          toolName: question ? 'AskUserQuestion' : 'write',
          originalInput: args,
          resolve: vi.fn(),
          coordinator: {
            contextId: 'secret-context',
            turnRef: answer.id,
            preview: question
              ? {
                  kind: 'question',
                  questions: [
                    {
                      header: 'Report',
                      question: 'secret-question',
                      multiSelect: false,
                      options: [{ label: 'A' }, { label: 'B' }]
                    }
                  ]
                }
              : {
                  kind: 'tool',
                  toolName: 'write',
                  input: args,
                  canonicalTool: { kind: 'write', filePath: args.path, content: args.content }
                },
            canApprove: () => current,
            worker: {
              ownerSessionId: origin.sessionId,
              deliveryId,
              rootDeliveryId: project?.deliveryId ?? deliveryId,
              source: { workTitle: 'secret-title', agentName: 'secret-agent' },
              isCurrent: () => current
            }
          }
        })
      register('secret-approval')
      const waiting = { status: 'blocked', blocker: 'awaiting_approval' }
      const card = publications.conversation().work
      const listed = await listWork(origin)
      expect(card).toMatchObject([waiting])
      if (project) expect(publications.work(worker.workRef, project.workspaceId)).toMatchObject(waiting)
      expect(listed).toMatchObject([{ ...waiting, outcome: null }])
      expect(JSON.stringify([card, listed])).not.toContain('secret')
      register('secret-question', true)
      const asking = { status: 'blocked', blocker: 'awaiting_answer' }
      const mixed = publications.conversation().work
      const queried = await listWork(origin)
      expect(mixed).toMatchObject([asking])
      if (project) expect(publications.work(worker.workRef, project.workspaceId)).toMatchObject(asking)
      expect(queried).toMatchObject([{ ...asking, outcome: null }])
      expect(JSON.stringify([mixed, queried])).not.toContain('secret')
      toolApprovalRegistry.withdraw('secret-question', 'closed')
      expect(publications.work(workRef)).toMatchObject(waiting)
      current = false
      expect(publications.work(workRef).status).toBe('running')
      current = true
      register('other')
      toolApprovalRegistry.withdraw('secret-approval', 'access changed')
      expect(publications.work(workRef)).toMatchObject(waiting)
      toolApprovalRegistry.dispatch('other', { approved: true })
      expect(publications.work(workRef).status).toBe('running')
      expect(await listWork(origin)).toMatchObject([{ status: 'delivering' }])
    }
  )

  it('reports a blocked project assignment after its one review in the card and list_work', async () => {
    const { origin, workRef, deliveryId, projectHost } = await startAssignment()
    settle(projectHost.receive(deliveryId))
    expect(messages.getSessionMessage(projectHost.sessionId, deliveryId).delivery?.status).toBe('consumed')
    expect(publications.work(workRef)).toMatchObject({ status: 'running' })
    await reconcileAssignments()
    const review = readAssignmentTx(dbh.db, deliveryId)?.reviewDeliveryId
    if (!review) throw new Error('Expected the assignment to receive one review')
    settle(projectHost.receive(review))
    await reconcileAssignments()
    expect(publications.work(workRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review' })
    expect(await listWork(origin)).toMatchObject([{ status: 'blocked', blocker: 'needs_review', outcome: null }])
  })
  it('keeps a partial project report visible when the assignment needs review', async () => {
    const { origin, deliveryId, projectHost } = await startAssignment()
    await replyToParent(projectHost.receive(deliveryId), {
      message: 'Only some changes are ready.',
      final: true,
      outcome: 'partial'
    })
    expect(await listWork(origin)).toMatchObject([{ status: 'blocked', blocker: 'needs_review', outcome: 'partial' }])
  })
  it('withdraws project success from list_work when its final receipt is no longer verifiable', async () => {
    const { origin, workRef, deliveryId, projectHost } = await startAssignment()
    const report = await replyToParent(projectHost.receive(deliveryId), {
      message: 'Ready.',
      final: true,
      outcome: 'success'
    })
    await checkReceipt(origin, workRef, report.deliveryId)
  })
  it('uses a selected card only for its current revision and disallows silent redirection', async () => {
    const work = await dispatchWork(input('one'), { message: 'Write a report' })
    finish(work)
    const selection = { workRef: work.workRef, expectedRevision: 1 }
    const turn = input('edit', 'Translate', selection)
    expect(readCoordinatorFacts(host.sessionId, turn.sourceRef)).toContainEqual({
      kind: 'work',
      workId: work.workRef,
      revision: 1,
      deliveryId: work.deliveryId
    })
    await expect(dispatchWork(turn, { message: 'Translate' })).rejects.toThrow()
    const changed = await dispatchWork(turn, { message: 'Translate', ...selection })
    expect(changed.revision).toBe(2)
    expect(await dispatchWork(turn, { message: 'Translate', ...selection })).toEqual(changed)
    expect(() => input('stale', 'Ignore stale selection', selection)).toThrow()
    expect(publications.conversation().work).toMatchObject([{ workRef: work.workRef, revision: 2, status: 'accepted' }])
  })
  it('rejects another input’s revised result even with the current revision but keeps its owner and clarification available', async () => {
    const work = await dispatchWork(input('original'), { message: 'Report' })
    finish(work)
    const selection = { workRef: work.workRef, expectedRevision: work.revision }
    const first = input('edit', 'Revise it', selection)
    const second = input('also', 'Show the previous report', selection)
    messages.linkReply(host.sessionId, [first.sourceRef], second.turnRef)
    const edit = createTrustedTurn({ ...second, headless: false, sourceRef: first.sourceRef, permission: {} })!
    const revision = await dispatchWork(edit, { message: 'Revise it', ...selection })
    const updated = { work_id: revision.workRef, expected_revision: revision.revision }
    await expect(publishToUser(second, { ...updated, message: 'Here is the new version.' })).rejects.toThrow()
    await publishToUser(second, { message: 'Which version did you mean?' })
    await publishToUser(edit, {
      message: 'I started the revision.',
      ...updated,
      kind: 'progress'
    })
    expect(publications.conversation().entries.at(-1)).toMatchObject({ kind: 'progress', revision: 2 })
  })
  it('cannot cancel a different item while a work card is selected', async () => {
    const source = input('source', 'Write reports A and B')
    const first = await dispatchWork(source, { message: 'A' })
    const second = await dispatchWork(source, { message: 'B' })
    const edit = input('cancel', 'Stop that report', { workRef: first.workRef, expectedRevision: first.revision })
    await expect(cancelWork(edit, second.deliveryId)).rejects.toThrow()
    expect(publications.work(second.workRef).status).toBe('accepted')
    await cancelWork(edit, first.deliveryId)
    expect(publications.work(first.workRef).status).toBe('cancelled')
    expect(await listWork(edit)).toContainEqual(expect.objectContaining({ status: 'failed', outcome: 'interrupted' }))
  })
  it.each([
    ['APPROVAL_EXPIRED', 'approval'],
    ['POST_APPROVAL_WRITE_FAILED', 'execution_failed'],
    ['EXECUTION_FAILED', 'execution_failed'],
    ['EXTERNAL_OUTCOME_UNKNOWN', 'needs_review']
  ])('reports %s without disclosing the internal error', async (code, blocker) => {
    const origin = input('start')
    const work = await dispatchWork(origin, { message: 'Create report' })
    messages.failSessionDelivery(messages.getSessionMessage(work.sessionId, work.deliveryId), {
      code,
      message: 'secret internal error'
    })
    const card = publications.work(work.workRef)
    const listed = await listWork(origin)
    const status = code === 'EXTERNAL_OUTCOME_UNKNOWN' ? 'blocked' : 'failed'
    expect(card).toMatchObject({ status, blocker, artifacts: [] })
    expect(listed).toMatchObject([{ status, blocker, outcome: status === 'blocked' ? null : 'failed' }])
    expect(JSON.stringify([card, listed])).not.toContain('secret')
  })
  async function checkReceipt(origin: TrustedTurn, workRef: string, receiptId: string) {
    expect(publications.work(workRef)).toMatchObject({ status: 'completed' })
    expect(await listWork(origin)).toMatchObject([{ status: 'consumed', outcome: 'success' }])

    dbh.db.update(messageTable).set({ deliveryInReplyTo: null }).where(eq(messageTable.id, receiptId)).run()
    expect(publications.work(workRef)).toMatchObject({ status: 'blocked', blocker: 'needs_review', artifacts: [] })
    expect(await listWork(origin)).toMatchObject([{ status: 'blocked', blocker: 'needs_review', outcome: null }])
  }
  it('requires a verified receipt before reporting completion in the card and list_work', async () => {
    const origin = input('start')
    const work = await dispatchWork(origin, { message: 'Create report' })
    await checkReceipt(origin, work.workRef, finish(work).id)
  })
  it('shows a durable blocker after the ordinary session becomes unavailable', async () => {
    const linked = sessions.create({
      agentId: 'assistant',
      model: seedCoordinatorTargetModel(dbh.db),
      name: 'My original chat',
      workspace: { type: 'system' }
    })
    messages.saveMessage({
      sessionId: linked.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'existing' }] } }
    })
    const origin = input('link')
    const work = await dispatchWork(origin, { message: 'Write a report', target_session_id: linked.id })
    expect(publications.destination(linked.id)).toEqual({ kind: 'ordinary' })
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, linked.id)).run()
    expect(publications.work(work.workRef)).toMatchObject({ status: 'blocked', blocker: 'unavailable', artifacts: [] })
    expect(await listWork(origin)).toEqual([])
    expect(() => publications.work('never-granted')).toThrow()
  })

  it('keeps previously published worker attachments visible after a newer revision is accepted', async () => {
    const start = input('start', 'Generate report')
    const work = await dispatchWork(start, { message: 'Write report v1' })
    const answer = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'v1 ready' }] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], answer.id)
    messages.claimSessionDeliveryTx(dbh.db, work.sessionId, work.deliveryId, answer.id)
    const file = dbh.db.transaction((tx) => {
      const artifact = tx
        .insert(fileEntryTable)
        .values({ origin: 'internal', name: 'report-v1', ext: 'md', size: 42 })
        .returning()
        .get()
      const delivery = readCoordinatedMaterialDeliveryTx(tx, work.sessionId, answer.id)!
      recordCoordinatorArtifactsTx(tx, delivery, [
        { fileEntryId: artifact.id, mediaType: 'text/markdown', url: 'cherry-file://' + artifact.id, path: 'report.md' }
      ])
      return artifact
    })
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: work.sessionId,
      requestMessageId: work.deliveryId,
      assistantMessageId: answer.id,
      outcome: 'success'
    })!
    const feedback = host.receive(receipt.id)
    const published = await publishToUser(feedback, {
      message: 'First version attached.',
      attachments: [{ delivery_id: work.deliveryId, file_entry_id: file.id }]
    })
    settle(feedback)
    expect(publications.conversation().entries.find((entry) => entry.id === published.messageId)?.attachments).toEqual([
      expect.objectContaining({ fileEntryId: file.id, name: 'report-v1.md' })
    ])

    const revise = input('revise', 'Revise the report', { workRef: work.workRef, expectedRevision: work.revision })
    const next = await dispatchWork(revise, {
      message: 'Write report v2',
      workRef: work.workRef,
      expectedRevision: work.revision
    })
    expect(next.revision).toBe(2)
    expect(publications.work(work.workRef).revision).toBe(2)
    expect(publications.conversation().entries.find((entry) => entry.id === published.messageId)?.attachments).toEqual([
      expect.objectContaining({ fileEntryId: file.id, name: 'report-v1.md' })
    ])
  })

  it('exposes latest_reply for the selected work on list_work({ work_id }) without leaking unrelated later turns', async () => {
    const start = input('shipping-check', 'Check checkout-v2 shipping totals')
    const work = await dispatchWork(start, {
      title: 'Check checkout-v2 shipping totals',
      message: 'Compare shipping totals in sheets A and B'
    })
    const receipt = finish(work)
    const feedback = host.receive(receipt.id)
    await publishToUser(feedback, {
      message: 'Found mismatch:\n1. Use sheet A (20)\n2. Use sheet B (35)\nReply 1 or 2 to continue.'
    })
    settle(feedback)

    // An unrelated later turn happens in between.
    const unrelated = input('unrelated', 'Check attachment')
    await publishToUser(unrelated, { message: 'Attachment is unavailable.' })

    // User clicks Continue on the earlier work and sends a short numbered reply "1".
    const continued = input('continue-choice', '1', { workRef: work.workRef, expectedRevision: work.revision })
    const listed = listWorkTargets(continued, work.workRef).visible
    expect(listed.work).toEqual([
      expect.objectContaining({
        work_id: work.workRef,
        revision: work.revision,
        title: 'Check checkout-v2 shipping totals',
        latest_reply: 'Found mismatch:\n1. Use sheet A (20)\n2. Use sheet B (35)\nReply 1 or 2 to continue.'
      })
    ])
  })
})
