import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AssistantConversation } from '@shared/data/api/schemas/personalAssistant'

describe('AssistantPublicationService pagination and stalled work signal', () => {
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
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })

  function seedInputAt(id: string, text: string, createdAt: number) {
    const turn = host.next(id, text)
    publications.recordInputTx(dbh.db, turn.sessionId, id)
    dbh.db.update(agentSessionMessageTable).set({ createdAt }).where(eq(agentSessionMessageTable.id, id)).run()
    return turn
  }

  it('keeps unpaginated conversation() backward compatible and walks backward cleanly with same-timestamp boundaries', async () => {
    const timestamps = [1_000, 2_000, 2_000, 2_000, 3_000, 4_000]
    timestamps.forEach((ts, idx) => {
      seedInputAt(`in-${idx}`, `Message ${idx}`, ts)
    })

    // Unpaginated call preserves exact prior shape (all entries, no pagination metadata).
    const full = publications.conversation()
    expect(full.entries.map((entry) => entry.id)).toEqual(['in-0', 'in-1', 'in-2', 'in-3', 'in-4', 'in-5'])
    expect(full.hasMore).toBeUndefined()
    expect(full.nextBefore).toBeUndefined()

    // Page 1: most recent 2 entries -> [in-4 (3000), in-5 (4000)], cursor 3000.
    const page1 = publications.conversation({ limit: 2 })
    expect(page1.entries.map((entry) => entry.id)).toEqual(['in-4', 'in-5'])
    expect(page1.hasMore).toBe(true)
    expect(page1.nextBefore).toBe(3_000)

    // Page 2: limit 2 before 3000 lands inside the 2000 timestamp cluster, so expands backward to include all 3.
    const page2 = publications.conversation({ limit: 2, before: page1.nextBefore })
    expect(page2.entries.map((entry) => entry.id)).toEqual(['in-1', 'in-2', 'in-3'])
    expect(page2.hasMore).toBe(true)
    expect(page2.nextBefore).toBe(2_000)

    // Page 3: remaining entry before 2000 -> [in-0 (1000)], hasMore false.
    const page3 = publications.conversation({ limit: 2, before: page2.nextBefore })
    expect(page3.entries.map((entry) => entry.id)).toEqual(['in-0'])
    expect(page3.hasMore).toBe(false)
    expect(page3.nextBefore).toBeUndefined()

    // Reconstructed stream matches full history with zero drops and zero duplicates.
    expect([...page3.entries, ...page2.entries, ...page1.entries].map((entry) => entry.id)).toEqual(
      full.entries.map((entry) => entry.id)
    )

    // Handler parses string query parameters through ConversationQuerySchema.
    const viaHandler = (await personalAssistantHandlers['/pa/conversation'].GET({
      params: undefined,
      query: { limit: '2', before: '3000' } as never
    })) as AssistantConversation
    expect(viaHandler.entries.map((entry) => entry.id)).toEqual(['in-1', 'in-2', 'in-3'])
    expect(viaHandler.hasMore).toBe(true)
    expect(viaHandler.nextBefore).toBe(2_000)
  })

  it('sets hasMore false without looping when all remaining entries share the same timestamp', async () => {
    const turn1 = seedInputAt('same-1', 'One', 5_000)
    await publishToUser(turn1, { message: 'Answer one' })
    seedInputAt('same-2', 'Two', 5_000)
    seedInputAt('same-3', 'Three', 5_000)
    dbh.db
      .update(agentSessionMessageTable)
      .set({ createdAt: 5_000 })
      .where(eq(agentSessionMessageTable.sessionId, host.sessionId))
      .run()

    const page = publications.conversation({ limit: 2 })
    expect(page.entries.length).toBeGreaterThanOrEqual(3)
    expect(page.hasMore).toBe(false)
    expect(page.nextBefore).toBeUndefined()
  })

  it('marks running unblocked work as stalled when isDeliveryStalled returns true and omits stalled when blocked', async () => {
    const turn = host.next('req-stall', 'Long running job')
    publications.recordInputTx(dbh.db, turn.sessionId, 'req-stall')
    const work = await dispatchWork(turn, { message: 'Run slow job' })
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))

    const prevRuntime = application.get('AgentSessionRuntimeService')
    let stalled = false
    let pending: 'approval' | 'question' | undefined
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...prevRuntime,
      pendingWorkInteraction: (deliveryId: string) => (deliveryId === work.deliveryId ? pending : undefined),
      isDeliveryStalled: (sessionId: string, turnRef: string) =>
        stalled && sessionId === work.sessionId && turnRef === reply.id
    })

    // Running and not stalled.
    expect(publications.work(work.workRef)).toMatchObject({ status: 'running' })
    expect(publications.work(work.workRef).stalled).toBeUndefined()

    // Running and stalled -> sets stalled: true.
    stalled = true
    expect(publications.work(work.workRef)).toMatchObject({ status: 'running', stalled: true })

    // Pending approval takes precedence -> blocked, no stalled flag.
    pending = 'approval'
    const approvalCard = publications.work(work.workRef)
    expect(approvalCard).toMatchObject({ status: 'blocked', blocker: 'awaiting_approval' })
    expect(approvalCard.stalled).toBeUndefined()

    // Pending question takes precedence -> blocked, no stalled flag.
    pending = 'question'
    const questionCard = publications.work(work.workRef)
    expect(questionCard).toMatchObject({ status: 'blocked', blocker: 'awaiting_answer' })
    expect(questionCard.stalled).toBeUndefined()
  })
})
